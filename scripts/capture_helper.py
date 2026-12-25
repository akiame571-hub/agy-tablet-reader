"""One request per process. stdin and stdout carry UTF-8 JSON only."""

import base64
import ctypes
from ctypes import wintypes
from datetime import datetime, timezone
import io
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import traceback

import numpy as np
from PIL import Image, ImageEnhance, ImageOps
import win32api
import win32con
import win32gui
import win32process


class CaptureError(Exception):
    def __init__(self, code, message, **details):
        super().__init__(message)
        self.result = {"ok": False, "code": code, "message": message, **details}


def iso_time(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec="milliseconds")


def trim_black_bars(image):
    black = np.max(np.asarray(image), axis=2) <= 10
    rows = np.flatnonzero(np.mean(black, axis=1) <= 0.98)
    cols = np.flatnonzero(np.mean(black, axis=0) <= 0.98)
    if not rows.size or not cols.size:
        return image
    left, right = int(cols[0]), int(cols[-1]) + 1
    top, bottom = int(rows[0]), int(rows[-1]) + 1
    if (right - left) * 4 < image.width or (bottom - top) * 4 < image.height:
        return image
    return image.crop((left, top, right, bottom))


def crop_roi(image, crop):
    left, top, right, bottom = (crop[key] for key in ("left", "top", "right", "bottom"))
    if not (0 <= left < right <= 1 and 0 <= top < bottom <= 1):
        raise CaptureError("invalid_crop", "裁剪坐标须在 0 到 1 内，宽高须大于零。")
    return image.crop((math.floor(left * image.width), math.floor(top * image.height),
                       math.ceil(right * image.width), math.ceil(bottom * image.height)))


def process_image(image, trim=True, crop=None, enhance=False):
    if trim:
        image = trim_black_bars(image)
    if crop:
        image = crop_roi(image, crop)
    if enhance:
        image = ImageOps.autocontrast(image, cutoff=0.3)
        image = ImageEnhance.Contrast(image).enhance(1.15)
    return image


def frame_diagnostics(image):
    width, height = image.size
    pixels = np.asarray(image)
    interior = pixels[int(height * .08):height - int(height * .02),
                      int(width * .02):width - int(width * .02)]
    luminance = (interior[:, :, 0] * np.float32(.2126)
                 + interior[:, :, 1] * np.float32(.7152)
                 + interior[:, :, 2] * np.float32(.0722))
    edges = sum(np.count_nonzero(np.abs(np.diff(luminance, axis=axis)) >= 16)
                for axis in (0, 1))
    rows, cols = luminance.shape
    return {
        "near_black_fraction": float(np.mean(np.max(interior, axis=2) <= 10)),
        "mean_luminance": float(luminance.mean(dtype=np.float64)),
        "edge_density": edges / max(1, 2 * rows * cols - rows - cols),
        "std_dev": float(luminance.std(dtype=np.float64)),
    }


def is_black_frame(diagnostics):
    return diagnostics["near_black_fraction"] > .992 and diagnostics["mean_luminance"] < 4.0


def set_dpi_awareness():
    try:
        if ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            return
    except (AttributeError, OSError):
        pass
    ctypes.windll.user32.SetProcessDPIAware()


def is_rustdesk(pid):
    process = win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    try:
        query = ctypes.windll.kernel32.QueryFullProcessImageNameW
        query.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
        query.restype = wintypes.BOOL
        size = wintypes.DWORD(32768)
        path = ctypes.create_unicode_buffer(size.value)
        return bool(query(int(process), 0, path, ctypes.byref(size))
                    and os.path.basename(path.value).casefold() == "rustdesk.exe")
    finally:
        process.Close()


NON_SESSION = re.compile(
    r"^(?:rustdesk(?:\s+v?\d+(?:\.\d+)+)?|main|launcher|home|settings|connection manager|连接管理器|主界面|设置)$"
    r"|^(?:rustdesk\s*[-|–—]\s*)?(?:main(?: window)?|launcher|home|connect(?:ion)?(?: dialog)?)"
    r"(?:\s*[-|–—]\s*rustdesk)?$"
    r"|\b(?:settings|preferences|connection manager|connection request|file transfer|"
    r"connecting|password|authentication|address book|permission request|accept connection)\b"
    r"|主窗口|主界面|启动器|设置|连接管理|连接请求|正在连接|连接中|传输文件|文件传输|输入密码|验证密码|地址簿|接受连接",
    re.IGNORECASE,
)


def window_score(title, width, height, class_name="", owned=False):
    title = title.strip()
    if not title or NON_SESSION.search(title) or class_name == "#32770" or owned:
        return -100
    score = 0
    if re.search(r"\d(?:[ -]?\d){5,}", title):
        score += 5
    if re.search(r"(?:\S\s*[-|–—]\s*rustdesk|rustdesk\s*[-|–—]\s*\S)", title, re.I):
        score += 4
    if width >= 480 and height >= 300:
        score += 2
    if width < 240 or height < 160:
        score -= 4
    if "flutter" in class_name.lower():
        score += 1
    return score


def window_state(hwnd, width, height):
    if win32gui.IsIconic(hwnd):
        return "minimized"
    for x, y in ((.5, .5), (.15, .2), (.85, .8), (.15, .8), (.85, .2)):
        point = win32gui.ClientToScreen(hwnd, (int(width * x), int(height * y)))
        covering = win32gui.WindowFromPoint(point)
        if not covering or win32gui.GetAncestor(covering, win32con.GA_ROOT) != hwnd:
            return "occluded"
    return "visible"


def restored_client_size(hwnd):
    # Minimized windows often report an empty client rect. Subtract non-client
    # margins from the normal placement without making the window visible.
    left, top, right, bottom = win32gui.GetWindowPlacement(hwnd)[4]
    style = win32gui.GetWindowLong(hwnd, win32con.GWL_STYLE) & ~win32con.WS_MINIMIZE
    extended = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
    margins = wintypes.RECT()
    user = ctypes.windll.user32
    if hasattr(user, "AdjustWindowRectExForDpi"):
        dpi = user.GetDpiForWindow(wintypes.HWND(hwnd))
        user.AdjustWindowRectExForDpi(ctypes.byref(margins), style, False, extended, dpi)
    else:
        user.AdjustWindowRectEx(ctypes.byref(margins), style, False, extended)
    return (max(0, right - left - (margins.right - margins.left)),
            max(0, bottom - top - (margins.bottom - margins.top)))


def rustdesk_windows():
    found = []
    processes = {}

    def visit(hwnd, _):
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            title = win32gui.GetWindowText(hwnd).strip()
            if not title:
                return True
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            if pid not in processes:
                processes[pid] = is_rustdesk(pid)
            if not processes[pid]:
                return True
            _, _, width, height = win32gui.GetClientRect(hwnd)
            state = window_state(hwnd, width, height)
            class_name = win32gui.GetClassName(hwnd)
            owned = bool(win32gui.GetWindow(hwnd, win32con.GW_OWNER))
            estimated = state == "minimized" and (width < 240 or height < 160)
            if estimated:
                width, height = restored_client_size(hwnd)
            score = window_score(title, width, height, class_name, owned)
            found.append({"hwnd": hwnd, "title": title, "pid": pid, "state": state,
                          "client_width": width, "client_height": height,
                          "client_size_estimated": estimated,
                          "score": score, "is_session": score >= 3})
        except (win32gui.error, OSError):
            # A protected process or a window that vanished during enumeration.
            pass
        return True

    win32gui.EnumWindows(visit, None)
    return sorted(found, key=lambda item: -item["score"])


def select_window(candidates, hwnd=None, title_filter=None):
    sessions = [item for item in candidates if item["is_session"]]
    if hwnd is not None:
        sessions = [item for item in candidates if item["hwnd"] == hwnd and item["score"] >= 0]
    elif title_filter:
        sessions = [item for item in candidates if item["score"] >= 0
                    and title_filter.casefold() in item["title"].casefold()]
    if len(sessions) > 1:
        raise CaptureError("multiple_rustdesk_windows", "请根据候选列表指定 hwnd 或更精确的标题筛选。",
                           candidates=sessions)
    if not sessions:
        raise CaptureError("no_rustdesk_window", "请打开 RustDesk 平板会话并检查固定窗口和标题筛选。",
                           candidates=candidates)
    return sessions[0]


def client_box(window_rect, client_origin, size):
    x, y = client_origin
    left, top, right, bottom = window_rect
    width, height = size
    box = (max(0, x - left), max(0, y - top),
           min(right - left, x - left + width), min(bottom - top, y - top + height))
    if box[0] >= box[2] or box[1] >= box[3]:
        raise CaptureError("rustdesk_client_unavailable", "无法确定客户区域，请检查窗口位置。")
    return box


def print_client(hwnd):
    rect = win32gui.GetWindowRect(hwnd)
    width, height = rect[2] - rect[0], rect[3] - rect[1]
    if width <= 0 or height <= 0:
        raise CaptureError("rustdesk_client_unavailable", "RustDesk 窗口尺寸无效。")
    origin = win32gui.ClientToScreen(hwnd, (0, 0))
    box = client_box(rect, origin, win32gui.GetClientRect(hwnd)[2:])
    gdi = ctypes.windll.gdi32
    user = ctypes.windll.user32
    handle = wintypes.HANDLE
    gdi.CreateCompatibleDC.argtypes = [handle]
    gdi.CreateCompatibleDC.restype = handle
    gdi.CreateDIBSection.argtypes = [handle, ctypes.c_void_p, wintypes.UINT,
                                    ctypes.POINTER(ctypes.c_void_p), handle, wintypes.DWORD]
    gdi.CreateDIBSection.restype = handle
    gdi.SelectObject.argtypes = [handle, handle]
    gdi.SelectObject.restype = handle
    gdi.DeleteObject.argtypes = [handle]
    gdi.DeleteDC.argtypes = [handle]
    user.PrintWindow.argtypes = [wintypes.HWND, handle, wintypes.UINT]
    user.PrintWindow.restype = wintypes.BOOL

    # A negative biHeight gives a top-down 32-bit BI_RGB DIB, with no row padding.
    header = struct.pack("<IiiHHIIiiII", 40, width, -height, 1, 32, 0, 0, 0, 0, 0, 0)
    bits = ctypes.c_void_p()
    screen = win32gui.GetWindowDC(hwnd)
    memory = bitmap = previous = None
    try:
        memory = gdi.CreateCompatibleDC(screen)
        if not memory:
            raise ctypes.WinError()
        bitmap = gdi.CreateDIBSection(memory, header, 0, ctypes.byref(bits), None, 0)
        if not bitmap or not bits.value:
            raise ctypes.WinError()
        ctypes.memset(bits, 0, width * height * 4)
        previous = gdi.SelectObject(memory, bitmap)
        if not previous:
            raise ctypes.WinError()
        if not user.PrintWindow(hwnd, memory, 2):  # PW_RENDERFULLCONTENT
            raise CaptureError("rustdesk_print_failed", "PrintWindow 失败，请检查 RustDesk 或使用 ADB。")
        gdi.GdiFlush()
        data = ctypes.string_at(bits, width * height * 4)
        return Image.frombytes("RGB", (width, height), data, "raw", "BGRX").crop(box)
    finally:
        if previous:
            gdi.SelectObject(memory, previous)
        if bitmap:
            gdi.DeleteObject(bitmap)
        if memory:
            gdi.DeleteDC(memory)
        win32gui.ReleaseDC(hwnd, screen)


def capture_rustdesk(config, options):
    window = select_window(rustdesk_windows(), options.get("hwnd", config.get("rustdesk_pinned_hwnd")),
                           config.get("rustdesk_title_filter"))
    hwnd = window["hwnd"]
    minimized = bool(win32gui.IsIconic(hwnd))
    if minimized and options.get("auto_restore_minimized", config.get("auto_restore_minimized")) is not True:
        raise CaptureError("rustdesk_minimized",
                           "请手动恢复窗口，或允许 auto_restore_minimized=true 临时恢复，也可配置无线 ADB。",
                           window=window)

    original = foreground = restored_rect = None
    interacted = False
    attempts = 0
    deadline = time.monotonic() + 2.5
    try:
        if minimized:
            original = win32gui.GetWindowPlacement(hwnd)
            foreground = win32gui.GetForegroundWindow()
            win32gui.ShowWindow(hwnd, win32con.SW_SHOWNOACTIVATE)
            if win32gui.IsIconic(hwnd):
                win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
                if foreground and win32gui.GetForegroundWindow() == hwnd and foreground != hwnd:
                    try:
                        win32gui.SetForegroundWindow(foreground)
                    except win32gui.error:
                        pass
            while win32gui.IsIconic(hwnd) and time.monotonic() < deadline:
                time.sleep(.05)
            if win32gui.IsIconic(hwnd):
                raise CaptureError("rustdesk_minimized", "临时恢复超时，请手动恢复窗口或使用 ADB。")
            restored_rect = win32gui.GetWindowRect(hwnd)
            interacted = win32gui.GetForegroundWindow() == hwnd
            win32gui.UpdateWindow(hwnd)
            # Give the compositor a refresh after restore before evaluating the viewport.
            ctypes.windll.dwmapi.DwmFlush()

        while True:
            if win32gui.IsIconic(hwnd):
                raise CaptureError("rustdesk_minimized", "窗口已最小化，请手动恢复或使用 ADB。")
            if minimized:
                interacted |= (win32gui.GetForegroundWindow() == hwnd
                               or win32gui.GetWindowRect(hwnd) != restored_rect)
            image = print_client(hwnd)
            attempts += 1
            diagnostics = frame_diagnostics(image)
            diagnostics.update(window=window, attempts=attempts, temporarily_restored=minimized)
            if not is_black_frame(diagnostics):
                return image, diagnostics
            if attempts >= 3 or (minimized and time.monotonic() + .3 > deadline):
                raise CaptureError("rustdesk_black_frame",
                                   "RustDesk 返回黑帧，请检查 GPU 渲染，或改用无线 ADB 或截图收件箱。",
                                   diagnostics=diagnostics)
            time.sleep(.3)
    finally:
        if minimized and restored_rect and not interacted and win32gui.IsWindow(hwnd):
            try:
                if (win32process.GetWindowThreadProcessId(hwnd)[1] == window["pid"]
                        and win32gui.GetForegroundWindow() != hwnd and not win32gui.IsIconic(hwnd)
                        and win32gui.GetWindowRect(hwnd) == restored_rect
                        and win32gui.GetWindowPlacement(hwnd)[4] == original[4]):
                    # Preserve original restore position and flags without taking focus.
                    win32gui.SetWindowPlacement(hwnd, (original[0], win32con.SW_SHOWMINNOACTIVE, *original[2:]))
            except win32gui.error as exc:
                print("Window placement changed during restore:", exc, file=sys.stderr)


ADB_NOT_FOUND = ("未找到 adb.exe。请安装 Android SDK Platform-Tools，在本机设置环境变量 TABLET_READER_ADB，"
                 "或直接编辑 ${PLUGIN_DATA}/config.json 中的 adb_path。")


def resolve_adb(configured):
    candidates = [shutil.which(configured or "adb")]
    if not configured:
        if os.environ.get("LOCALAPPDATA"):
            candidates.append(Path(os.environ["LOCALAPPDATA"]) / "Android/Sdk/platform-tools/adb.exe")
        candidates.extend([Path("C:/platform-tools/adb.exe"), Path("D:/platform-tools/adb.exe")])
    for path in candidates:
        if path and Path(path).name.casefold() == "adb.exe" and Path(path).is_file():
            return str(path)
    return None


def valid_endpoint(value):
    if not isinstance(value, str):
        return False
    match = re.fullmatch(r"([a-zA-Z0-9.-]{1,253}):([1-9][0-9]{0,4})", value)
    if not match or int(match[2]) > 65535:
        return False
    host = match[1]
    if re.fullmatch(r"[0-9.]+", host):
        try:
            ipaddress.IPv4Address(host)
            return True
        except ValueError:
            return False
    return all(re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", part)
               for part in host.split("."))


ADB_SERIAL = re.compile(r"[a-zA-Z0-9_][a-zA-Z0-9_.:\[\]-]{0,254}")
MDNS_NAME = re.compile(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}")
TLS_SERVICE = "_adb-tls-connect._tcp"


def adb_command(adb, args, timeout=10):
    allowed = (
        args == ["devices", "-l"]
        or args == ["mdns", "services"]
        or args == ["-d", "get-serialno"]
        or (len(args) == 2 and args[0] == "connect" and valid_endpoint(args[1]))
        or (len(args) == 5 and args[0] == "-s" and isinstance(args[1], str)
            and ADB_SERIAL.fullmatch(args[1])
            and args[2:] in (["shell", "getprop", "ro.serialno"], ["exec-out", "screencap", "-p"]))
    )
    if not allowed:
        raise CaptureError("invalid_adb_command", "请检查设备序列号或 ADB 地址。")
    try:
        # A newly started Windows daemon can inherit the client's pipe handles.
        # Seekable files let us read the client's output as soon as it exits, without waiting for pipe EOF.
        with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
            completed = subprocess.run([adb, *args], stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
                                       timeout=timeout, shell=False, close_fds=True,
                                       creationflags=subprocess.CREATE_NO_WINDOW)
            stdout.seek(0)
            stderr.seek(0)
            output = stdout.read()
            errors = stderr.read()
    except FileNotFoundError as exc:
        raise CaptureError("adb_not_found", ADB_NOT_FOUND) from exc
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise CaptureError("adb_unreachable", "ADB 超时或不可用，请检查无线调试端口和 EasyTier 连接。") from exc
    # Some adb versions report a failed connection on stdout and still exit zero.
    # Keep binary screencap data out of text decoding and error messages.
    message = errors if args[0] == "-s" else errors + b"\n" + output
    detail = message.decode("utf-8", "replace").strip()
    failed = re.search(r"\b(?:cannot connect|unable to connect|failed to connect|failed to authenticate|"
                       r"connection refused|no route to host)\b|^adb: error:", detail, re.I | re.M)
    if completed.returncode or failed:
        if re.search(r"unauthorized|failed to authenticate", detail, re.I):
            raise CaptureError("adb_unauthorized", "请在平板上允许调试或重新配对。")
        if "offline" in detail.lower():
            raise CaptureError("adb_offline", "设备离线，请重新连接。")
        raise CaptureError("adb_unreachable", "ADB 连接失败，请检查地址和端口。", detail=detail[:400])
    return output


def parse_adb_devices(output):
    devices = []
    for line in output.splitlines():
        fields = line.split()
        if len(fields) < 2 or fields[1] not in ("device", "unauthorized", "offline"):
            continue
        device = {"serial": fields[0], "state": fields[1]}
        for field in fields[2:]:
            if field.startswith("model:"):
                device["model"] = field[6:]
        devices.append(device)
    return devices


def parse_adb_mdns_services(output, diagnostics=None):
    services = []
    for line in output.splitlines():
        fields = line.split()
        if len(fields) != 3:
            continue
        name, kind, endpoint = fields
        kind = kind.removesuffix(".")
        if kind not in ("_adb._tcp", TLS_SERVICE) or not MDNS_NAME.fullmatch(name):
            continue
        if not valid_endpoint(endpoint):
            if diagnostics is not None and endpoint.count(":") > 1:
                diagnostics.setdefault("unsupported_ipv6", []).append(endpoint)
            continue
        service = {"name": name, "type": kind, "endpoint": endpoint}
        if service not in services:
            services.append(service)
    return services


def adb_timeout(deadline, limit):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise CaptureError("capture_timeout", "ADB 操作超时，请检查平板连接。")
    return min(limit, remaining)


def adb_devices(adb, deadline):
    output = adb_command(adb, ["devices", "-l"], timeout=adb_timeout(deadline, 10))
    return parse_adb_devices(output.decode("utf-8", "replace"))


def mdns_services(adb, deadline, diagnostics):
    try:
        output = adb_command(adb, ["mdns", "services"], timeout=adb_timeout(deadline, 2))
    except CaptureError as exc:
        diagnostics["mdns_error"] = exc.result["code"]
        return []
    return parse_adb_mdns_services(output.decode("utf-8", "replace"), diagnostics)


def matching_service(services, config):
    selected = config.get("adb_mdns_service")
    hardware = config.get("adb_hardware_serial")
    prefix = f"adb-{hardware}" if hardware else None
    matches = {}
    for service in services:
        name = service["name"]
        tls = service["type"] == TLS_SERVICE
        by_name = selected and (name == selected or (tls and name.startswith(selected + "-")))
        by_serial = prefix and (name == prefix or name.startswith(prefix + "-"))
        if by_name or by_serial:
            key = (name, service["endpoint"])
            if tls or key not in matches:
                matches[key] = service
    if len(matches) > 1:
        raise CaptureError("adb_mdns_ambiguous", "发现多个匹配的 ADB 服务，请在设置中确认目标。",
                           candidates=list(matches.values()))
    return next(iter(matches.values()), None)


def select_device(devices, serial=None):
    matches = [item for item in devices if not serial or item["serial"] == serial]
    online = [item for item in matches if item["state"] == "device"]
    if len(online) > 1:
        raise CaptureError("adb_multiple_devices", "请通过 device_serial 指定平板。", devices=devices)
    if online:
        return online[0]["serial"]
    if any(item["state"] == "unauthorized" for item in matches):
        raise CaptureError("adb_unauthorized", "请在平板上允许调试或重新配对。", devices=devices)
    if any(item["state"] == "offline" for item in matches):
        raise CaptureError("adb_offline", "平板离线，请重新连接无线调试。", devices=devices)
    raise CaptureError("adb_unreachable", "未找到指定的在线平板，请检查无线调试连接。", devices=devices)


def decode_png(data):
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise CaptureError("adb_invalid_png", "ADB 返回数据缺少 PNG 文件头。")
    try:
        with Image.open(io.BytesIO(data), formats=["PNG"]) as image:
            return image.convert("RGB")
    except (OSError, ValueError, SyntaxError) as exc:
        raise CaptureError("adb_invalid_png", "ADB 返回的 PNG 无法解码。") from exc


def resolve_transport(adb, config, options, deadline, diagnostics):
    pinned = options.get("device_serial") or config.get("adb_serial")
    endpoint = config.get("adb_endpoint")
    hardware = config.get("adb_hardware_serial")
    devices = adb_devices(adb, deadline)
    last_error = None
    rejected = set()

    def online(serial):
        return any(item["serial"] == serial and item["state"] == "device" for item in devices)

    def verified(serial):
        nonlocal last_error
        if not online(serial) or serial in rejected:
            return False
        if not hardware:
            return True
        try:
            value = adb_command(adb, ["-s", serial, "shell", "getprop", "ro.serialno"],
                                timeout=adb_timeout(deadline, 3))
            if value.decode("utf-8", "replace").strip() == hardware:
                return True
            last_error = CaptureError("adb_identity_mismatch", "平板硬件序列号不匹配，请核对设备。", serial=serial)
        except CaptureError as exc:
            last_error = exc
        rejected.add(serial)
        return False

    def connect(address):
        nonlocal devices, last_error
        try:
            adb_command(adb, ["connect", address], timeout=adb_timeout(deadline, 8))
        except CaptureError as exc:
            if exc.result["code"] not in {"adb_unreachable", "adb_offline", "adb_unauthorized"}:
                raise
            last_error = exc
        # ADB can report success before authorization, or fail while another client connects.
        devices = adb_devices(adb, deadline)

    if verified(pinned or endpoint):
        return pinned or endpoint

    services = mdns_services(adb, deadline, diagnostics)
    service = matching_service(services, config)
    attempted = None
    if service:
        address = service["endpoint"]
        # Wireless debugging may expose an already connected DNS-SD instance as the serial.
        instance = service["name"] + "." + service["type"]
        transports = [address, instance, instance + "."]
        if pinned:
            transports = [value for value in transports if value == pinned]
        if transports and not any(online(value) for value in transports):
            connect(address)
            attempted = address
        for value in transports:
            if verified(value):
                diagnostics.update(discovered_endpoint=address, discovered_mdns_service=service["name"])
                return value

    if endpoint and endpoint != attempted and not online(endpoint):
        connect(endpoint)
        if verified(pinned or endpoint):
            return pinned or endpoint

    # An unqualified "adb devices" listing can also contain emulators and unrelated TCP peers.
    if not pinned and any(item["state"] == "device" for item in devices):
        try:
            usb = adb_command(adb, ["-d", "get-serialno"], timeout=adb_timeout(deadline, 3))
            serial = usb.decode("utf-8", "replace").strip()
            if online(serial) and ADB_SERIAL.fullmatch(serial) and not valid_endpoint(serial):
                if hardware and serial != hardware:
                    raise CaptureError("adb_identity_mismatch", "USB 平板硬件序列号不匹配，请核对设备。")
                diagnostics["endpoint_fallback"] = True
                return serial
        except CaptureError as exc:
            if exc.result["code"] != "adb_unreachable":
                raise
            last_error = last_error or exc

    if last_error and last_error.result["code"] != "adb_unreachable":
        raise last_error
    # Preserve v1.0 offline, multiple-device and authorization diagnostics without
    # accepting a sole unverified transport returned by select_device.
    select_device(devices, pinned)
    raise CaptureError("adb_unreachable", "未找到已指定的无线设备或已验证的 USB 平板。", devices=devices)


def capture_adb(config, options, deadline=None):
    adb = resolve_adb(config.get("adb_path"))
    if not adb:
        raise CaptureError("adb_not_found", ADB_NOT_FOUND)
    if deadline is None:
        deadline = time.monotonic() + 24
    diagnostics = {}
    try:
        serial = resolve_transport(adb, config, options, deadline, diagnostics)
    except CaptureError as exc:
        if diagnostics:
            exc.result["diagnostics"] = diagnostics
        raise
    diagnostics["device_serial"] = serial
    try:
        data = adb_command(adb, ["-s", serial, "exec-out", "screencap", "-p"],
                           timeout=adb_timeout(deadline, 12))
        return decode_png(data), diagnostics
    except CaptureError as exc:
        exc.result["authorized"] = True
        raise


IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp"}


def newest_image(folder):
    directory = Path(folder)
    if directory.is_symlink() or not directory.is_dir():
        return None
    if hasattr(directory, "is_junction") and directory.is_junction():
        return None
    newest = None
    for path in directory.iterdir():
        if path.suffix.lower() not in IMAGE_SUFFIXES or path.is_symlink() or not path.is_file():
            continue
        try:
            mtime = path.stat().st_mtime
        except FileNotFoundError:
            continue
        if newest is None or (mtime, path.name) > (newest[0], newest[1].name):
            newest = mtime, path
    if newest is None:
        return None
    mtime, path = newest
    return {"source_file": str(path.resolve()), "source_file_mtime": iso_time(mtime),
            "age_seconds": round(max(0, time.time() - mtime), 3)}


def capture_inbox(folder):
    try:
        info = newest_image(folder)
        if not info:
            raise CaptureError("inbox_empty", "请将 PNG、JPEG 或 WebP 截图放入收件箱，目录和文件均不能是符号链接。"
                               "如需更改目录，请在本机设置环境变量 TABLET_READER_INBOX_DIR，"
                               "或直接编辑 ${PLUGIN_DATA}/config.json 中的 inbox_dir。")
        with Image.open(info["source_file"]) as image:
            return ImageOps.exif_transpose(image).convert("RGB"), info
    except (OSError, ValueError, SyntaxError) as exc:
        raise CaptureError("inbox_unreadable", "无法读取最新截图，请检查文件和收件箱权限。") from exc


def status(config, deadline=None):
    if deadline is None:
        deadline = time.monotonic() + 24
    adb = resolve_adb(config.get("adb_path"))
    adb_status = {"available": bool(adb), "path": adb, "devices": [], "mdns_services": []}
    if adb:
        try:
            adb_status["devices"] = adb_devices(adb, deadline)
        except CaptureError as exc:
            adb_status["error"] = exc.result
        adb_status["mdns_services"] = mdns_services(adb, deadline, adb_status)
    else:
        adb_status["code"] = "adb_not_found"
    inbox = {"directory": config["inbox_dir"], "newest": None}
    try:
        inbox["newest"] = newest_image(config["inbox_dir"])
    except OSError as exc:
        inbox["error"] = str(exc)
    return {"ok": True, "rustdesk_windows": rustdesk_windows(), "adb": adb_status, "inbox": inbox}


def serialize(result):
    return (json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")


def make_preview(image, command, metadata=None):
    dimension = min(command.get("max_dim", 960), 960, max(image.size))
    limit = min(command.get("max_result_bytes", 280_000), 280_000)
    preview = image.convert("RGB")
    while dimension >= 1:
        preview.thumbnail((dimension, dimension), Image.Resampling.LANCZOS)
        for quality in (78, 65, 52, 40):
            buffer = io.BytesIO()
            preview.save(buffer, "JPEG", quality=quality, optimize=True)
            jpeg = buffer.getvalue()
            result = {
                "ok": True, **(metadata or {}),
                "preview_data_url": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode("ascii"),
                "preview_width": preview.width, "preview_height": preview.height, "bytes": len(jpeg),
            }
            if len(serialize(result)) < limit:
                return result
        dimension = int(dimension * .75)
    raise CaptureError("preview_too_large", "预览图超出大小限制。")


def preview(command):
    try:
        with Image.open(command["image_path"], formats=["PNG"]) as image:
            return make_preview(image, command)
    except (OSError, ValueError, SyntaxError) as exc:
        raise CaptureError("preview_unavailable", "无法读取原图，请刷新队列。") from exc


def capture(command, deadline=None):
    config = command["config"]
    source = command["source"]
    options = command["options"]
    metadata = {}
    if source == "rustdesk":
        image, diagnostics = capture_rustdesk(config, options)
    elif source == "adb":
        image, diagnostics = capture_adb(config, options, deadline)
    elif source == "inbox":
        image, metadata = capture_inbox(config["inbox_dir"])
        diagnostics = {}
    else:
        raise CaptureError("invalid_source", "未知截图来源。")

    captured_at = iso_time(time.time())
    diagnostics.update(input_width=image.width, input_height=image.height)
    crop = options.get("crop") or config.get("crops", {}).get(source)
    trim = options.get("auto_trim_black_bars", config.get("auto_trim_black_bars", True))
    enhance = options.get("enhance_contrast", config.get("enhance_contrast", False))
    image = process_image(image, trim, crop, enhance)
    image.save(command["output_path"], format="PNG")
    result = {"ok": True, "source_used": source, "width": image.width, "height": image.height,
              "captured_at": captured_at, "diagnostics": diagnostics, **metadata}
    if command.get("include_preview") or options.get("include_preview"):
        return make_preview(image, command, result)
    return result


def main():
    try:
        set_dpi_awareness()
        command = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        remaining = command["deadline_ms"] / 1000 - time.time() if "deadline_ms" in command else 24
        deadline = time.monotonic() + min(24, remaining)
        if command["action"] == "status":
            result = status(command["config"], deadline)
        elif command["action"] == "capture":
            result = capture(command, deadline)
        elif command["action"] == "preview":
            result = preview(command)
        else:
            raise CaptureError("invalid_action", "未知操作。")
    except CaptureError as exc:
        result = exc.result
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        result = {"ok": False, "code": "capture_helper_error", "message": str(exc)}
    sys.stdout.buffer.write(serialize(result))


if __name__ == "__main__":
    main()
