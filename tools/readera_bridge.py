#!/usr/bin/env python3
"""
ReadEra Local Book Bridge for RayNeo iO GlassRead (镜阅 Reader)
==============================================================
Runs locally on your Android phone (via Termux) or PC and exposes your local
ebook folders (ReadEra / Books / Download / Documents / sdcard) over:

  1) Encrypted WebSocket (wss://<host>:8443/books) with self-signed TLS cert
     and SHA-256 fingerprint pairing — works on PRODUCTION RayNeo AI App via
     the official `webSocketTrust` + `WebSocketClient` pairing API!
  2) Local HTTP (http://127.0.0.1:8080/) for quick browser self-checks.

Zero third-party Python dependencies — Python 3 standard library + openssl!

Usage on Android Termux:
  1. termux-setup-storage   (one-time storage permission)
  2. pkg install python openssl-tool -y
  3. python3 readera_bridge.py
  4. Copy the printed `wss://...` pairing line -> open GlassRead -> 直连App -> 粘贴配对码并连接
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote, unquote
import base64
import hashlib
import json
import os
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading

SUPPORTED_EXTS = {
    ".epub", ".txt", ".docx", ".md", ".markdown",
    ".html", ".htm", ".xhtml", ".fb2", ".zip",
}

DEFAULT_ANDROID_ROOTS = [
    ("ReadEra 书库", "/sdcard/ReadEra/Books"),
    ("Books", "/sdcard/Books"),
    ("Download", "/sdcard/Download"),
    ("Documents", "/sdcard/Documents"),
    ("手机存储", "/sdcard"),
]

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
# RayNeo paired WebSocket endpoints allow up to 65,544 bytes per frame;
# 48 KiB binary chunks keep generous headroom while streaming fast.
WS_CHUNK_SIZE = 48 * 1024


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


def resolve_virtual_path(roots, raw_path):
    """Resolve a virtual path like '/Download/foo.epub' safely within roots."""
    clean = unquote(raw_path.split("?", 1)[0])
    parts = [p for p in clean.split("/") if p and p != "."]
    if any(p == ".." for p in parts):
        return None, None, "Forbidden"

    if len(parts) == 0:
        return "ROOT", parts, None

    root_key = parts[0]
    if root_key not in roots:
        return None, None, "Folder not found"

    base_dir = os.path.realpath(roots[root_key])
    target = os.path.realpath(os.path.join(base_dir, *parts[1:]))
    if not (target == base_dir or target.startswith(base_dir + os.sep)):
        return None, None, "Forbidden"
    return target, parts, None


def list_virtual_dir(roots, raw_path):
    target, parts, err = resolve_virtual_path(roots, raw_path)
    if err:
        return None, err

    if target == "ROOT":
        items = [
            {"name": f"{label}/", "path": f"/{label}/", "isDir": True}
            for label in roots.keys()
        ]
        return items, None

    if not os.path.isdir(target):
        return None, "Not a directory"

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
                    try:
                        st = entry.stat()
                        size_bytes = st.st_size
                    except OSError:
                        size_bytes = 0
                    items.append({
                        "name": entry.name,
                        "path": rel_url,
                        "isDir": False,
                        "sizeBytes": size_bytes,
                    })
    except PermissionError:
        return None, "Permission denied"

    return items, None


def detect_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(0.5)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    return None


def ensure_tls_cert(lan_ip):
    """Create or reuse a self-signed TLS cert with IP SANs and return (cert_path, key_path, sha256_hex)."""
    cert_dir = os.path.join(os.path.expanduser("~"), ".glassread_bridge")
    os.makedirs(cert_dir, exist_ok=True)
    cert_path = os.path.join(cert_dir, "cert.pem")
    key_path = os.path.join(cert_dir, "key.pem")
    san_file = os.path.join(cert_dir, "san.txt")

    sans = ["IP:127.0.0.1"]
    if lan_ip:
        sans.append(f"IP:{lan_ip}")
    san_str = ",".join(sans)

    need_gen = True
    if os.path.isfile(cert_path) and os.path.isfile(key_path) and os.path.isfile(san_file):
        try:
            with open(san_file, "r", encoding="utf-8") as fh:
                if fh.read().strip() == san_str:
                    need_gen = False
        except OSError:
            pass

    if need_gen:
        openssl_bin = shutil.which("openssl")
        if not openssl_bin:
            raise RuntimeError(
                "未找到 openssl 命令。请在 Termux 执行：pkg install openssl-tool -y 后重新运行。"
            )
        cnf_content = f"""[req]
default_bits = 2048
prompt = no
default_md = sha256
distinguished_name = dn
x509_extensions = v3_req

[dn]
CN = GlassRead Bridge

[v3_req]
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = {san_str}
"""
        with tempfile.NamedTemporaryFile("w", suffix=".cnf", delete=False, encoding="utf-8") as tmp:
            tmp.write(cnf_content)
            cnf_path = tmp.name
        try:
            subprocess.run(
                [
                    openssl_bin, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                    "-keyout", key_path,
                    "-out", cert_path,
                    "-days", "3650",
                    "-config", cnf_path,
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            with open(san_file, "w", encoding="utf-8") as fh:
                fh.write(san_str)
        finally:
            try:
                os.unlink(cnf_path)
            except OSError:
                pass

    with open(cert_path, "r", encoding="utf-8") as fh:
        pem_text = fh.read()
    der_bytes = ssl.PEM_cert_to_DER_cert(pem_text)
    fingerprint = hashlib.sha256(der_bytes).hexdigest()
    return cert_path, key_path, fingerprint


# ---------------------------------------------------------------------------
# Pure-Python RFC 6455 WebSocket Server over TLS
# ---------------------------------------------------------------------------

def recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def ws_send_frame(sock, opcode, payload: bytes):
    header = bytearray()
    header.append(0x80 | (opcode & 0x0F))
    length = len(payload)
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    sock.sendall(bytes(header) + payload)


def ws_send_json(sock, obj):
    ws_send_frame(sock, 0x1, json.dumps(obj, ensure_ascii=False).encode("utf-8"))


def ws_read_message(sock):
    """Read one full WebSocket message (handles fragmentation, ping/pong, close)."""
    fragments = []
    msg_opcode = None

    while True:
        hdr = recv_exact(sock, 2)
        if hdr is None:
            return None, None
        b1, b2 = hdr[0], hdr[1]
        fin = (b1 & 0x80) != 0
        opcode = b1 & 0x0F
        masked = (b2 & 0x80) != 0
        length = b2 & 0x7F

        if length == 126:
            ext = recv_exact(sock, 2)
            if ext is None:
                return None, None
            length = struct.unpack("!H", ext)[0]
        elif length == 127:
            ext = recv_exact(sock, 8)
            if ext is None:
                return None, None
            length = struct.unpack("!Q", ext)[0]

        mask_key = recv_exact(sock, 4) if masked else None
        if masked and mask_key is None:
            return None, None

        payload = recv_exact(sock, length) if length > 0 else b""
        if payload is None:
            return None, None

        if masked:
            payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

        if opcode == 0x8:  # Close
            try:
                ws_send_frame(sock, 0x8, payload[:2])
            except OSError:
                pass
            return None, None
        if opcode == 0x9:  # Ping
            ws_send_frame(sock, 0xA, payload)
            continue
        if opcode == 0xA:  # Pong
            continue

        if opcode != 0x0:
            msg_opcode = opcode
        fragments.append(payload)
        if fin:
            return msg_opcode, b"".join(fragments)


def handle_wss_client(tls_sock, addr, roots):
    try:
        # Read HTTP Upgrade headers
        raw_req = bytearray()
        while b"\r\n\r\n" not in raw_req:
            chunk = tls_sock.recv(4096)
            if not chunk:
                return
            raw_req.extend(chunk)
            if len(raw_req) > 32768:
                return

        header_text = raw_req.split(b"\r\n\r\n", 1)[0].decode("iso-8859-1", errors="replace")
        lines = header_text.split("\r\n")
        if not lines:
            return

        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        ws_key = headers.get("sec-websocket-key")
        if not ws_key:
            # Allow a friendly response if opened directly in browser
            body = json.dumps({"status": "GlassRead WSS Bridge Ready", "endpoint": "/books"}).encode("utf-8")
            resp = (
                "HTTP/1.1 200 OK\r\n"
                "Content-Type: application/json; charset=utf-8\r\n"
                f"Content-Length: {len(body)}\r\n"
                "Connection: close\r\n\r\n"
            ).encode("ascii") + body
            tls_sock.sendall(resp)
            return

        accept = base64.b64encode(
            hashlib.sha1((ws_key + WS_GUID).encode("ascii")).digest()
        ).decode("ascii")

        proto_hdr = ""
        req_proto = headers.get("sec-websocket-protocol", "")
        if req_proto:
            first_proto = req_proto.split(",")[0].strip()
            if first_proto:
                proto_hdr = f"Sec-WebSocket-Protocol: {first_proto}\r\n"

        handshake = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n"
            f"{proto_hdr}\r\n"
        ).encode("ascii")
        tls_sock.sendall(handshake)
        print(f"[WSS] Connected: {addr[0]}:{addr[1]}")

        while True:
            opcode, data = ws_read_message(tls_sock)
            if opcode is None:
                break
            if opcode != 0x1:
                continue

            try:
                req = json.loads(data.decode("utf-8"))
            except Exception:
                ws_send_json(tls_sock, {"ok": False, "error": "Invalid JSON"})
                continue

            req_id = req.get("id", 0)
            op = req.get("op", "")

            if op == "ping":
                ws_send_json(tls_sock, {"id": req_id, "ok": True, "type": "pong"})
                continue

            if op == "list":
                path = req.get("path", "/")
                items, err = list_virtual_dir(roots, path)
                if err:
                    ws_send_json(tls_sock, {"id": req_id, "ok": False, "type": "error", "error": err})
                else:
                    ws_send_json(tls_sock, {
                        "id": req_id,
                        "ok": True,
                        "type": "list",
                        "path": path,
                        "items": items,
                    })
                continue

            if op == "get":
                path = req.get("path", "")
                target, _, err = resolve_virtual_path(roots, path)
                if err or not target or target == "ROOT" or not os.path.isfile(target):
                    ws_send_json(tls_sock, {
                        "id": req_id,
                        "ok": False,
                        "type": "error",
                        "error": err or "File not found",
                    })
                    continue

                size_bytes = os.path.getsize(target)
                file_name = os.path.basename(target)
                print(f"[WSS] Streaming {file_name} ({size_bytes} bytes)")
                ws_send_json(tls_sock, {
                    "id": req_id,
                    "ok": True,
                    "type": "start",
                    "fileName": file_name,
                    "sizeBytes": size_bytes,
                })
                with open(target, "rb") as fh:
                    while True:
                        chunk = fh.read(WS_CHUNK_SIZE)
                        if not chunk:
                            break
                        ws_send_frame(tls_sock, 0x2, chunk)
                ws_send_json(tls_sock, {
                    "id": req_id,
                    "ok": True,
                    "type": "end",
                    "fileName": file_name,
                    "sizeBytes": size_bytes,
                })
                continue

            ws_send_json(tls_sock, {"id": req_id, "ok": False, "type": "error", "error": f"Unknown op: {op}"})

    except (OSError, ssl.SSLError) as exc:
        print(f"[WSS] Closed ({addr[0]}): {exc}")
    finally:
        try:
            tls_sock.close()
        except OSError:
            pass


def start_wss_server(wss_port, cert_path, key_path, roots):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", wss_port))
    srv.listen(16)

    def accept_loop():
        while True:
            try:
                raw_sock, addr = srv.accept()
                raw_sock.settimeout(30.0)
                try:
                    tls_sock = ctx.wrap_socket(raw_sock, server_side=True)
                except (ssl.SSLError, OSError) as exc:
                    print(f"[WSS] TLS handshake failed from {addr[0]}: {exc}")
                    raw_sock.close()
                    continue
                t = threading.Thread(target=handle_wss_client, args=(tls_sock, addr, roots), daemon=True)
                t.start()
            except OSError:
                break

    t = threading.Thread(target=accept_loop, daemon=True)
    t.start()
    return srv


# ---------------------------------------------------------------------------
# Legacy Local HTTP Server (for browser check / dev host)
# ---------------------------------------------------------------------------

def make_http_handler(roots):
    class BridgeHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            print(f"[HTTP] {self.address_string()} - {fmt % args}")

        def send_json(self, payload, status=200):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            target, _, err = resolve_virtual_path(roots, self.path)
            if err:
                self.send_error(403 if err == "Forbidden" else 404, err)
                return

            if target == "ROOT" or os.path.isdir(target):
                items, list_err = list_virtual_dir(roots, self.path)
                if list_err:
                    self.send_error(403, list_err)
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


def try_copy_clipboard(text):
    clip_bin = shutil.which("termux-clipboard-set")
    if not clip_bin:
        return False
    try:
        subprocess.run([clip_bin], input=text.encode("utf-8"), check=True, timeout=2)
        return True
    except Exception:
        return False


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)
    http_port = int(os.environ.get("PORT", "8080"))
    wss_port = int(os.environ.get("WSS_PORT", "8443"))
    cli_dirs = sys.argv[1:]
    roots = discover_roots(cli_dirs)
    lan_ip = detect_lan_ip()

    cert_path, key_path, fingerprint = ensure_tls_cert(lan_ip)
    wss_srv = start_wss_server(wss_port, cert_path, key_path, roots)

    pair_loopback = f"wss://127.0.0.1:{wss_port}/books#{fingerprint}"
    pair_lan = f"wss://{lan_ip}:{wss_port}/books#{fingerprint}" if lan_ip else None
    copied = try_copy_clipboard(pair_loopback)

    print("=" * 60)
    print("镜阅 Reader · ReadEra 本地书库加密桥接已启动！")
    print("=" * 60)
    print("已发现的手机书库目录：")
    for label, path in roots.items():
        print(f"  /{label}/ -> {path}")
    print("-" * 60)
    print("【复制下面整行配对码 → 打开镜阅 → 直连App → 粘贴配对码并连接】")
    print()
    print(pair_loopback)
    print()
    if pair_lan:
        print("（如本机 127.0.0.1 受限，可改复制下面这行局域网配对码）：")
        print(pair_lan)
        print()
    if copied:
        print("✓ 已自动复制到手机剪贴板，可直接去镜阅点击「粘贴配对码并连接」！")
    print("-" * 60)
    print(f"(浏览器自检备用地址：http://127.0.0.1:{http_port}/)")

    http_srv = ThreadingHTTPServer(("127.0.0.1", http_port), make_http_handler(roots))
    try:
        http_srv.serve_forever()
    except KeyboardInterrupt:
        print("\nBridge stopped.")
    finally:
        try:
            wss_srv.close()
        except OSError:
            pass


if __name__ == "__main__":
    main()
