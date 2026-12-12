#!/usr/bin/env python3
"""Small, dependency-free curses front end for PanoOn's Linux CLI tools."""

from __future__ import annotations

import base64
from collections import deque
import getpass
import json
import locale
import math
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import uuid
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from runtime_logging import initialize, operation


DEFAULT_SERVER = "http://127.0.0.1:8787"
TMUX_SOCKET = os.environ.get("PANOON_TMUX_SOCKET", "panoon")
REFRESH_SECONDS = 2.0
PROXY_PROBE_PANOID = "0aQbHE7xmr8y6B0_swzGXQ"
PROXY_PROBE_TILE_URL = "https://streetviewpixels-pa.googleapis.com/v1/tile"
PROXY_PROBE_USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) Firefox/131.0"

# The dashboard mirrors the controller's web console: speed is sampled from the
# cumulative completed count between refreshes and smoothed over a short window,
# then converted to MB/s with the same average image size the web console uses.
SPEED_SAMPLE_LIMIT = 5
AVERAGE_IMAGE_MEGABYTES = 0.53
ACTIVE_JOB_STATES = ("running", "queued")
JOB_STATE_LABELS = {
    "running": "运行中",
    "queued": "排队中",
    "completed": "已完成",
    "completed_with_errors": "完成(有失败)",
    "failed": "失败",
    "cancelled": "已取消",
}

# Keep these pairs aligned with TensorMesh's curses palette.  Pair zero remains
# the terminal default; fixed backgrounds are reserved for chrome and prompts.
CP_NORMAL = 0
CP_SELECTED = 2
CP_GREEN = 3
CP_YELLOW = 4
CP_RED = 5
CP_GREEN_SEL = 6
CP_YELLOW_SEL = 7
CP_RED_SEL = 8
CP_TITLE = 9
CP_PROMPT = 10
CP_MUTED = 11
CP_CARD = 13
CP_CARD_SELECTED = 14
CP_TRAFFIC_RED = 15
CP_TRAFFIC_YELLOW = 16
CP_TRAFFIC_GREEN = 17

_COLORS_READY = False

PROFILES = {
    "quick": {"label": "快速 1024x512 / zoom 2 / JPEG 90", "zoom": 2, "resize": "1024x512", "jpeg": 90},
    "balanced": {"label": "均衡 2048x1024 / zoom 3 / JPEG 95", "zoom": 3, "resize": "2048x1024", "jpeg": 95},
    "quality": {"label": "高质量 4096x2048 / zoom 4 / JPEG 95", "zoom": 4, "resize": "4096x2048", "jpeg": 95},
}


def config_path() -> Path:
    override = os.environ.get("PANOON_CLI_CONFIG", "").strip()
    if override:
        return Path(override).expanduser()
    root = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return root / "panoon" / "config.json"


def default_terminal_config() -> dict:
    return {
        "proxyPort": None,
        "panoidFile": "",
        "outputDir": "",
        "profile": "balanced",
        "workerCount": 8,
        "publicServerUrl": os.environ.get("PANOON_PUBLIC_SERVER_URL", ""),
        "workerName": f"PanoOn Worker {getpass.getuser()}",
        "workerSpec": "",
    }


def load_config() -> dict:
    path = config_path()
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            value = {}
    except FileNotFoundError:
        value = {}
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError(f"无法读取配置 {path}: {error}") from error
    value.setdefault("serverUrl", os.environ.get("PANOON_SERVICE_URL", DEFAULT_SERVER))
    value.setdefault("pairingCode", "")
    value.setdefault("history", [])
    terminal = value.setdefault("terminalUi", {})
    if not isinstance(terminal, dict):
        terminal = {}
        value["terminalUi"] = terminal
    for key, default in default_terminal_config().items():
        terminal.setdefault(key, default)
    if terminal.get("profile") not in PROFILES:
        terminal["profile"] = "balanced"
    terminal["workerCount"] = max(1, min(128, safe_int(terminal.get("workerCount"), 8)))
    return value


def save_config(config: dict) -> None:
    path = config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(prefix=".config-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(config, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        try:
            os.chmod(temporary_name, 0o600)
        except OSError:
            pass
        os.replace(temporary_name, path)
    finally:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass


def save_preferences(config: dict) -> None:
    """Merge TUI preferences without erasing history written by child CLIs."""
    latest = load_config()
    latest["serverUrl"] = config.get("serverUrl") or latest.get("serverUrl") or DEFAULT_SERVER
    latest["pairingCode"] = config.get("pairingCode", latest.get("pairingCode", ""))
    latest["terminalUi"].update(config.get("terminalUi") or {})
    save_config(latest)
    config.clear()
    config.update(latest)


def safe_int(value: object, default: int = 0) -> int:
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return default


def expand_path(value: str) -> Path:
    return Path(os.path.expandvars(os.path.expanduser(value.strip()))).resolve()


def normalized_server(value: str) -> str:
    text = value.strip().rstrip("/")
    if not re.match(r"^https?://[^/\s]+(?:/.*)?$", text):
        raise ValueError("控制器地址必须以 http:// 或 https:// 开头")
    return text


def runtime_state_dir() -> Path:
    override = os.environ.get("PANOON_RUNTIME_STATE_DIR", "").strip()
    if override:
        return Path(override)
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return base / "PanoOn" / "runtime"


def loopback_accepting(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.4):
            return True
    except OSError:
        return False


_FOLLOWED: dict[str, tuple[float, str]] = {}


def follow_local_controller(server: str) -> str:
    """The desktop's controller when it moved off a held 8787.

    Mirrors controller_discovery::follow_local_controller in the Rust CLI:
    only the default local endpoint follows, and only while nothing answers
    on 8787 and the recorded port does.
    """
    text = normalized_server(server)
    parsed = urllib.parse.urlparse(text)
    if (parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "localhost", "::1")
            or parsed.port != 8787 or parsed.path not in ("", "/") or parsed.query):
        return text
    cached = _FOLLOWED.get(text)
    if cached and cached[0] > time.monotonic():
        return cached[1]
    result = text
    try:
        record = json.loads((runtime_state_dir() / "local-controller.json").read_text(encoding="utf-8"))
        port = int(record["port"])
    except (OSError, ValueError, KeyError, TypeError):
        port = 0
    if 1024 <= port <= 65535 and port != 8787 and loopback_accepting(port) and not loopback_accepting(8787):
        result = f"http://127.0.0.1:{port}"
    _FOLLOWED[text] = (time.monotonic() + 10.0, result)
    return result


def endpoint(server: str, path: str) -> str:
    return follow_local_controller(server) + "/" + path.lstrip("/")


def api_json(server: str, path: str, method: str = "GET", payload: dict | None = None, timeout: float = 2.0) -> dict:
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        endpoint(server, path),
        data=body,
        method=method,
        headers={"content-type": "application/json"} if body is not None else {},
    )
    # Controller traffic is LAN/loopback traffic. Never inherit an internet
    # proxy from the user's shell; the per-user proxy is only for Street View.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=timeout) as response:
        value = json.loads(response.read().decode("utf-8"))
    if not isinstance(value, dict):
        raise RuntimeError("控制器返回了非对象 JSON")
    return value


def test_pairing_code(server: str, pairing_code: str) -> tuple[str, str]:
    """Validate a pairing code without registering a Worker or changing controller state."""
    try:
        response = api_json(
            server,
            "/v1/distributed/connect",
            method="POST",
            payload={"pairingCode": pairing_code},
            timeout=5.0,
        )
    except urllib.error.HTTPError as error:
        try:
            body = json.loads(error.read().decode("utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            body = {}
        if error.code == 403 and body.get("error") == "invalid_pairing_code":
            return "invalid", "控制器拒绝了当前保存的配对码；请重新输入控制器提供的配对码。"
        return "error", f"无法校验控制器配对码：HTTP {error.code}"
    except Exception as error:
        return "error", f"无法校验控制器配对码：{error}"
    if response.get("ok") is not True:
        return "error", "控制器未确认配对码有效，未启动 Worker。"
    return "valid", "控制器配对码校验通过。"


def run_command(args: list[str], timeout: float = 30.0) -> tuple[int, str]:
    try:
        logger = initialize("terminal")
        environment = {**os.environ, "PANOON_DIAGNOSTICS_DIR": str(logger.root), "PANOON_LOG_RUN_ID": logger.identity["runId"],
                       "PANOON_LOG_PARENT_PROCESS_ID": logger.identity["processInstanceId"], "PANOON_LOG_PROCESS_ID": str(uuid.uuid4())}
        completed = subprocess.run(args, text=True, capture_output=True, timeout=timeout, check=False, env=environment)
        output = "\n".join(part.strip() for part in (completed.stdout, completed.stderr) if part.strip())
        return completed.returncode, output
    except FileNotFoundError:
        return 127, f"command not found: {args[0]}"
    except subprocess.TimeoutExpired:
        return 124, f"command timed out: {args[0]}"


def find_binary(name: str) -> str:
    extension = ".exe" if os.name == "nt" else ""
    configured = Path(os.environ.get("PANOON_BIN_DIR", "")).expanduser()
    candidates = []
    if str(configured) not in ("", "."):
        candidates.append(configured / f"{name}{extension}")
    located = shutil.which(f"{name}{extension}") or shutil.which(name)
    if located:
        candidates.append(Path(located))
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    raise RuntimeError(f"找不到 {name}；请确认 panoon、panoon-tui、panoon-worker 安装在同一目录")


def worker_session_name() -> str:
    override = os.environ.get("PANOON_WORKER_SESSION", "").strip()
    if override:
        return re.sub(r"[^A-Za-z0-9_-]+", "-", override).strip("-")[:80] or "panoon-worker"
    user = re.sub(r"[^A-Za-z0-9_-]+", "-", getpass.getuser()).strip("-") or "user"
    return f"panoon-worker-{user}"[:80]


def worker_log_path() -> Path:
    root = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "panoon" / "terminal-ui"
    root.mkdir(parents=True, exist_ok=True)
    return root / "worker.log"


def tmux_command(*args: str, timeout: float = 10.0) -> tuple[int, str]:
    return run_command(["tmux", "-L", TMUX_SOCKET, *args], timeout=timeout)


def worker_session_state() -> str:
    session = worker_session_name()
    code, _ = tmux_command("has-session", "-t", session)
    if code != 0:
        return "stopped"
    code, pane = tmux_command("list-panes", "-t", session, "-F", "#{pane_dead}")
    if code == 0 and pane.strip().splitlines() and all(line.strip() == "1" for line in pane.splitlines()):
        return "exited"
    return "running"


def capture_worker_log(lines: int = 80) -> str:
    chunks = []
    log = worker_log_path()
    if log.is_file():
        try:
            chunks.extend(log.read_text(encoding="utf-8", errors="replace").splitlines()[-lines:])
        except OSError:
            pass
    code, pane = tmux_command("capture-pane", "-p", "-t", worker_session_name(), "-S", f"-{lines}")
    if code == 0 and pane.strip():
        chunks.extend(pane.splitlines())
    return "\n".join(chunks[-lines:]) or "暂无 Worker 日志。"


def download_session_name() -> str:
    override = os.environ.get("PANOON_DOWNLOAD_SESSION", "").strip()
    if override:
        return re.sub(r"[^A-Za-z0-9_-]+", "-", override).strip("-")[:80] or "panoon-download"
    user = re.sub(r"[^A-Za-z0-9_-]+", "-", getpass.getuser()).strip("-") or "user"
    return f"panoon-download-{user}"[:80]


def download_log_path() -> Path:
    root = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "panoon" / "terminal-ui"
    root.mkdir(parents=True, exist_ok=True)
    return root / "download.log"


def download_session_state() -> str:
    session = download_session_name()
    code, _ = tmux_command("has-session", "-t", session)
    if code != 0:
        return "stopped"
    code, pane = tmux_command("list-panes", "-t", session, "-F", "#{pane_dead}")
    if code == 0 and pane.strip().splitlines() and all(line.strip() == "1" for line in pane.splitlines()):
        return "exited"
    return "running"


def capture_download_log(lines: int = 80) -> str:
    log = download_log_path()
    if log.is_file():
        try:
            return "\n".join(log.read_text(encoding="utf-8", errors="replace").splitlines()[-lines:]) or "暂无下载日志。"
        except OSError:
            pass
    return "暂无下载日志。"


def start_local_download(config: dict, proxy_port: int, workers: int, profile_name: str) -> tuple[bool, str]:
    """Run this machine's download in its own tmux process, like the Worker."""
    if shutil.which("tmux") is None:
        return False, "服务器未安装 tmux，无法在后台运行下载。"
    terminal = config["terminalUi"]
    cli = find_binary("panoon-tui")
    profile = PROFILES[profile_name]
    panoid_file = str(terminal.get("panoidFile") or "")
    output_dir = str(terminal.get("outputDir") or "")
    if not panoid_file or not output_dir:
        return False, "请先填写 Pano ID 文件与输出目录。"
    if download_session_state() == "running":
        return False, f"已有本机下载在运行；请先按 S 停止（会话 {download_session_name()}）。"
    log = download_log_path()
    args = [
        cli, "download", "--input", panoid_file, "--output", output_dir,
        "--proxy-port", str(proxy_port), "--resize", profile["resize"],
        "--zoom", str(profile["zoom"]), "--workers", str(workers),
        "--jpeg-quality", str(profile["jpeg"]),
    ]
    shell_line = f"exec {shlex.join(args)} >> {shlex.quote(str(log))} 2>&1"
    code, output = tmux_command(
        "new-session", "-d", "-s", download_session_name(), f"sh -lc {shlex.quote(shell_line)}"
    )
    if code != 0:
        return False, output or "无法创建本机下载会话。"
    tmux_command("set-option", "-t", download_session_name(), "remain-on-exit", "on")
    time.sleep(1.0)
    if download_session_state() == "exited":
        return False, "本机下载启动失败：\n" + capture_download_log(20)
    return True, f"本机直连下载已在 tmux 会话 {download_session_name()} 中启动。"


def stop_local_download() -> tuple[bool, str]:
    if download_session_state() == "stopped":
        return True, "当前用户没有正在运行的本机下载。"
    code, output = tmux_command("kill-session", "-t", download_session_name())
    if code == 0:
        return True, "本机下载已停止。"
    return False, output or "停止本机下载失败。"


def worker_spec(server: str, proxy_port: int, workers: int, name: str) -> str:    return json.dumps(
        {"server": normalized_server(server), "proxyPort": proxy_port, "workers": workers, "name": name},
        sort_keys=True,
        ensure_ascii=True,
        separators=(",", ":"),
    )


def start_worker(config: dict, server: str, proxy_port: int, workers: int, name: str) -> tuple[bool, str]:
    terminal = config["terminalUi"]
    desired_spec = worker_spec(server, proxy_port, workers, name)
    state = worker_session_state()
    if state == "running":
        if terminal.get("workerSpec") == desired_spec:
            return True, "已复用当前用户正在后台运行的 Worker。"
        return False, "已有 Worker 使用不同配置运行；请先按 S 停止，再重新启动。"
    pairing_state, pairing_detail = test_pairing_code(server, str(config.get("pairingCode", "")))
    if pairing_state != "valid":
        return False, pairing_detail
    if state == "exited":
        tmux_command("kill-session", "-t", worker_session_name())
    if shutil.which("tmux") is None:
        return False, "服务器未安装 tmux，无法保证退出 TUI 后继续运行。"

    worker = find_binary("panoon-worker")
    cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "panoon" / "worker"
    cache.mkdir(parents=True, exist_ok=True)
    log = worker_log_path()
    args = [
        worker, "run", "--server", normalized_server(server), "--pairing-code", config["pairingCode"],
        "--name", name, "--workers", str(workers), "--real", "--proxy-port", str(proxy_port),
        "--temp-dir", str(cache),
    ]
    shell_line = f"exec {shlex.join(args)} >> {shlex.quote(str(log))} 2>&1"
    tmux_shell_command = f"sh -lc {shlex.quote(shell_line)}"
    code, output = tmux_command("new-session", "-d", "-s", worker_session_name(), tmux_shell_command)
    if code != 0:
        return False, output or "无法创建 Worker tmux 会话。"
    tmux_command("set-option", "-t", worker_session_name(), "remain-on-exit", "on")
    terminal["workerSpec"] = desired_spec
    save_preferences(config)
    time.sleep(1.2)
    if worker_session_state() == "exited":
        return False, "Worker 启动失败：\n" + capture_worker_log(24)
    return True, f"Worker 已在 tmux 会话 {worker_session_name()} 中后台运行。"


def stop_worker(config: dict) -> tuple[bool, str]:
    state = worker_session_state()
    if state == "stopped":
        return True, "当前用户没有后台 Worker。"
    code, output = tmux_command("kill-session", "-t", worker_session_name())
    if code == 0:
        return True, "当前用户的后台 Worker 已停止。"
    return False, output or "停止 Worker 失败。"


def remembered_worker_settings(config: dict) -> tuple[str, int | None, int, str]:
    terminal = config["terminalUi"]
    try:
        saved = json.loads(str(terminal.get("workerSpec") or "{}"))
        if not isinstance(saved, dict):
            saved = {}
    except json.JSONDecodeError:
        saved = {}
    server = normalized_server(
        saved.get("server")
        or terminal.get("publicServerUrl")
        or config.get("serverUrl")
        or DEFAULT_SERVER
    )
    proxy_port = saved.get("proxyPort", terminal.get("proxyPort"))
    if not isinstance(proxy_port, int) or isinstance(proxy_port, bool) or not 1 <= proxy_port <= 65535:
        proxy_port = None
    workers = max(1, min(128, safe_int(saved.get("workers", terminal.get("workerCount")), 8)))
    name = str(saved.get("name") or terminal.get("workerName") or f"PanoOn Worker {getpass.getuser()}")
    return server, proxy_port, workers, name


def resume_worker_flow(stdscr, config: dict) -> str:
    terminal = config["terminalUi"]
    server, proxy_port, workers, name = remembered_worker_settings(config)
    if proxy_port is None:
        port_text = prompt_checked(stdscr, "当前用户自己的 HTTP/mixed 代理端口", "", validate_port)
        if port_text is None:
            return "已取消续跑 Worker。"
        proxy_port = int(port_text)
        terminal["proxyPort"] = proxy_port
        save_preferences(config)
    try:
        api_json(server, "/health", timeout=2.0)
    except Exception as error:
        return f"控制器不可用：{error}"
    proxy_ok, proxy_detail = test_proxy(proxy_port)
    if not proxy_ok:
        return proxy_detail
    if not ensure_valid_pairing_code(stdscr, config, server):
        return "配对码未通过校验，已取消续跑 Worker。"
    _ok, detail = start_worker(config, server, proxy_port, workers, name)
    return detail


def proxy_probe_tile_request() -> urllib.request.Request:
    tile_url = PROXY_PROBE_TILE_URL + "?" + urllib.parse.urlencode({
        "cb_client": "maps_sv.tactile",
        "panoid": PROXY_PROBE_PANOID,
        "zoom": 0,
        "x": 0,
        "y": 0,
    })
    return urllib.request.Request(tile_url, headers={
        "User-Agent": PROXY_PROBE_USER_AGENT,
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
    })


def test_proxy(proxy_port: int) -> tuple[bool, str]:
    try:
        with socket.create_connection(("127.0.0.1", proxy_port), timeout=3):
            pass
    except OSError as error:
        return False, f"127.0.0.1:{proxy_port} 无法连接：{error}"
    proxy = f"http://127.0.0.1:{proxy_port}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    try:
        with opener.open("https://www.google.com/generate_204", timeout=10) as response:
            if response.status not in (200, 204):
                return False, f"Google 代理预检返回 HTTP {response.status}"
    except Exception as error:
        return False, f"Google 代理预检失败：{error}"
    tile_request = proxy_probe_tile_request()
    try:
        with opener.open(tile_request, timeout=10) as response:
            tile_status = response.status
            tile_content_type = response.headers.get_content_type()
            tile_signature = response.read(3)
    except urllib.error.HTTPError as error:
        return False, f"街景瓦片代理预检返回 HTTP {error.code}"
    except Exception as error:
        return False, f"街景瓦片代理预检失败：{error}"
    if tile_status != 200:
        return False, f"街景瓦片代理预检返回 HTTP {tile_status}"
    if tile_content_type != "image/jpeg" or tile_signature != b"\xff\xd8\xff":
        return False, f"街景瓦片代理预检返回了无效内容（{tile_content_type}）。"
    return True, f"代理 {proxy} 已通过 Google 连通性和真实街景瓦片检查。"


def parse_created_job(output: str) -> str:
    match = re.search(r"created distributed job\s+([A-Za-z0-9_-]+)", output)
    return match.group(1) if match else ""


def create_distributed_job(config: dict, panoid_file: Path, output_dir: Path, profile_name: str) -> tuple[bool, str]:
    profile = PROFILES[profile_name]
    cli = find_binary("panoon-tui")
    args = [
        cli, "--server", normalized_server(config["serverUrl"]), "workers", "job", "create",
        "--input", str(panoid_file), "--output", str(output_dir),
        "--zoom", str(profile["zoom"]), "--resize", profile["resize"],
        "--jpeg-quality", str(profile["jpeg"]),
    ]
    code, output = run_command(args, timeout=120)
    if code != 0:
        return False, output or "创建分布式下载任务失败。"
    job_id = parse_created_job(output)
    if not job_id:
        return False, "控制器已响应，但无法从输出中识别 JOB_ID：\n" + output
    return True, output


def progress_percent(progress: dict) -> float:
    """Web-console percentage: finished work (completed + failed) over total."""
    total = safe_int(progress.get("total"))
    if total <= 0:
        return 0.0
    finished = safe_int(progress.get("completed")) + safe_int(progress.get("failed"))
    return min(100.0, finished / total * 100)


def aggregate_progress(jobs: list) -> dict:
    """Overall totals across controller jobs; cancelled jobs are excluded like the web console."""
    total = completed = failed = 0
    for job in jobs:
        if str(job.get("state") or "").lower() == "cancelled":
            continue
        progress = job.get("progress") or {}
        total += safe_int(progress.get("total"))
        completed += safe_int(progress.get("completed"))
        failed += safe_int(progress.get("failed"))
    return {
        "total": total,
        "completed": completed,
        "failed": failed,
        "remaining": max(0, total - completed - failed),
        "percent": (completed + failed) / total * 100 if total else 0.0,
    }


def job_state_label(state: object) -> str:
    text = str(state or "").strip()
    return JOB_STATE_LABELS.get(text.lower(), text or "未知")


def job_location(job: dict) -> str:
    """City-style label from the last two outputDir segments, matching the web console."""
    options = job.get("options") or {}
    output = str(options.get("outputDir") or job.get("outputDir") or "")
    parts = [
        part
        for part in re.split(r"[\\/]+", output)
        if part and not re.fullmatch(r"[A-Za-z]:", part)
    ]
    if not parts:
        return "?"
    return "/".join(parts[-2:])


def pad(text: object, width: int) -> str:
    value = str(text)
    return value + " " * max(0, width - display_width(value))


def format_eta(seconds: float | None) -> str:
    value = float(seconds or 0.0)
    if not math.isfinite(value) or value <= 0:
        return "-"
    if value < 3600:
        return f"{round(value / 60)} 分钟"
    if value < 86400:
        return f"{value / 3600:.1f} 小时"
    days = int(value // 86400)
    hours = round((value % 86400) / 3600)
    return f"{days} 天 {hours} 小时"


def progress_bar_text(percent: float, width: int) -> str:
    inner = max(1, width - 10)
    filled = min(inner, max(0, round(inner * max(0.0, min(100.0, percent)) / 100)))
    return "[" + "#" * filled + "-" * (inner - filled) + f"] {percent:5.1f}%"


def job_row_text(job: dict) -> str:
    progress = job.get("progress") or {}
    completed = safe_int(progress.get("completed"))
    total = safe_int(progress.get("total"))
    failed = safe_int(progress.get("failed"))
    skipped = safe_int(progress.get('skippedExisting'))
    text = " ".join([
        pad("分布式", 8),
        pad(job_location(job), 18),
        pad(job_state_label(job.get("state")), 12),
        f"{completed:>5}/{total:<6}",
        f"{progress_percent(progress):>6.1f}%",
    ])
    if failed:
        text += f" 失败{failed}"
    if skipped:
        text += f" 跳过{skipped}"
    return text


class SpeedTracker:
    """Sliding average of images/second sampled from the cumulative completed count."""

    def __init__(self, window: int = SPEED_SAMPLE_LIMIT, minimum_interval: float = 0.5):
        self._samples = deque(maxlen=max(1, window))
        self._minimum_interval = minimum_interval
        self._last_at = None
        self._last_done = 0

    def average(self) -> float | None:
        if not self._samples:
            return None
        return sum(self._samples) / len(self._samples)

    def observe(self, done: int, now: float | None = None) -> float | None:
        now = time.monotonic() if now is None else now
        if self._last_at is None or now < self._last_at:
            self._last_at = now
            self._last_done = done
            return self.average()
        elapsed = now - self._last_at
        if elapsed < self._minimum_interval:
            return self.average()
        speed = max(0.0, done - self._last_done) / elapsed
        self._last_at = now
        self._last_done = done
        self._samples.append(speed)
        return self.average()


_SPEED_TRACKER = SpeedTracker()


def load_snapshot(config: dict) -> dict:
    server = config.get("serverUrl") or DEFAULT_SERVER
    snapshot = {
        "server": server,
        "controller": "offline",
        "version": "-",
        "jobs": [],
        "workers": None,
        "totals": None,
        "stale": False,
        "error": "",
        "checkedAt": time.time(),
    }
    try:
        version = api_json(server, "/version", timeout=1.5)
        snapshot["controller"] = "online"
        snapshot["version"] = str(version.get("version", "-"))
        snapshot["workers"] = api_json(server, "/v1/distributed/workers", timeout=1.5)
        # The controller owns distributed job state, so the dashboard reads it
        # instead of remembering job ids and second-guessing their state. Older
        # controllers without the list endpoint simply show no recent jobs.
        try:
            listed = api_json(server, "/v1/distributed/jobs?limit=50", timeout=1.5)
        except Exception:
            listed = None
        if listed is not None:
            snapshot["jobs"] = [job for job in (listed.get("jobs") or []) if isinstance(job, dict)]
            totals = aggregate_progress(snapshot["jobs"])
            totals["imagesPerSecond"] = _SPEED_TRACKER.observe(totals["completed"])
            speed = totals["imagesPerSecond"]
            totals["etaSeconds"] = (
                totals["remaining"] / speed
                if speed and speed > 0 and totals["remaining"] > 0
                else None
            )
            snapshot["totals"] = totals
    except Exception as error:
        snapshot["error"] = str(error)
    return snapshot


def carry_last_snapshot(previous: dict | None, current: dict) -> dict:
    """Keep the last good board visible when the controller cannot be reached."""
    if not current.get("error") or not previous or not previous.get("jobs"):
        return current
    current["jobs"] = previous.get("jobs") or []
    current["totals"] = previous.get("totals")
    current["workers"] = previous.get("workers") or current.get("workers")
    if previous.get("version") not in (None, "-"):
        current["version"] = previous["version"]
    current["stale"] = True
    current["error"] = f"控制器连接失败，显示上次状态：{current['error']}"
    return current


def recent_run_rows(config: dict, snapshot: dict, limit: int) -> list:
    """One merged view: active controller jobs first, then the newest runs."""
    rows = []
    for job in snapshot.get("jobs") or []:
        state = str(job.get("state") or "-")
        rows.append({
            "when": safe_int(job.get("createdAtMillis")),
            "state": job_state_label(state),
            "rank": 0 if state.lower() in ACTIVE_JOB_STATES else 1,
            "text": job_row_text(job),
        })
    for entry in config.get("history") or []:
        if not isinstance(entry, dict):
            continue
        rows.append({
            "when": safe_int(entry.get("startedAtMillis")),
            "state": job_state_label(entry.get("state")),
            "rank": 1,
            "text": (
                f"{pad(entry.get('kind') or 'local', 8)} {pad(job_state_label(entry.get('state')), 12)} "
                f"{pad(entry.get('id') or '-', 22)} {str(entry.get('summary') or '')}"
            ),
        })
    rows.sort(key=lambda row: (row["rank"], -row["when"]))
    return rows[:limit]


def build_join_command(config: dict) -> str:
    terminal = config["terminalUi"]
    server = normalized_server(terminal["publicServerUrl"])
    query = urllib.parse.urlencode({"server": server, "code": config["pairingCode"]})
    return f"panoon://join?{query}"


def osc52_copy(text: str) -> None:
    encoded = base64.b64encode(text.encode("utf-8")).decode("ascii")
    sys.stdout.write(f"\033]52;c;{encoded}\a")
    sys.stdout.flush()


def display_width(text: str) -> int:
    return sum(2 if unicodedata.east_asian_width(char) in ("W", "F") else 1 for char in text)


def fit(text: object, width: int) -> str:
    value = str(text).replace("\t", "  ")
    if width <= 0:
        return ""
    output = []
    used = 0
    for char in value:
        char_width = 2 if unicodedata.east_asian_width(char) in ("W", "F") else 1
        if used + char_width > width:
            break
        output.append(char)
        used += char_width
    return "".join(output)


def safe_addstr(win, y: int, x: int, text: object, attr: int = 0) -> None:
    try:
        max_y, max_x = win.getmaxyx()
        if 0 <= y < max_y and 0 <= x < max_x:
            win.addstr(y, x, fit(text, max_x - x - 1), attr)
    except Exception:
        pass


def init_colors() -> None:
    """Initialize the same terminal-safe palette used by TensorMesh."""
    import curses

    global _COLORS_READY
    _COLORS_READY = False
    if not curses.has_colors():
        return
    try:
        curses.start_color()
        curses.use_default_colors()
        curses.init_pair(CP_SELECTED, curses.COLOR_BLACK, curses.COLOR_WHITE)
        curses.init_pair(CP_GREEN, curses.COLOR_GREEN, -1)
        curses.init_pair(CP_YELLOW, curses.COLOR_YELLOW, -1)
        curses.init_pair(CP_RED, curses.COLOR_RED, -1)
        curses.init_pair(CP_GREEN_SEL, curses.COLOR_GREEN, curses.COLOR_WHITE)
        curses.init_pair(CP_YELLOW_SEL, curses.COLOR_YELLOW, curses.COLOR_WHITE)
        curses.init_pair(CP_RED_SEL, curses.COLOR_RED, curses.COLOR_WHITE)
        curses.init_pair(CP_TITLE, curses.COLOR_WHITE, curses.COLOR_BLACK)
        curses.init_pair(CP_PROMPT, curses.COLOR_BLACK, curses.COLOR_WHITE)
        curses.init_pair(CP_MUTED, -1, -1)
        curses.init_pair(CP_CARD, -1, -1)
        curses.init_pair(CP_CARD_SELECTED, curses.COLOR_BLACK, curses.COLOR_WHITE)
        curses.init_pair(CP_TRAFFIC_RED, curses.COLOR_RED, curses.COLOR_BLACK)
        curses.init_pair(CP_TRAFFIC_YELLOW, curses.COLOR_YELLOW, curses.COLOR_BLACK)
        curses.init_pair(CP_TRAFFIC_GREEN, curses.COLOR_GREEN, curses.COLOR_BLACK)
        _COLORS_READY = True
    except curses.error:
        _COLORS_READY = False


def color(pair: int, attrs: int = 0) -> int:
    import curses

    return (curses.color_pair(pair) if _COLORS_READY else 0) | attrs


def state_color(state: object, selected: bool = False) -> int:
    import curses

    lowered = str(state).lower()
    if any(token in lowered for token in ("online", "running", "completed", "passed", "成功", "通过", "运行中", "已完成")):
        return color(CP_GREEN_SEL if selected else CP_GREEN, curses.A_BOLD)
    if any(token in lowered for token in ("waiting", "pending", "stopped", "未设置", "暂无", "取消", "排队中", "完成(有失败)", "完成（有失败）")):
        return color(CP_YELLOW_SEL if selected else CP_YELLOW)
    if any(token in lowered for token in ("offline", "failed", "error", "不可用", "失败")):
        return color(CP_RED_SEL if selected else CP_RED, curses.A_BOLD)
    return color(CP_SELECTED if selected else CP_NORMAL)


def draw_bar(win, y: int, text: object, attr: int) -> None:
    _max_y, max_x = win.getmaxyx()
    value = fit(text, max_x)
    padding = max(0, max_x - display_width(value))
    safe_addstr(win, y, 0, value + " " * padding, attr)


def draw_title_bar(win, text: str) -> None:
    import curses

    _max_y, max_x = win.getmaxyx()
    title_attr = color(CP_TITLE, curses.A_BOLD)
    draw_bar(win, 0, "", title_attr)
    if max_x >= 32 and _COLORS_READY:
        safe_addstr(win, 0, 1, "●", color(CP_TRAFFIC_RED, curses.A_BOLD))
        safe_addstr(win, 0, 3, "●", color(CP_TRAFFIC_YELLOW, curses.A_BOLD))
        safe_addstr(win, 0, 5, "●", color(CP_TRAFFIC_GREEN, curses.A_BOLD))
        safe_addstr(win, 0, 8, text.strip(), title_attr)
    else:
        safe_addstr(win, 0, 1, text.strip(), title_attr)


def draw_box(win, y: int, x: int, height: int, width: int, title: str = "", active: bool = False) -> None:
    import curses

    if height < 2 or width < 4:
        return
    attr = color(CP_CARD, curses.A_BOLD if active else curses.A_DIM)
    try:
        safe_addstr(win, y, x, "╭" + "─" * (width - 2) + "╮", attr)
        for row in range(1, height - 1):
            safe_addstr(win, y + row, x, "│" + " " * (width - 2) + "│", attr)
        safe_addstr(win, y + height - 1, x, "╰" + "─" * (width - 2) + "╯", attr)
        if title:
            safe_addstr(win, y, x + 2, f" {title} ", attr | curses.A_BOLD)
    except Exception:
        pass


def prompt(stdscr, label: str, default: str = "", secret: bool = False) -> str | None:
    import curses

    value = list(default)
    curses.curs_set(1)
    stdscr.timeout(-1)
    while True:
        max_y, max_x = stdscr.getmaxyx()
        y = max(2, max_y - 4)
        stdscr.move(y, 0)
        stdscr.clrtobot()
        prompt_attr = color(CP_PROMPT)
        draw_bar(stdscr, y, f" {label}", prompt_attr | curses.A_BOLD)
        shown = "*" * len(value) if secret else "".join(value)
        draw_bar(stdscr, y + 1, "> " + shown, prompt_attr)
        draw_bar(stdscr, y + 2, " Enter 确认，Esc 取消", color(CP_MUTED, curses.A_DIM))
        try:
            stdscr.move(y + 1, min(max_x - 2, 3 + display_width(shown)))
        except Exception:
            pass
        stdscr.refresh()
        key = stdscr.get_wch()
        if key in ("\n", "\r") or key == curses.KEY_ENTER:
            curses.curs_set(0)
            stdscr.timeout(300)
            return "".join(value).strip()
        if key == "\x1b":
            curses.curs_set(0)
            stdscr.timeout(300)
            return None
        if key in ("\b", "\x7f") or key == curses.KEY_BACKSPACE:
            if value:
                value.pop()
        elif isinstance(key, str) and key.isprintable():
            value.append(key)


def prompt_checked(stdscr, label: str, default: str, validate, secret: bool = False) -> str | None:
    while True:
        value = prompt(stdscr, label, default, secret=secret)
        if value is None:
            return None
        error = validate(value)
        if not error:
            return value
        message(stdscr, error)
        default = value


def message(stdscr, text: str) -> None:
    import curses

    stdscr.erase()
    max_y, max_x = stdscr.getmaxyx()
    lines = []
    for paragraph in str(text).splitlines() or [""]:
        lines.extend(textwrap.wrap(paragraph, width=max(20, max_x - 6), replace_whitespace=False) or [""])
    draw_title_bar(stdscr, "PanoOn · 消息")
    for index, line in enumerate(lines[: max_y - 5]):
        safe_addstr(stdscr, 3 + index, 2, line)
    draw_bar(stdscr, max_y - 1, " 按任意键返回", color(CP_TITLE))
    stdscr.refresh()
    stdscr.timeout(-1)
    stdscr.getch()
    stdscr.timeout(300)


def confirm(stdscr, text: str) -> bool:
    value = prompt(stdscr, f"{text} [y/N]", "")
    return value is not None and value.lower() in ("y", "yes")


def validate_port(value: str) -> str | None:
    port = safe_int(value, -1)
    return None if 1 <= port <= 65535 else "代理端口必须是 1-65535 的整数。"


def validate_workers(value: str) -> str | None:
    workers = safe_int(value, -1)
    return None if 1 <= workers <= 128 else "Worker 并发必须是 1-128 的整数。"


def validate_profile(value: str) -> str | None:
    return None if value in PROFILES else "配置只能是 quick、balanced 或 quality。"


def validate_input_file(value: str) -> str | None:
    try:
        path = expand_path(value)
    except Exception as error:
        return f"输入路径无效：{error}"
    return None if path.is_file() else f"Pano ID 文件不存在：{path}"


def validate_output(value: str) -> str | None:
    if not value.strip():
        return "输出目录不能为空。"
    try:
        expand_path(value)
        return None
    except Exception as error:
        return f"输出路径无效：{error}"


def validate_server(value: str) -> str | None:
    try:
        normalized_server(value)
        return None
    except ValueError as error:
        return str(error)


def choose_profile(stdscr, current: str) -> str | None:
    import curses

    names = list(PROFILES)
    selected = names.index(current) if current in PROFILES else names.index("balanced")
    stdscr.timeout(-1)
    while True:
        stdscr.erase()
        max_y, _max_x = stdscr.getmaxyx()
        draw_title_bar(stdscr, "PanoOn · 选择下载配置")
        for index, name in enumerate(names):
            profile = PROFILES[name]
            attr = color(CP_SELECTED, curses.A_BOLD) if index == selected else color(CP_CARD)
            safe_addstr(stdscr, 3 + index, 4, f"{index + 1}. {name:<9} {profile['label']}", attr)
        draw_bar(stdscr, min(max_y - 1, 7), " ↑/↓ 或 1-3 选择，Enter 确认，Esc 取消", color(CP_TITLE))
        stdscr.refresh()
        key = stdscr.getch()
        if key in (curses.KEY_UP, ord("k")):
            selected = (selected - 1) % len(names)
        elif key in (curses.KEY_DOWN, ord("j")):
            selected = (selected + 1) % len(names)
        elif ord("1") <= key <= ord(str(len(names))):
            selected = key - ord("1")
        elif key in (10, 13, curses.KEY_ENTER):
            stdscr.timeout(300)
            stdscr.erase()
            stdscr.refresh()
            return names[selected]
        elif key == 27:
            stdscr.timeout(300)
            stdscr.erase()
            stdscr.refresh()
            return None


def ensure_pairing_code(stdscr, config: dict) -> bool:
    if str(config.get("pairingCode", "")).strip():
        return True
    value = prompt_checked(stdscr, "控制器配对码（输入内容会隐藏）", "", lambda item: None if item else "配对码不能为空。", secret=True)
    if value is None:
        return False
    config["pairingCode"] = value
    save_preferences(config)
    return True


def ensure_valid_pairing_code(stdscr, config: dict, server: str) -> bool:
    while True:
        if not ensure_pairing_code(stdscr, config):
            return False
        state, detail = test_pairing_code(server, str(config.get("pairingCode", "")))
        if state == "valid":
            return True
        if state != "invalid":
            message(stdscr, detail)
            return False
        config["pairingCode"] = ""
        save_preferences(config)
        message(stdscr, detail + "\n旧值已从当前用户配置中清除；下一步将要求重新输入。")


def update_pairing_code(stdscr, config: dict) -> str:
    value = prompt_checked(
        stdscr,
        "新的控制器配对码（输入内容会隐藏）",
        "",
        lambda item: None if item else "配对码不能为空。",
        secret=True,
    )
    if value is None:
        return "已取消。"
    state, detail = test_pairing_code(config.get("serverUrl") or DEFAULT_SERVER, value)
    if state != "valid":
        return detail + " 原配对码保持不变。"
    config["pairingCode"] = value
    save_preferences(config)
    return "配对码已校验并保存。"


def new_download_flow(stdscr, config: dict) -> str:
    terminal = config["terminalUi"]
    port_text = prompt_checked(stdscr, "当前用户自己的 HTTP/mixed 代理端口", str(terminal.get("proxyPort") or ""), validate_port)
    if port_text is None:
        return "已取消。"
    input_text = prompt_checked(stdscr, "Pano ID 文件路径", terminal.get("panoidFile", ""), validate_input_file)
    if input_text is None:
        return "已取消。"
    output_text = prompt_checked(stdscr, "输出目录", terminal.get("outputDir", ""), validate_output)
    if output_text is None:
        return "已取消。"
    profile = choose_profile(stdscr, terminal.get("profile", "balanced"))
    if profile is None:
        return "已取消。"
    workers_text = prompt_checked(stdscr, "本机并发数", str(terminal.get("workerCount", 8)), validate_workers)
    if workers_text is None:
        return "已取消。"
    mode = prompt(stdscr, "下载方式：本机直连[1] / 提交控制器[2]", "1")
    if mode is None:
        return "已取消。"
    local_worker = "y"
    if mode.strip() == "2":
        local_worker = prompt(stdscr, "由本服务器启动后台 Worker？[Y/n]", "y") or "y"

    proxy_port = int(port_text)
    workers = int(workers_text)
    panoid_file = expand_path(input_text)
    output_dir = expand_path(output_text)
    terminal.update({
        "proxyPort": proxy_port,
        "panoidFile": str(panoid_file),
        "outputDir": str(output_dir),
        "profile": profile,
        "workerCount": workers,
    })
    save_preferences(config)

    ok, proxy_detail = test_proxy(proxy_port)
    if not ok:
        return proxy_detail
    if mode.strip() != "2":
        # Default: this machine downloads directly, in its own tmux process.
        ok, download_detail = start_local_download(config, proxy_port, workers, profile)
        return download_detail

    try:
        api_json(config["serverUrl"], "/health", timeout=2.0)
    except Exception as error:
        return f"控制器不可用，未创建任务：{error}"
    if local_worker.lower() not in ("n", "no"):
        if not ensure_valid_pairing_code(stdscr, config, config["serverUrl"]):
            return "未提供配对码，已取消。"
        name = terminal.get("workerName") or f"PanoOn Worker {getpass.getuser()}"
        ok, worker_detail = start_worker(config, config["serverUrl"], proxy_port, workers, name)
        if not ok:
            return worker_detail
    else:
        worker_detail = "未启动本机 Worker；任务将等待其他在线 Worker。"
    ok, job_detail = create_distributed_job(config, panoid_file, output_dir, profile)
    return f"{worker_detail}\n{job_detail}" if ok else job_detail


def join_worker_flow(stdscr, config: dict) -> str:
    terminal = config["terminalUi"]
    default_server = terminal.get("publicServerUrl") or config.get("serverUrl") or DEFAULT_SERVER
    server = prompt_checked(stdscr, "要加入的控制器 URL", default_server, validate_server)
    if server is None:
        return "已取消。"
    port_text = prompt_checked(stdscr, "当前用户自己的 HTTP/mixed 代理端口", str(terminal.get("proxyPort") or ""), validate_port)
    if port_text is None:
        return "已取消。"
    workers_text = prompt_checked(stdscr, "Worker 并发数", str(terminal.get("workerCount", 8)), validate_workers)
    if workers_text is None:
        return "已取消。"
    name = prompt_checked(stdscr, "Worker 名称", terminal.get("workerName") or f"PanoOn Worker {getpass.getuser()}", lambda item: None if item else "Worker 名称不能为空。")
    if name is None:
        return "已取消。"
    if not ensure_valid_pairing_code(stdscr, config, server):
        return "未提供配对码，已取消。"
    proxy_port = int(port_text)
    workers = int(workers_text)
    terminal.update({"publicServerUrl": normalized_server(server), "proxyPort": proxy_port, "workerCount": workers, "workerName": name})
    save_preferences(config)
    ok, detail = test_proxy(proxy_port)
    if not ok:
        return detail
    ok, worker_detail = start_worker(config, server, proxy_port, workers, name)
    return worker_detail


def share_screen(stdscr, config: dict) -> None:
    import curses

    terminal = config["terminalUi"]
    server = prompt_checked(stdscr, "局域网用户可访问的控制器 URL", terminal.get("publicServerUrl", ""), validate_server)
    if server is None:
        return
    if not ensure_valid_pairing_code(stdscr, config, server):
        return
    terminal["publicServerUrl"] = normalized_server(server)
    save_preferences(config)
    command = build_join_command(config)
    while True:
        stdscr.erase()
        max_y, max_x = stdscr.getmaxyx()
        draw_title_bar(stdscr, "PanoOn · Worker 连接命令")
        safe_addstr(stdscr, 2, 2, "把应用内指令粘贴到 PanoOn GUI；工作节点用户还须填写自己的代理端口，GUI 会在注册前自动预检。", color(CP_MUTED, curses.A_DIM))
        lines = textwrap.wrap(command, width=max(20, max_x - 6), break_long_words=False, break_on_hyphens=False)
        for index, line in enumerate(lines[: max_y - 8]):
            safe_addstr(stdscr, 4 + index, 2, line, color(CP_CARD))
        draw_bar(stdscr, max_y - 1, " C 复制命令（OSC52）  Q/Esc 返回", color(CP_TITLE, curses.A_BOLD))
        stdscr.refresh()
        key = stdscr.getch()
        if key in (ord("q"), ord("Q"), 27):
            return
        if key in (ord("c"), ord("C")):
            osc52_copy(command)
            safe_addstr(stdscr, max_y - 3, 2, "已请求终端复制；若终端禁用 OSC52，可直接鼠标选择上方命令。", state_color("成功"))
            stdscr.refresh()
            time.sleep(1.2)


def logs_screen(stdscr) -> None:
    import curses

    offset = 0
    while True:
        lines = capture_worker_log(300).splitlines()
        stdscr.erase()
        max_y, max_x = stdscr.getmaxyx()
        draw_title_bar(stdscr, "PanoOn · Worker 日志")
        visible = max(1, max_y - 3)
        start = max(0, len(lines) - visible - offset)
        for index, line in enumerate(lines[start : start + visible]):
            safe_addstr(stdscr, 1 + index, 1, line)
        draw_bar(stdscr, max_y - 1, " ↑/↓ 滚动  R 刷新  Q/Esc 返回", color(CP_TITLE, curses.A_BOLD))
        stdscr.refresh()
        key = stdscr.getch()
        if key in (ord("q"), ord("Q"), 27):
            return
        if key in (curses.KEY_UP, ord("k")):
            offset = min(len(lines), offset + 1)
        elif key in (curses.KEY_DOWN, ord("j")):
            offset = max(0, offset - 1)


def download_hint(terminal: dict) -> str:
    """Last download log line while it runs, otherwise the configured output."""
    lines = [line for line in capture_download_log(20).splitlines() if line.strip()]
    if lines and download_session_state() != "stopped":
        return lines[-1][-90:]
    output = str(terminal.get("outputDir") or "")
    return f"output={output}" if output else "未启动"


def draw_dashboard(stdscr, config: dict, snapshot: dict, notice: str) -> None:
    import curses

    stdscr.erase()
    max_y, max_x = stdscr.getmaxyx()
    if max_y < 20 or max_x < 72:
        safe_addstr(stdscr, 1, 2, "终端至少需要 72x20；请放大窗口。", color(CP_RED, curses.A_BOLD))
        stdscr.refresh()
        return
    controller = "offline(显示上次状态)" if snapshot.get("stale") else str(snapshot.get("controller") or "offline")
    draw_title_bar(stdscr, f"PanoOn Terminal  controller={controller}  version={snapshot.get('version') or '-'}")

    # Cards stop one blank row above the notice line and the shortcut bar; each
    # lower card is dropped before the download progress above it.
    limit = max_y - 5
    jobs = snapshot.get("jobs") or []
    totals = snapshot.get("totals") or {}
    stamp = time.strftime("%H:%M:%S", time.localtime(float(snapshot.get("checkedAt") or time.time())))

    draw_box(stdscr, 2, 1, 9, max_x - 2, "下载进度", active=True)
    safe_addstr(stdscr, 3, 3, f"Server: {snapshot['server']}", color(CP_MUTED))
    if jobs:
        completed = safe_int(totals.get("completed"))
        total = safe_int(totals.get("total"))
        failed = safe_int(totals.get("failed"))
        remaining = safe_int(totals.get("remaining"))
        percent = float(totals.get("percent") or 0.0)
        finished_attr = color(CP_GREEN, curses.A_BOLD) if percent >= 100 else color(CP_CARD, curses.A_BOLD)
        progress_text = f"总进度: 已完成 {completed:,} / {total:,} · {percent:.1f}%"
        if failed:
            progress_text += f" · 失败 {failed:,}"
        safe_addstr(stdscr, 4, 3, progress_text, finished_attr)
        safe_addstr(stdscr, 5, 3, progress_bar_text(percent, max_x - 8), color(CP_GREEN) if percent >= 100 else color(CP_CARD))
        speed = totals.get("imagesPerSecond")
        if speed is None:
            safe_addstr(stdscr, 6, 3, "速度: 采样中…", color(CP_MUTED))
        else:
            safe_addstr(
                stdscr, 6, 3,
                f"速度: {speed:.1f} 张/秒 · 约 {speed * AVERAGE_IMAGE_MEGABYTES:.1f} MB/s（按 {AVERAGE_IMAGE_MEGABYTES} MB/张估算）",
                color(CP_CARD, curses.A_BOLD),
            )
        eta = totals.get("etaSeconds")
        if remaining <= 0:
            eta_text = "预计剩余: 队列为空（已完成）"
        elif eta is None or not speed:
            eta_text = f"预计剩余: 等待速度采样… · 剩余 {remaining:,} 张"
        else:
            eta_text = f"预计剩余: {format_eta(float(eta))} · 剩余 {remaining:,} 张 @ {speed:.1f} 张/秒"
        safe_addstr(stdscr, 7, 3, eta_text, color(CP_CARD))
        running = sum(1 for job in jobs if str(job.get("state") or "") == "running")
        queued = sum(1 for job in jobs if str(job.get("state") or "") == "queued")
        safe_addstr(stdscr, 8, 3, f"任务: 总计 {len(jobs)} · 运行中 {running} · 排队中 {queued} · 更新于 {stamp}", color(CP_MUTED))
    else:
        safe_addstr(stdscr, 4, 3, "总进度: 空闲 · 暂无分布式任务", color(CP_MUTED))
        safe_addstr(stdscr, 5, 3, progress_bar_text(0.0, max_x - 8), color(CP_MUTED))
        safe_addstr(stdscr, 6, 3, "速度: 空闲", color(CP_MUTED))
        safe_addstr(stdscr, 7, 3, "预计剩余: 空闲", color(CP_MUTED))
        safe_addstr(stdscr, 8, 3, f"任务: 总计 0 · 更新于 {stamp}", color(CP_MUTED))

    terminal = config["terminalUi"]
    if limit >= 17:
        draw_box(stdscr, 12, 1, 6, max_x - 2, "本机与 Worker")
        workers = snapshot.get("workers") or {}
        summary = workers.get("summary") or {}
        session_state = worker_session_state()
        session_name = worker_session_name()
        session_hint = (
            f"tmux -L {TMUX_SOCKET} attach -t {session_name}"
            if session_state == "running"
            else f"session={session_name}"
        )
        safe_addstr(
            stdscr, 13, 3,
            f"本机 Worker: {session_state}   {session_hint}",
            state_color(session_state),
        )
        download_state = download_session_state()
        safe_addstr(
            stdscr, 14, 3,
            f"本机下载: {download_state}   {download_hint(terminal)}",
            state_color(download_state),
        )
        safe_addstr(
            stdscr, 15, 3,
            f"Controller workers: online={safe_int(summary.get('online'))} running={safe_int(summary.get('running'))} total={safe_int(summary.get('total'))}",
            state_color("online" if safe_int(summary.get("online")) else "waiting"),
        )
        proxy_value = terminal.get("proxyPort") or "(未设置)"
        safe_addstr(stdscr, 16, 3, f"Proxy: {proxy_value}   workers={terminal.get('workerCount', 8)}", state_color(proxy_value))

    if limit >= 27:
        draw_box(stdscr, 19, 1, 5, max_x - 2, "记忆的下载配置")
        safe_addstr(stdscr, 20, 3, f"Pano IDs: {terminal.get('panoidFile') or '(未设置)'}", color(CP_CARD))
        safe_addstr(stdscr, 21, 3, f"Output:   {terminal.get('outputDir') or '(未设置)'}", color(CP_CARD))
        profile = terminal.get("profile", "balanced")
        safe_addstr(stdscr, 22, 3, f"Profile:  {profile} - {PROFILES.get(profile, PROFILES['balanced'])['label']}", color(CP_CARD, curses.A_BOLD))
        jobs_y = 25
    elif limit >= 21:
        jobs_y = 19
    else:
        jobs_y = 0
    if jobs_y:
        jobs_h = limit - jobs_y + 1
        draw_box(stdscr, jobs_y, 1, jobs_h, max_x - 2, "最近任务")
        rows = recent_run_rows(config, snapshot, max(1, jobs_h - 2))
        if not rows:
            safe_addstr(stdscr, jobs_y + 1, 3, "暂无任务记录。", color(CP_MUTED))
        for index, row in enumerate(rows):
            safe_addstr(stdscr, jobs_y + 1 + index, 3, row["text"], state_color(row["state"]))
    if snapshot.get("error"):
        safe_addstr(stdscr, max_y - 3, 2, snapshot["error"], color(CP_RED, curses.A_BOLD))
    elif notice:
        safe_addstr(stdscr, max_y - 3, 2, notice, state_color(notice))
    if download_session_state() == "running":
        worker_action = "停止下载"
    elif worker_session_state() == "running":
        worker_action = "停止Worker"
    elif config["terminalUi"].get("workerSpec"):
        worker_action = "续跑Worker"
    else:
        worker_action = "启动Worker"
    draw_bar(
        stdscr, max_y - 1,
        f" N 新建下载  W 作为工作节点  C 连接命令  P 更新配对码  L 日志  S {worker_action}  R 刷新  Q 退出 ",
        color(CP_TITLE, curses.A_BOLD),
    )
    stdscr.refresh()


def tui(stdscr) -> None:
    import curses

    locale.setlocale(locale.LC_ALL, "")
    init_colors()
    curses.curs_set(0)
    stdscr.keypad(True)
    stdscr.timeout(300)
    config = load_config()
    snapshot = load_snapshot(config)
    last_refresh = time.monotonic()
    notice = ""
    while True:
        if time.monotonic() - last_refresh >= REFRESH_SECONDS:
            try:
                config = load_config()
                snapshot = carry_last_snapshot(snapshot, load_snapshot(config))
            except Exception as error:
                notice = str(error)
            last_refresh = time.monotonic()
        draw_dashboard(stdscr, config, snapshot, notice)
        key = stdscr.getch()
        if key == -1:
            continue
        if key in (ord("q"), ord("Q"), 27):
            return
        if key in (ord("r"), ord("R")):
            snapshot = carry_last_snapshot(snapshot, load_snapshot(config))
            last_refresh = time.monotonic()
            notice = "已刷新。"
        elif key in (ord("n"), ord("N")):
            notice = new_download_flow(stdscr, config)
            config = load_config()
            snapshot = carry_last_snapshot(snapshot, load_snapshot(config))
            last_refresh = time.monotonic()
        elif key in (ord("w"), ord("W")):
            notice = join_worker_flow(stdscr, config)
            config = load_config()
            snapshot = carry_last_snapshot(snapshot, load_snapshot(config))
            last_refresh = time.monotonic()
        elif key in (ord("c"), ord("C")):
            share_screen(stdscr, config)
            config = load_config()
            last_refresh = 0
        elif key in (ord("l"), ord("L")):
            logs_screen(stdscr)
            last_refresh = 0
        elif key in (ord("s"), ord("S")):
            if download_session_state() == "running":
                if confirm(stdscr, "停止正在运行的本机下载？已下载的文件会保留"):
                    _ok, notice = stop_local_download()
                    snapshot = carry_last_snapshot(snapshot, load_snapshot(config))
            elif worker_session_state() == "running":
                if confirm(stdscr, "停止当前用户的后台 Worker？正在执行的任务会被中断并由控制器重新排队"):
                    _ok, notice = stop_worker(config)
                    snapshot = carry_last_snapshot(snapshot, load_snapshot(config))
            else:
                notice = resume_worker_flow(stdscr, config)
                config = load_config()
                snapshot = carry_last_snapshot(snapshot, load_snapshot(config))
            last_refresh = time.monotonic()
        elif key in (ord("p"), ord("P")):
            notice = update_pairing_code(stdscr, config)
            config = load_config()
            last_refresh = time.monotonic()


def run_self_test() -> int:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading

    with tempfile.TemporaryDirectory(prefix="panoon-tui-self-test-") as root:
        isolated_root = Path(root)
        isolated_env = {
            "PANOON_CLI_CONFIG": str(isolated_root / "config" / "config.json"),
            "XDG_CONFIG_HOME": str(isolated_root / "xdg-config"),
            "XDG_CACHE_HOME": str(isolated_root / "xdg-cache"),
            "XDG_STATE_HOME": str(isolated_root / "xdg-state"),
        }
        original = {key: os.environ.get(key) for key in isolated_env}
        os.environ.update(isolated_env)
        try:
            config = load_config()
            assert config["terminalUi"]["profile"] == "balanced"
            config["terminalUi"]["proxyPort"] = 7890
            config["terminalUi"]["publicServerUrl"] = "http://172.16.0.1:8000/panoon"
            config["pairingCode"] = "PAIR TEST"
            save_config(config)
            loaded = load_config()
            assert loaded["terminalUi"]["proxyPort"] == 7890
            command = build_join_command(loaded)
            parsed_command = urllib.parse.urlparse(command)
            parsed_query = urllib.parse.parse_qs(parsed_command.query)
            assert parsed_command.scheme == "panoon" and parsed_command.netloc == "join"
            assert parsed_query["server"] == ["http://172.16.0.1:8000/panoon"]
            assert parsed_query["code"] == ["PAIR TEST"]
            assert progress_bar_text(25.0, 30).endswith("25.0%")
            assert job_location({"options": {"outputDir": "/data/panoon/images/beijing"}}) == "images/beijing"
            assert job_location({"options": {"outputDir": r"D:\PanoOn\output\shanghai"}}) == "output/shanghai"
            assert job_location({}) == "?"
            assert job_state_label("completed_with_errors") == "完成(有失败)"
            assert format_eta(120.0) == "2 分钟"
            assert format_eta(7200.0) == "2.0 小时"
            assert format_eta(90000.0) == "1 天 1 小时"
            assert format_eta(None) == "-"
            assert "跳过3" in job_row_text({
                "jobId": "dist_test_1",
                "state": "running",
                "options": {"outputDir": "/data/panoon/images/sh"},
                "progress": {"completed": 4, "total": 10, "skippedExisting": 3, "failed": 1},
            })
            totals = aggregate_progress([
                {"state": "running", "progress": {"total": 10, "completed": 4, "failed": 1}},
                {"state": "cancelled", "progress": {"total": 5, "completed": 5, "failed": 0}},
            ])
            assert (totals["total"], totals["completed"], totals["failed"]) == (10, 4, 1)
            assert totals["remaining"] == 5 and abs(totals["percent"] - 50.0) < 1e-9
            tracker = SpeedTracker(window=5, minimum_interval=0.0)
            assert tracker.observe(0, 100.0) is None
            assert tracker.observe(10, 102.0) == 5.0
            assert tracker.observe(20, 104.0) == 5.0
            assert tracker.observe(24, 106.0) == 4.0
            stale = carry_last_snapshot(
                {"jobs": [{"jobId": "dist_test_1"}], "totals": totals, "workers": {"summary": {}}, "version": "0.2.19"},
                {"error": "connection refused", "jobs": [], "totals": None, "workers": None, "version": "-", "stale": False},
            )
            assert stale["stale"] is True and stale["jobs"] == [{"jobId": "dist_test_1"}]
            assert "显示上次状态" in stale["error"] and stale["version"] == "0.2.19"
            config["terminalUi"]["workerSpec"] = worker_spec("http://172.16.0.1:8000/panoon", 7717, 6, "remembered worker")
            assert remembered_worker_settings(config) == ("http://172.16.0.1:8000/panoon", 7717, 6, "remembered worker")
            assert parse_created_job("created distributed job dist_abc_1 with 5 panoids") == "dist_abc_1"
            assert endpoint("http://host:8000/panoon/", "/health") == "http://host:8000/panoon/health"
            assert worker_spec("http://host", 7890, 8, "worker") == worker_spec("http://host/", 7890, 8, "worker")
            assert validate_profile("balanced") is None
            assert validate_profile("unknown") is not None
            probe = proxy_probe_tile_request()
            assert f"panoid={PROXY_PROBE_PANOID}" in probe.full_url
            assert "cb_client=maps_sv.tactile" in probe.full_url
            assert probe.get_header("User-agent") == PROXY_PROBE_USER_AGENT
            assert isolated_root in worker_log_path().parents

            class PairingHandler(BaseHTTPRequestHandler):
                def do_POST(self):
                    length = int(self.headers.get("content-length", "0"))
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                    valid = self.path == "/v1/distributed/connect" and body.get("pairingCode") == "PAIR TEST"
                    payload = {"ok": True} if valid else {"error": "invalid_pairing_code"}
                    encoded = json.dumps(payload).encode("utf-8")
                    self.send_response(200 if valid else 403)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(encoded)))
                    self.end_headers()
                    self.wfile.write(encoded)

                def log_message(self, _format, *_args):
                    pass

            pairing_server = ThreadingHTTPServer(("127.0.0.1", 0), PairingHandler)
            pairing_thread = threading.Thread(target=pairing_server.serve_forever, daemon=True)
            pairing_thread.start()
            pairing_url = f"http://127.0.0.1:{pairing_server.server_port}"
            try:
                valid_result = test_pairing_code(pairing_url, "PAIR TEST")
                invalid_result = test_pairing_code(pairing_url, "WRONG")
                assert valid_result[0] == "valid", valid_result
                assert invalid_result[0] == "invalid", invalid_result
            finally:
                pairing_server.shutdown()
                pairing_server.server_close()
                pairing_thread.join(timeout=2)
        finally:
            for key, value in original.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
    print("panoon curses self-test ok")
    return 0


def main() -> int:
    if "--self-test" in sys.argv:
        return run_self_test()
    if any(arg in ("-h", "--help") for arg in sys.argv):
        print("PanoOn full-screen Linux terminal UI")
        print("Usage: panoon [--self-test]")
        return 0
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        print("error: panoon requires an interactive terminal; use panoon-tui for scripts", file=sys.stderr)
        return 2
    try:
        import curses
    except ImportError as error:
        print(f"error: Python curses is unavailable: {error}", file=sys.stderr)
        return 2
    try:
        curses.wrapper(tui)
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    logger = initialize("terminal")
    with operation("terminal"):
        result = main()
    logger.close()
    raise SystemExit(result)
