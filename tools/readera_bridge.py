#!/usr/bin/env python3
"""
ReadEra Local Book Bridge for RayNeo iO GlassRead (镜阅 Reader)
==============================================================
Runs locally on your Android phone (via Termux) or PC (with `adb reverse tcp:8080 tcp:8080`)
and exposes ReadEra's local book folders over http://127.0.0.1:8080/ (loopback only).

Zero third-party dependencies — Python 3 standard library only!

Usage on Android Termux:
  1. termux-setup-storage   (one-time storage permission)
  2. python3 readera_bridge.py
  3. Open GlassRead on RayNeo AI App -> 直连App -> 扫描书库目录
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, quote
import json
import os
import sys

SUPPORTED_EXTS = {
    ".epub", ".txt", ".docx", ".md", ".markdown",
    ".html", ".htm", ".xhtml", ".fb2", ".zip",
}

DEFAULT_ANDROID_ROOTS = [
    ("ReadEra 书库", "/sdcard/ReadEra/Books"),
    ("Books", "/sdcard/Books"),
    ("Download", "/sdcard/Download"),
    ("Documents", "/sdcard/Documents"),
]


def discover_roots(cli_dirs):
    roots = {}
    if cli_dirs:
        for d in cli_dirs:
            abs_d = os.path.abspath(d)
            if os.path.isdir(abs_d):
                name = os.path.basename(abs_d.rstrip("/")) or "Books"
                roots[name] = abs_d
    else:
        for label, path in DEFAULT_ANDROID_ROOTS:
            if os.path.isdir(path):
                roots[label] = path
        if not roots:
            roots["CurrentDir"] = os.getcwd()
    return roots


def make_handler(roots):
    class BridgeHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            print(f"[ReadEraBridge] {self.address_string()} - {fmt % args}")

        def send_json(self, payload, status=200):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            raw_path = unquote(self.path.split("?", 1)[0])
            parts = [p for p in raw_path.split("/") if p and p != "."]
            if any(p == ".." for p in parts):
                self.send_error(403, "Forbidden")
                return

            # Virtual root listing all discovered ReadEra folders
            if len(parts) == 0:
                items = [
                    {"name": f"{label}/", "path": f"/{label}/", "isDir": True}
                    for label in roots.keys()
                ]
                self.send_json({"items": items})
                return

            root_key = parts[0]
            if root_key not in roots:
                self.send_error(404, "Folder not found")
                return

            base_dir = os.path.realpath(roots[root_key])
            target = os.path.realpath(os.path.join(base_dir, *parts[1:]))
            if not (target == base_dir or target.startswith(base_dir + os.sep)):
                self.send_error(403, "Forbidden")
                return

            if os.path.isdir(target):
                items = []
                try:
                    for entry in sorted(os.scandir(target), key=lambda e: (not e.is_dir(), e.name.lower())):
                        if entry.name.startswith("."):
                            continue
                        rel_url = "/" + "/".join(parts + [entry.name])
                        if entry.is_dir():
                            items.append({
                                "name": entry.name + "/",
                                "path": rel_url + "/",
                                "isDir": True,
                            })
                        else:
                            _, ext = os.path.splitext(entry.name)
                            if ext.lower() in SUPPORTED_EXTS:
                                st = entry.stat()
                                items.append({
                                    "name": entry.name,
                                    "path": rel_url,
                                    "isDir": False,
                                    "sizeBytes": st.st_size,
                                })
                except PermissionError:
                    self.send_error(403, "Permission denied")
                    return
                self.send_json({"items": items})
                return

            if os.path.isfile(target):
                size = os.path.getsize(target)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(size))
                self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(os.path.basename(target))}")
                self.end_headers()
                with open(target, "rb") as fh:
                    while True:
                        chunk = fh.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                return

            self.send_error(404, "File not found")

    return BridgeHandler


def main():
    port = int(os.environ.get("PORT", "8080"))
    cli_dirs = sys.argv[1:]
    roots = discover_roots(cli_dirs)
    print(f"ReadEra Local Book Bridge listening on http://127.0.0.1:{port}/")
    for label, path in roots.items():
        print(f"  /{label}/ -> {path}")
    server = ThreadingHTTPServer(("127.0.0.1", port), make_handler(roots))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBridge stopped.")


if __name__ == "__main__":
    main()
