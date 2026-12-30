#!/usr/bin/env python3
"""
Orca Voice Bridge for RayNeo iO (镜阅 Reader · Orca 语音指挥)
=============================================================
Runs on the computer hosting Orca (stablyai/orca, orca.dev) and exposes
Orca's agents, worktrees, bots, and terminals to RayNeo iO smart glasses
over an encrypted WebSocket with self-signed EC P-256 TLS + SHA-256 pairing:

    wss://<lan-or-tailscale-ip>:8444/orca#<64-hex-sha256>

Matches RayNeo official `webSocketTrust.authorize` + standard `WebSocket`
contract — works over LAN or Tailscale without modifying manifest networkHosts.

Zero third-party Python dependencies (Python 3 standard library + openssl).

Usage:
    python3 tools/orca_bridge.py
    python3 tools/orca_bridge.py --port 8444
    python3 tools/orca_bridge.py --orca-bin /usr/local/bin/orca
    python3 tools/orca_bridge.py --environment my-remote-server
    python3 tools/orca_bridge.py --mock   # Offline simulator / dry-run mode
"""

import argparse
import base64
import hashlib
import ipaddress
import json
import os
import platform
import re
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
CERT_SCHEMA_VERSION = "orca-v1-ec-p256-365d"
MAX_WS_PAYLOAD_BYTES = 56 * 1024  # Safe under RayNeo paired WS 65,544B limit


# ---------------------------------------------------------------------------
# Network / IP Discovery (LAN + Tailscale)
# ---------------------------------------------------------------------------

def is_tailscale_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.IPv4Address(ip_str)
        return ip in ipaddress.IPv4Network("100.64.0.0/10")
    except ValueError:
        return False


def detect_host_ips() -> list[str]:
    """Detect non-loopback IPv4 addresses (LAN + Tailscale), prioritized cleanly."""
    lan_ips: list[str] = []
    tailscale_ips: list[str] = []
    other_ips: list[str] = []

    def classify(addr: str, iface: str = "") -> None:
        if not addr or addr.startswith("127.") or addr.startswith("169.254."):
            return
        try:
            ipaddress.IPv4Address(addr)
        except ValueError:
            return
        if is_tailscale_ip(addr) or "tailscale" in iface.lower():
            if addr not in tailscale_ips:
                tailscale_ips.append(addr)
        elif iface.startswith(("en", "eth", "wlan", "wl", "ap", "Wi-Fi", "Ethernet")):
            if addr not in lan_ips:
                lan_ips.append(addr)
        else:
            if addr not in other_ips:
                other_ips.append(addr)

    # 1. Linux `ip -4 -o addr show`
    ip_bin = shutil.which("ip")
    if ip_bin:
        try:
            out = subprocess.check_output(
                [ip_bin, "-4", "-o", "addr", "show"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=3,
            )
            for line in out.splitlines():
                m = re.search(r"^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)/", line)
                if m:
                    classify(m.group(2), m.group(1))
        except Exception:
            pass

    # 2. macOS / BSD `ifconfig`
    ifconfig_bin = shutil.which("ifconfig")
    if ifconfig_bin and not (lan_ips or tailscale_ips):
        try:
            out = subprocess.check_output(
                [ifconfig_bin],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=3,
            )
            current_iface = ""
            for line in out.splitlines():
                iface_match = re.match(r"^([a-zA-Z0-9_.:-]+):", line)
                if iface_match:
                    current_iface = iface_match.group(1)
                inet_match = re.search(r"\binet\s+(\d+\.\d+\.\d+\.\d+)\b", line)
                if inet_match:
                    classify(inet_match.group(1), current_iface)
        except Exception:
            pass

    # 3. Windows `ipconfig`
    if platform.system().lower().startswith("win") and not (lan_ips or tailscale_ips):
        try:
            out = subprocess.check_output(
                ["ipconfig"],
                stderr=subprocess.DEVNULL,
                text=True,
                errors="replace",
                timeout=3,
            )
            for line in out.splitlines():
                m = re.search(r"IPv4[^:]*:\s*(\d+\.\d+\.\d+\.\d+)", line)
                if m:
                    classify(m.group(1), "Ethernet")
        except Exception:
            pass

    # 4. Fallback via default outbound route
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(0.5)
        s.connect(("8.8.8.8", 80))
        classify(s.getsockname()[0], "en0")
        s.close()
    except OSError:
        pass

    result: list[str] = []
    for group in (lan_ips, tailscale_ips, other_ips):
        for ip in group:
            if ip not in result:
                result.append(ip)
    return result


# ---------------------------------------------------------------------------
# Self-signed EC P-256 TLS Certificate + SHA-256 Fingerprint
# ---------------------------------------------------------------------------

def ensure_tls_cert(host_ips: list[str], extra_host: str = "") -> tuple[str, str, str]:
    """Create or reuse a 365-day EC P-256 self-signed cert matching RayNeo Host expectations."""
    cert_dir = os.path.join(os.path.expanduser("~"), ".orca_glass_bridge")
    os.makedirs(cert_dir, exist_ok=True)
    cert_path = os.path.join(cert_dir, "cert.pem")
    key_path = os.path.join(cert_dir, "key.pem")
    meta_file = os.path.join(cert_dir, "meta.txt")

    sans = ["IP:127.0.0.1"] + [f"IP:{ip}" for ip in host_ips]
    if extra_host:
        try:
            ipaddress.IPv4Address(extra_host)
            entry = f"IP:{extra_host}"
        except ValueError:
            entry = f"DNS:{extra_host}"
        if entry not in sans:
            sans.append(entry)

    san_str = ",".join(sans)
    expected_meta = f"{CERT_SCHEMA_VERSION}|{san_str}"

    need_gen = True
    if os.path.isfile(cert_path) and os.path.isfile(key_path) and os.path.isfile(meta_file):
        try:
            with open(meta_file, "r", encoding="utf-8") as fh:
                if fh.read().strip() == expected_meta:
                    need_gen = False
        except OSError:
            pass

    if need_gen:
        openssl_bin = shutil.which("openssl")
        if not openssl_bin:
            raise RuntimeError(
                "未找到 openssl 命令。请先安装 openssl（macOS 自带；Linux: sudo apt install openssl；Windows: Git Bash 自带）。"
            )
        cnf_content = f"""[req]
prompt = no
default_md = sha256
distinguished_name = dn
x509_extensions = v3_req

[dn]
CN = GlassRead Orca Bridge

[v3_req]
basicConstraints = CA:FALSE
keyUsage = digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = {san_str}
"""
        with tempfile.NamedTemporaryFile("w", suffix=".cnf", delete=False, encoding="utf-8") as tmp:
            tmp.write(cnf_content)
            cnf_path = tmp.name
        try:
            ec_ok = False
            try:
                subprocess.run(
                    [openssl_bin, "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key_path],
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                )
                subprocess.run(
                    [
                        openssl_bin, "req", "-x509", "-new", "-key", key_path,
                        "-out", cert_path, "-days", "365", "-config", cnf_path,
                    ],
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                )
                ec_ok = True
            except subprocess.CalledProcessError:
                ec_ok = False

            if not ec_ok:
                subprocess.run(
                    [
                        openssl_bin, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-keyout", key_path, "-out", cert_path, "-days", "365", "-config", cnf_path,
                    ],
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                )

            with open(meta_file, "w", encoding="utf-8") as fh:
                fh.write(expected_meta)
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
# Orca CLI Adapter (Real stablyai/orca CLI + Mock Mode)
# ---------------------------------------------------------------------------

def detect_orca_binary(explicit: str = "") -> str:
    """
    Resolve the Orca CLI binary cleanly.
    On Linux, Orca installs as `orca-ide` because GNOME Orca screen reader owns `/usr/bin/orca`.
    """
    if explicit:
        return explicit
    system = platform.system().lower()
    if system == "linux":
        for name in ("orca-ide",):
            found = shutil.which(name)
            if found:
                return found
        # Fallback: check ~/.local/bin/orca-ide
        local_bin = os.path.expanduser("~/.local/bin/orca-ide")
        if os.path.isfile(local_bin):
            return local_bin
        return "orca-ide"

    for name in ("orca", "orca.cmd", "orca.exe"):
        found = shutil.which(name)
        if found:
            return found
    return "orca"


def _slugify_task_name(text: str) -> str:
    ascii_part = re.sub(r"[^a-zA-Z0-9]+", "-", text).strip("-").lower()
    if ascii_part:
        return f"voice-{ascii_part[:24]}"
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()[:6]
    return f"voice-task-{digest}"


def _truncate_text(text: str, limit: int = 3200) -> str:
    cleaned = text.strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[:limit] + "\n...(内容过长已截断)"


def _extract_json(raw: str):
    text = raw.strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        pass
    # Some CLI commands print warnings before/after JSON
    for start_ch, end_ch in (("{", "}"), ("[", "]")):
        s = text.find(start_ch)
        e = text.rfind(end_ch)
        if s != -1 and e > s:
            try:
                return json.loads(text[s : e + 1])
            except Exception:
                pass
    return None


def _pick_first_str(obj: dict, keys: tuple[str, ...], default: str = "") -> str:
    for k in keys:
        v = obj.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return default


def _unwrap_list(payload, candidate_keys: tuple[str, ...]) -> list:
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        result = payload.get("result")
        if isinstance(result, list):
            return result
        if isinstance(result, dict):
            for k in candidate_keys:
                v = result.get(k)
                if isinstance(v, list):
                    return v
        for k in candidate_keys:
            v = payload.get(k)
            if isinstance(v, list):
                return v
    return []


def _extract_transcript_reply(payload) -> str:
    """Extract the most recent assistant/agent message from `orca agent read --json` output."""
    if payload is None:
        return ""
    if isinstance(payload, str):
        return _truncate_text(payload)

    # Check common shapes: { result: { messages/turns/entries: [...] } } or { text / content / output }
    messages = _unwrap_list(payload, ("messages", "turns", "entries", "items", "events", "transcript"))
    if messages:
        # Walk backwards to find latest assistant/agent reply with text
        for item in reversed(messages):
            if not isinstance(item, dict):
                continue
            role = str(item.get("role") or item.get("sender") or item.get("type") or "").lower()
            if role in ("user", "human", "system"):
                continue
            text = _extract_message_text(item)
            if text:
                return _truncate_text(text)
        # Fallback: join last 3 entries
        snippets = []
        for item in messages[-3:]:
            if isinstance(item, dict):
                role = str(item.get("role") or item.get("sender") or "")
                t = _extract_message_text(item)
                if t:
                    snippets.append(f"[{role}] {t}" if role else t)
            elif isinstance(item, str) and item.strip():
                snippets.append(item.strip())
        if snippets:
            return _truncate_text("\n\n".join(snippets))

    if isinstance(payload, dict):
        inner = payload.get("result") if isinstance(payload.get("result"), dict) else payload
        for key in ("reply", "output", "screen", "text", "content", "summary", "message"):
            v = inner.get(key)
            if isinstance(v, str) and v.strip():
                return _truncate_text(v)
    return _truncate_text(json.dumps(payload, ensure_ascii=False))


def _extract_message_text(item: dict) -> str:
    for key in ("text", "body", "summary", "message"):
        v = item.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
    content = item.get("content")
    if isinstance(content, str) and content.strip():
        return content.strip()
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, str) and block.strip():
                parts.append(block.strip())
            elif isinstance(block, dict):
                bt = block.get("text") or block.get("content")
                if isinstance(bt, str) and bt.strip():
                    parts.append(bt.strip())
        if parts:
            return "\n".join(parts)
    return ""


class OrcaAdapter:
    def __init__(self, orca_bin: str, environment: str = "", mock: bool = False):
        self.orca_bin = orca_bin
        self.environment = environment.strip()
        self.mock = mock
        self.host_name = socket.gethostname()
        self._mock_lock = threading.Lock()
        self._mock_req_seq = 1
        self._mock_history: dict[str, list[str]] = {
            "orca_session_id:mock-claude-1": [
                "Claude Code 已就绪，当前位于 main 分支 worktree，随时等待语音指令。"
            ],
            "orca_session_id:mock-codex-2": [
                "Codex 正在监听 feature/voice-bridge，测试全部通过。"
            ],
        }

    def _run_cli(self, args: list[str], timeout: float = 20.0) -> tuple[bool, object, str]:
        cmd = [self.orca_bin] + args
        if self.environment and "--environment" not in args:
            cmd.extend(["--environment", self.environment])
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=timeout,
                encoding="utf-8",
                errors="replace",
            )
        except FileNotFoundError:
            return (
                False,
                None,
                f"未找到 Orca CLI (`{self.orca_bin}`)。请在 Orca 桌面端 Settings → General → Command line 注册 CLI，或使用 --orca-bin 指定路径。",
            )
        except subprocess.TimeoutExpired:
            return False, None, f"Orca CLI 执行超时 ({int(timeout)}s): {' '.join(args[:3])}"
        except Exception as exc:
            return False, None, f"执行 Orca CLI 失败: {exc}"

        parsed = _extract_json(proc.stdout)
        if proc.returncode != 0:
            err_msg = ""
            if isinstance(parsed, dict):
                err_obj = parsed.get("error")
                if isinstance(err_obj, dict):
                    err_msg = str(err_obj.get("message") or err_obj.get("code") or "")
                elif isinstance(err_obj, str):
                    err_msg = err_obj
                if not err_msg:
                    err_msg = str(parsed.get("message") or "")
            if not err_msg:
                err_msg = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
            return False, parsed, _truncate_text(err_msg, 600)

        return True, (parsed if parsed is not None else proc.stdout.strip()), ""

    # ---- Status ----

    def get_status(self) -> dict:
        if self.mock:
            return {
                "reachable": True,
                "version": "mock-1.4",
                "hostName": self.host_name,
                "orcaBin": "mock",
                "mock": True,
                "summary": f"模拟 Orca 运行中 ({self.host_name})",
            }

        ok, data, err = self._run_cli(["status", "--json"], timeout=10.0)
        if not ok:
            return {
                "reachable": False,
                "version": "",
                "hostName": self.host_name,
                "orcaBin": self.orca_bin,
                "mock": False,
                "summary": f"无法连接 Orca：{err}",
            }

        reachable = True
        version = ""
        if isinstance(data, dict):
            rt = data.get("runtime") if isinstance(data.get("runtime"), dict) else data.get("result")
            if isinstance(rt, dict):
                if "reachable" in rt:
                    reachable = bool(rt.get("reachable"))
                version = _pick_first_str(rt, ("version", "appVersion", "orcaVersion"))
            if not version:
                version = _pick_first_str(data, ("version", "appVersion"))

        summary = (
            f"Orca 在线 ({self.host_name}" + (f" · v{version}" if version else "") + ")"
            if reachable
            else f"Orca 尚未启动 ({self.host_name})"
        )
        return {
            "reachable": reachable,
            "version": version,
            "hostName": self.host_name,
            "orcaBin": self.orca_bin,
            "mock": False,
            "summary": summary,
        }

    # ---- Targets Discovery ----

    def list_targets(self) -> dict:
        if self.mock:
            return {
                "status": self.get_status(),
                "installedAgents": ["claude", "codex", "gemini"],
                "repos": [
                    {"id": "id:mock-repo-1", "name": "rayneo-io-glassread", "path": "/projects/rayneo-io-glassread"}
                ],
                "targets": [
                    {
                        "id": "orca_session_id:mock-claude-1",
                        "kind": "chat_agent",
                        "label": "Claude · glassread-main",
                        "workspace": "rayneo-io-glassread (main)",
                        "provider": "claude",
                        "state": "idle",
                        "terminalHandle": "",
                    },
                    {
                        "id": "orca_session_id:mock-codex-2",
                        "kind": "chat_agent",
                        "label": "Codex · voice-bridge",
                        "workspace": "rayneo-io-glassread (feat/orca)",
                        "provider": "codex",
                        "state": "done",
                        "terminalHandle": "",
                    },
                    {
                        "id": "path:/projects/rayneo-io-glassread",
                        "kind": "worktree",
                        "label": "Worktree · main (启动新Agent)",
                        "workspace": "rayneo-io-glassread",
                        "provider": "claude",
                        "state": "active",
                        "terminalHandle": "",
                    },
                ],
            }

        status = self.get_status()
        targets: list[dict] = []
        repos: list[dict] = []
        installed_agents: list[str] = []

        # 1. Installed agents (for launching new sessions)
        ok_inst, inst_data, _ = self._run_cli(["agent", "installed", "--json"], timeout=8.0)
        if ok_inst:
            for item in _unwrap_list(inst_data, ("agents", "installed", "items")):
                if isinstance(item, str):
                    installed_agents.append(item)
                elif isinstance(item, dict):
                    aid = _pick_first_str(item, ("id", "name", "agent"))
                    if aid:
                        if item.get("default"):
                            installed_agents.insert(0, aid)
                        elif aid not in installed_agents:
                            installed_agents.append(aid)

        # 2. Running / known agents (`orca agent list --json`)
        ok_agents, agents_data, _ = self._run_cli(["agent", "list", "--json"], timeout=10.0)
        if ok_agents:
            for item in _unwrap_list(agents_data, ("agents", "sessions", "items")):
                if not isinstance(item, dict):
                    continue
                session_id = _pick_first_str(item, ("sessionId", "orcaSessionId", "id"))
                if not session_id:
                    continue
                if not session_id.startswith("orca_session_id:"):
                    session_id = f"orca_session_id:{session_id}"
                surface = _pick_first_str(item, ("surface", "kind", "mode", "type")).lower()
                is_terminal = "term" in surface or (bool(item.get("terminalHandle")) and "chat" not in surface)
                provider = _pick_first_str(item, ("agent", "provider", "cli", "tool"), "agent")
                title = _pick_first_str(item, ("title", "name", "tabTitle", "worktreeName", "branch"))
                workspace = _pick_first_str(item, ("worktreeName", "workspaceName", "branch", "repoName", "worktreePath"))
                st = _pick_first_str(item, ("state", "status", "mainAgentState"), "ready")
                handle = _pick_first_str(item, ("terminalHandle", "handle"))
                label = title or f"{provider}"
                if workspace and workspace not in label:
                    label = f"{label} · {workspace}"
                targets.append({
                    "id": session_id,
                    "kind": "terminal_agent" if is_terminal else "chat_agent",
                    "label": label[:48],
                    "workspace": workspace[:48],
                    "provider": provider,
                    "state": st,
                    "terminalHandle": handle,
                })

        # 3. Worktrees (`orca worktree ps --json`) — lets user launch a fresh agent in any active worktree
        ok_wt, wt_data, _ = self._run_cli(["worktree", "ps", "--json"], timeout=10.0)
        if ok_wt:
            for item in _unwrap_list(wt_data, ("worktrees", "workspaces", "items")):
                if not isinstance(item, dict):
                    continue
                wt_path = _pick_first_str(item, ("path", "worktreePath"))
                wt_id = _pick_first_str(item, ("selector", "id"))
                selector = wt_id if wt_id.startswith(("id:", "path:", "branch:", "name:")) else (f"path:{wt_path}" if wt_path else (f"id:{wt_id}" if wt_id else ""))
                if not selector:
                    continue
                name = _pick_first_str(item, ("name", "branch", "repoName"), os.path.basename(wt_path) or "worktree")
                repo_name = _pick_first_str(item, ("repoName", "projectName"))
                st = _pick_first_str(item, ("workspaceStatus", "status", "state"), "worktree")
                targets.append({
                    "id": selector,
                    "kind": "worktree",
                    "label": f"新建对话 · {name}"[:48],
                    "workspace": (repo_name or name)[:48],
                    "provider": installed_agents[0] if installed_agents else "claude",
                    "state": st,
                    "terminalHandle": "",
                })

        # 4. Terminals (`orca terminal list --json`)
        ok_term, term_data, _ = self._run_cli(["terminal", "list", "--json"], timeout=8.0)
        if ok_term:
            for item in _unwrap_list(term_data, ("terminals", "items")):
                if not isinstance(item, dict):
                    continue
                handle = _pick_first_str(item, ("handle", "terminalHandle", "id"))
                if not handle:
                    continue
                # Skip if already linked to a terminal_agent target
                if any(t.get("terminalHandle") == handle for t in targets):
                    continue
                title = _pick_first_str(item, ("title", "paneTitle", "command", "name"), "Terminal")
                wt = _pick_first_str(item, ("worktreeName", "branch", "cwd"))
                targets.append({
                    "id": handle,
                    "kind": "terminal",
                    "label": f"终端 · {title}"[:48],
                    "workspace": wt[:48],
                    "provider": "shell",
                    "state": _pick_first_str(item, ("state", "status"), "open"),
                    "terminalHandle": handle,
                })

        # 5. Repos (`orca repo list --json`) — enables voice-creating a brand new worktree + agent
        ok_repo, repo_data, _ = self._run_cli(["repo", "list", "--json"], timeout=8.0)
        if ok_repo:
            for item in _unwrap_list(repo_data, ("repos", "projects", "items")):
                if not isinstance(item, dict):
                    continue
                if item.get("hiddenAt"):
                    continue
                rid = _pick_first_str(item, ("id", "repoId"))
                name = _pick_first_str(item, ("name", "displayName"))
                path = _pick_first_str(item, ("path", "rootPath"))
                if not rid and path:
                    rid = path
                if not name and path:
                    name = os.path.basename(path)
                if rid:
                    selector = rid if rid.startswith("id:") else f"id:{rid}"
                    repos.append({"id": selector, "name": name or rid, "path": path})
                    if not targets:
                        targets.append({
                            "id": selector,
                            "kind": "repo",
                            "label": f"新任务 · {name or rid}"[:48],
                            "workspace": (name or rid)[:48],
                            "provider": installed_agents[0] if installed_agents else "claude",
                            "state": "repo",
                            "terminalHandle": "",
                        })

        return {
            "status": status,
            "installedAgents": installed_agents,
            "repos": repos,
            "targets": targets,
        }

    # ---- Send Command ----

    def send_command(
        self,
        text: str,
        target_id: str = "",
        target_kind: str = "auto",
        target_label: str = "",
        terminal_handle: str = "",
        steer: bool = False,
        agent: str = "",
        on_async_result=None,
    ) -> dict:
        prompt = text.strip()
        if not prompt:
            return {"ok": False, "error": "指令内容不能为空"}

        if self.mock:
            with self._mock_lock:
                req_id = f"mock-req-{self._mock_req_seq}"
                self._mock_req_seq += 1
                tid = target_id or "orca_session_id:mock-claude-1"
                label = target_label or "Claude · glassread-main"
                reply = (
                    f"已收到语音指令：「{prompt}」\n"
                    f"目标：{label}" + ("（插话模式）" if steer else "") + "\n"
                    f"（Mock 模拟回复：Orca Agent 已开始执行并完成检查，当前分支无冲突。）"
                )
                self._mock_history.setdefault(tid, []).append(reply)

            if on_async_result is not None:
                def emit_later():
                    time.sleep(0.6)
                    on_async_result({
                        "type": "command_result",
                        "ok": True,
                        "requestId": req_id,
                        "targetId": tid,
                        "targetLabel": label,
                        "commandText": prompt,
                        "status": "done",
                        "reply": reply,
                    })
                threading.Thread(target=emit_later, daemon=True).start()

            return {
                "ok": True,
                "requestId": req_id,
                "targetId": tid,
                "targetLabel": label,
                "commandText": prompt,
                "status": "accepted",
                "replyPreview": f"已下发给 {label}，等待 Agent 回复...",
            }

        # Auto-resolve target if not provided
        if not target_id or target_kind == "auto":
            discovered = self.list_targets()
            tlist = discovered.get("targets") or []
            if not tlist:
                return {
                    "ok": False,
                    "error": "未找到可用的 Orca Agent、Worktree 或仓库。请先在电脑打开 Orca 并添加项目。",
                }
            chosen = tlist[0]
            target_id = chosen["id"]
            target_kind = chosen["kind"]
            target_label = chosen["label"]
            terminal_handle = chosen.get("terminalHandle", "")
            if not agent:
                agent = chosen.get("provider", "")

        label = target_label or target_id

        # 1) Chat Agent: `orca agent send <sessionId> <prompt> [--now] --json`
        if target_kind == "chat_agent":
            args = ["agent", "send", target_id, prompt]
            if steer:
                args.append("--now")
            args.append("--json")
            ok, data, err = self._run_cli(args, timeout=20.0)
            if not ok:
                return {"ok": False, "error": f"发送给 Agent 失败：{err}"}

            request_id = ""
            if isinstance(data, dict):
                res = data.get("result") if isinstance(data.get("result"), dict) else data
                request_id = _pick_first_str(res, ("requestId", "request_id", "id"))

            if request_id and on_async_result is not None:
                threading.Thread(
                    target=self._wait_and_read_agent,
                    args=(request_id, target_id, label, prompt, on_async_result),
                    daemon=True,
                ).start()

            return {
                "ok": True,
                "requestId": request_id,
                "targetId": target_id,
                "targetLabel": label,
                "commandText": prompt,
                "status": "accepted",
                "replyPreview": f"已发送给 {label}" + ("（正在等待回复...）" if request_id else ""),
            }

        # 2) Terminal Agent: try `orca orchestration send`, fallback to `orca terminal send`
        if target_kind == "terminal_agent":
            to_addr = terminal_handle or target_id
            ok, data, err = self._run_cli(
                [
                    "orchestration", "send",
                    "--to", to_addr,
                    "--subject", "RayNeo Voice Command",
                    "--body", prompt,
                    "--json",
                ],
                timeout=15.0,
            )
            if not ok and terminal_handle:
                ok, data, err = self._run_cli(
                    ["terminal", "send", "--terminal", terminal_handle, "--text", prompt, "--enter", "--json"],
                    timeout=15.0,
                )
            if not ok:
                return {"ok": False, "error": f"发送到终端 Agent 失败：{err}"}
            return {
                "ok": True,
                "requestId": "",
                "targetId": target_id,
                "targetLabel": label,
                "commandText": prompt,
                "status": "sent",
                "replyPreview": f"已投递到终端 Agent「{label}」",
            }

        # 3) Plain Terminal: `orca terminal send --terminal <handle> --text <prompt> --enter --json`
        if target_kind == "terminal":
            handle = terminal_handle or target_id
            ok, _, err = self._run_cli(
                ["terminal", "send", "--terminal", handle, "--text", prompt, "--enter", "--json"],
                timeout=15.0,
            )
            if not ok:
                return {"ok": False, "error": f"终端发送失败：{err}"}

            if on_async_result is not None:
                def read_screen_later():
                    time.sleep(1.5)
                    res = self.read_reply(handle, "terminal", handle)
                    on_async_result({
                        "type": "command_result",
                        "ok": res.get("ok", False),
                        "requestId": "",
                        "targetId": handle,
                        "targetLabel": label,
                        "commandText": prompt,
                        "status": "done",
                        "reply": res.get("reply") or res.get("error") or "终端已执行",
                    })
                threading.Thread(target=read_screen_later, daemon=True).start()

            return {
                "ok": True,
                "requestId": "",
                "targetId": handle,
                "targetLabel": label,
                "commandText": prompt,
                "status": "sent",
                "replyPreview": f"已向终端「{label}」发送命令，正在读取回显...",
            }

        # 4) Worktree: launch a new agent tab in that worktree with the voice prompt
        if target_kind == "worktree":
            chosen_agent = agent or "claude"
            args = ["agent", "launch", "--agent", chosen_agent, "--worktree", target_id, "--prompt", prompt, "--json"]
            ok, data, err = self._run_cli(args, timeout=25.0)
            if not ok:
                return {"ok": False, "error": f"启动 Agent 失败：{err}"}
            new_sid = ""
            if isinstance(data, dict):
                res = data.get("result") if isinstance(data.get("result"), dict) else data
                new_sid = _pick_first_str(res, ("sessionId", "orcaSessionId"))
                if new_sid and not new_sid.startswith("orca_session_id:"):
                    new_sid = f"orca_session_id:{new_sid}"
            return {
                "ok": True,
                "requestId": "",
                "targetId": new_sid or target_id,
                "targetLabel": label,
                "commandText": prompt,
                "status": "launched",
                "replyPreview": f"已在 {label} 启动 {chosen_agent} 执行语音任务",
            }

        # 5) Repo: create a new worktree and launch an agent with the voice prompt
        if target_kind == "repo":
            chosen_agent = agent or "claude"
            task_name = _slugify_task_name(prompt)
            args = [
                "worktree", "create",
                "--repo", target_id,
                "--name", task_name,
                "--agent", chosen_agent,
                "--prompt", prompt,
                "--json",
            ]
            ok, _, err = self._run_cli(args, timeout=30.0)
            if not ok:
                return {"ok": False, "error": f"创建 Worktree 任务失败：{err}"}
            return {
                "ok": True,
                "requestId": "",
                "targetId": target_id,
                "targetLabel": f"{label} ({task_name})",
                "commandText": prompt,
                "status": "created",
                "replyPreview": f"已创建新 Worktree「{task_name}」并启动 {chosen_agent}",
            }

        return {"ok": False, "error": f"不支持的目标类型: {target_kind}"}

    def _wait_and_read_agent(self, request_id: str, session_id: str, label: str, prompt: str, callback) -> None:
        ok, wait_data, err = self._run_cli(
            ["agent", "wait", request_id, "--timeout", "60", "--json"],
            timeout=65.0,
        )
        read_res = self.read_reply(session_id, "chat_agent")
        reply_text = read_res.get("reply") or ""

        if ok:
            status = "done"
            if not reply_text:
                reply_text = "Agent 已完成本轮回复（可在 Orca 桌面端查看详情）。"
        else:
            status = "running" if "timed_out" in str(wait_data) or "timeout" in err.lower() else "error"
            if not reply_text:
                reply_text = f"Agent 仍在执行中（稍后点「拉回复」查看）：{err}" if status == "running" else f"等待回复异常：{err}"

        callback({
            "type": "command_result",
            "ok": status != "error",
            "requestId": request_id,
            "targetId": session_id,
            "targetLabel": label,
            "commandText": prompt,
            "status": status,
            "reply": reply_text,
        })

    # ---- Read Latest Reply / Screen ----

    def read_reply(self, target_id: str, target_kind: str = "chat_agent", terminal_handle: str = "") -> dict:
        if self.mock:
            with self._mock_lock:
                items = self._mock_history.get(target_id) or [
                    f"Mock 目标 {target_id} 当前状态正常，暂无更多输出。"
                ]
                return {"ok": True, "targetId": target_id, "reply": items[-1]}

        if not target_id:
            return {"ok": False, "error": "请先选择一个 Orca 目标"}

        if target_kind == "terminal":
            handle = terminal_handle or target_id
            ok, data, err = self._run_cli(["terminal", "read", "--terminal", handle, "--screen", "--json"], timeout=12.0)
            if not ok:
                return {"ok": False, "error": f"读取终端失败：{err}"}
            return {"ok": True, "targetId": handle, "reply": _extract_transcript_reply(data)}

        if target_kind in ("chat_agent", "terminal_agent"):
            ok, data, err = self._run_cli(["agent", "read", target_id, "--limit", "6", "--json"], timeout=12.0)
            if not ok:
                if terminal_handle:
                    ok2, data2, err2 = self._run_cli(
                        ["terminal", "read", "--terminal", terminal_handle, "--screen", "--json"],
                        timeout=12.0,
                    )
                    if ok2:
                        return {"ok": True, "targetId": target_id, "reply": _extract_transcript_reply(data2)}
                    return {"ok": False, "error": f"读取回复失败：{err2}"}
                return {"ok": False, "error": f"读取 Agent 回复失败：{err}"}
            return {"ok": True, "targetId": target_id, "reply": _extract_transcript_reply(data)}

        return {"ok": False, "error": "该目标类型暂不支持读取对话历史，请先向它发送指令启动 Agent。"}


# ---------------------------------------------------------------------------
# Pure-Python RFC 6455 WebSocket Server over TLS (Thread-Safe Writes)
# ---------------------------------------------------------------------------

class BufferedSocketReader:
    def __init__(self, sock, initial_bytes: bytes = b""):
        self.sock = sock
        self.buf = bytearray(initial_bytes)

    def read_exact(self, n: int):
        while len(self.buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self.buf)))
            if not chunk:
                return None
            self.buf.extend(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out


class WsConnection:
    def __init__(self, tls_sock):
        self.sock = tls_sock
        self.write_lock = threading.Lock()
        self.closed = False

    def send_frame(self, opcode: int, payload: bytes) -> None:
        with self.write_lock:
            if self.closed:
                return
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
            self.sock.sendall(bytes(header) + payload)

    def send_json(self, obj: dict) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        if len(raw) > MAX_WS_PAYLOAD_BYTES:
            # Trim large reply fields safely to stay within RayNeo paired frame limit
            trimmed = dict(obj)
            for key in ("reply", "replyPreview", "error"):
                if isinstance(trimmed.get(key), str) and len(trimmed[key]) > 2400:
                    trimmed[key] = trimmed[key][:2400] + "\n...(已截断)"
            raw = json.dumps(trimmed, ensure_ascii=False).encode("utf-8")
        try:
            self.send_frame(0x1, raw)
        except OSError:
            self.closed = True


def ws_read_message(reader: BufferedSocketReader, conn: WsConnection):
    fragments = []
    msg_opcode = None

    while True:
        hdr = reader.read_exact(2)
        if hdr is None:
            return None, None
        b1, b2 = hdr[0], hdr[1]
        fin = (b1 & 0x80) != 0
        opcode = b1 & 0x0F
        masked = (b2 & 0x80) != 0
        length = b2 & 0x7F

        if length == 126:
            ext = reader.read_exact(2)
            if ext is None:
                return None, None
            length = struct.unpack("!H", ext)[0]
        elif length == 127:
            ext = reader.read_exact(8)
            if ext is None:
                return None, None
            length = struct.unpack("!Q", ext)[0]

        mask_key = reader.read_exact(4) if masked else None
        if masked and mask_key is None:
            return None, None

        payload = reader.read_exact(length) if length > 0 else b""
        if payload is None:
            return None, None

        if masked:
            payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

        if opcode == 0x8:  # Close
            try:
                conn.send_frame(0x8, payload[:2])
            except OSError:
                pass
            conn.closed = True
            return None, None
        if opcode == 0x9:  # Ping
            try:
                conn.send_frame(0xA, payload)
            except OSError:
                pass
            continue
        if opcode == 0xA:  # Pong
            continue

        if opcode != 0x0:
            msg_opcode = opcode
        fragments.append(payload)
        if fin:
            return msg_opcode, b"".join(fragments)


def handle_wss_client(ctx: ssl.SSLContext, raw_sock: socket.socket, addr, adapter: OrcaAdapter):
    t0 = time.monotonic()
    tls_sock = None
    conn = None
    try:
        raw_sock.settimeout(15.0)
        tls_sock = ctx.wrap_socket(raw_sock, server_side=True)

        raw_req = bytearray()
        while b"\r\n\r\n" not in raw_req:
            chunk = tls_sock.recv(4096)
            if not chunk:
                return
            raw_req.extend(chunk)
            if len(raw_req) > 32768:
                return

        split_idx = raw_req.index(b"\r\n\r\n")
        header_text = bytes(raw_req[:split_idx]).decode("iso-8859-1", errors="replace")
        leftover = bytes(raw_req[split_idx + 4 :])
        lines = header_text.split("\r\n")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        ws_key = headers.get("sec-websocket-key")
        if not ws_key:
            body = json.dumps({
                "status": "GlassRead Orca WSS Bridge Ready",
                "endpoint": "/orca",
                "mock": adapter.mock,
            }).encode("utf-8")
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
        tls_sock.settimeout(None)

        conn = WsConnection(tls_sock)
        dt = time.monotonic() - t0
        print(f"[Orca-WSS +{dt:.2f}s] Connected: {addr[0]}:{addr[1]}")

        reader = BufferedSocketReader(tls_sock, leftover)
        while True:
            opcode, data = ws_read_message(reader, conn)
            if opcode is None:
                break
            if opcode != 0x1:
                continue

            try:
                req = json.loads(data.decode("utf-8"))
            except Exception:
                conn.send_json({"ok": False, "type": "error", "error": "Invalid JSON"})
                continue

            req_id = req.get("id", 0)
            op = req.get("op", "")

            if op == "ping":
                conn.send_json({"id": req_id, "ok": True, "type": "pong"})
                continue

            if op == "status":
                st = adapter.get_status()
                conn.send_json({"id": req_id, "ok": True, "type": "status", **st})
                continue

            if op == "list_targets":
                payload = adapter.list_targets()
                print(f"[Orca-WSS] list_targets -> {len(payload.get('targets', []))} targets")
                conn.send_json({"id": req_id, "ok": True, "type": "targets", **payload})
                continue

            if op == "send_command":
                text = str(req.get("text") or "")
                target_id = str(req.get("targetId") or "")
                target_kind = str(req.get("targetKind") or "auto")
                target_label = str(req.get("targetLabel") or "")
                terminal_handle = str(req.get("terminalHandle") or "")
                steer = bool(req.get("steer", False))
                agent = str(req.get("agent") or "")
                print(f"[Orca-WSS] send_command -> [{target_kind}] {target_label or target_id}: {text[:80]}")

                def push_async(event: dict):
                    if not conn.closed:
                        conn.send_json(event)

                res = adapter.send_command(
                    text=text,
                    target_id=target_id,
                    target_kind=target_kind,
                    target_label=target_label,
                    terminal_handle=terminal_handle,
                    steer=steer,
                    agent=agent,
                    on_async_result=push_async,
                )
                conn.send_json({"id": req_id, "type": "command_ack", **res})
                continue

            if op == "read_reply":
                target_id = str(req.get("targetId") or "")
                target_kind = str(req.get("targetKind") or "chat_agent")
                terminal_handle = str(req.get("terminalHandle") or "")
                res = adapter.read_reply(target_id, target_kind, terminal_handle)
                conn.send_json({"id": req_id, "type": "reply", **res})
                continue

            conn.send_json({"id": req_id, "ok": False, "type": "error", "error": f"Unknown op: {op}"})

    except (OSError, ssl.SSLError) as exc:
        dt = time.monotonic() - t0
        print(f"[Orca-WSS +{dt:.2f}s] Closed ({addr[0]}:{addr[1]}): {exc}")
    finally:
        if conn is not None:
            conn.closed = True
        for sock in (tls_sock, raw_sock):
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass


def start_wss_server(wss_port: int, cert_path: str, key_path: str, adapter: OrcaAdapter):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", wss_port))
    srv.listen(16)

    def accept_loop():
        while True:
            try:
                raw_sock, addr = srv.accept()
                threading.Thread(
                    target=handle_wss_client,
                    args=(ctx, raw_sock, addr, adapter),
                    daemon=True,
                ).start()
            except OSError:
                break

    threading.Thread(target=accept_loop, daemon=True).start()
    return srv


def try_copy_clipboard(text: str) -> bool:
    candidates = [
        ["pbcopy"],
        ["wl-copy"],
        ["xclip", "-selection", "clipboard"],
        ["termux-clipboard-set"],
        ["clip"],
    ]
    for cmd in candidates:
        if shutil.which(cmd[0]):
            try:
                subprocess.run(cmd, input=text.encode("utf-8"), check=True, timeout=2)
                return True
            except Exception:
                pass
    return False


def try_print_qr(text: str) -> None:
    qrencode = shutil.which("qrencode")
    if qrencode:
        try:
            out = subprocess.check_output(
                [qrencode, "-t", "ANSIUTF8", text],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=3,
            )
            print("【手机镜阅 → Orca 页签 → 扫码配对】：")
            print(out)
            return
        except Exception:
            pass
    try:
        import qrcode  # type: ignore
        qr = qrcode.QRCode(border=1)
        qr.add_data(text)
        qr.make(fit=True)
        print("【手机镜阅 → Orca 页签 → 扫码配对】：")
        qr.print_ascii(invert=True)
    except Exception:
        pass


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)

    parser = argparse.ArgumentParser(description="RayNeo iO <-> Orca Voice WSS Bridge")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ORCA_WSS_PORT", "8444")), help="WSS listen port (default: 8444)")
    parser.add_argument("--host", default="", help="Preferred LAN/Tailscale IP or hostname to advertise")
    parser.add_argument("--orca-bin", default=os.environ.get("ORCA_BIN", ""), help="Explicit path to orca / orca-ide CLI")
    parser.add_argument("--environment", default=os.environ.get("ORCA_ENVIRONMENT", ""), help="Optional paired Remote Orca Server selector")
    parser.add_argument("--mock", action="store_true", help="Run in offline mock mode (no Orca installation required)")
    args = parser.parse_args()

    host_ips = detect_host_ips()
    if args.host and args.host not in host_ips:
        host_ips.insert(0, args.host)

    cert_path, key_path, fingerprint = ensure_tls_cert(host_ips, extra_host=args.host)
    orca_bin = detect_orca_binary(args.orca_bin)
    adapter = OrcaAdapter(orca_bin=orca_bin, environment=args.environment, mock=args.mock)
    status = adapter.get_status()

    srv = start_wss_server(args.port, cert_path, key_path, adapter)

    preferred_host = args.host or (host_ips[0] if host_ips else "127.0.0.1")
    primary_pair = f"wss://{preferred_host}:{args.port}/orca#{fingerprint}"
    copied = try_copy_clipboard(primary_pair)

    print("=" * 64)
    print("镜阅 Reader · Orca 语音指挥加密桥接已启动 (EC-P256 WSS)")
    print("=" * 64)
    print(f"Orca CLI   : {orca_bin}" + (" [MOCK 模拟模式]" if args.mock else ""))
    print(f"Orca 状态  : {status['summary']}")
    print("-" * 64)
    print("【推荐配对码（复制到手机镜阅 Orca 页签粘贴，或扫码直连）】：")
    print()
    print(primary_pair)
    print()
    if len(host_ips) > 1:
        print("【其他可用地址（局域网 / Tailscale）】：")
        for ip in host_ips:
            if ip != preferred_host:
                tag = "Tailscale" if is_tailscale_ip(ip) else "LAN"
                print(f"  [{tag}] wss://{ip}:{args.port}/orca#{fingerprint}")
        print()
    if copied:
        print("✓ 推荐配对码已自动复制到系统剪贴板！")
    try_print_qr(primary_pair)
    print("-" * 64)
    print("按 Ctrl+C 停止桥接服务。")

    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        print("\nOrca bridge stopped.")
    finally:
        try:
            srv.close()
        except OSError:
            pass


if __name__ == "__main__":
    main()
