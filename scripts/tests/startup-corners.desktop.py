"""Native compositor test. Only the newly launched PID and our backdrop move.

No CDP/PrintWindow/page screenshot is used: BitBlt reads the desktop compositor
at the test client's screen coordinates. The opaque backing window switches
between magenta/cyan, so real window transparency must expose both colors.
"""
import argparse
import ctypes as C
from ctypes import wintypes as W
import json
import math
import os
from pathlib import Path
import subprocess
import socket
import time

from PIL import Image

user = C.WinDLL("user32", use_last_error=True)
gdi = C.WinDLL("gdi32", use_last_error=True)
dwm = C.WinDLL("dwmapi", use_last_error=True)
kernel = C.WinDLL("kernel32", use_last_error=True)
HWND = W.HWND
LPARAM = W.LPARAM
LRESULT = C.c_ssize_t
WNDPROC = C.WINFUNCTYPE(LRESULT, HWND, W.UINT, W.WPARAM, LPARAM)
ENUMPROC = C.WINFUNCTYPE(W.BOOL, HWND, LPARAM)


class WNDCLASS(C.Structure):
    _fields_ = [("style", W.UINT), ("proc", WNDPROC), ("clsExtra", C.c_int),
                ("winExtra", C.c_int), ("instance", W.HINSTANCE), ("icon", W.HICON),
                ("cursor", W.HANDLE), ("brush", W.HBRUSH), ("menu", W.LPCWSTR),
                ("name", W.LPCWSTR)]


class PAINTSTRUCT(C.Structure):
    _fields_ = [("hdc", W.HDC), ("erase", W.BOOL), ("rect", W.RECT),
                ("restore", W.BOOL), ("update", W.BOOL), ("reserved", C.c_byte * 32)]


class BITMAPINFOHEADER(C.Structure):
    _fields_ = [("size", W.DWORD), ("width", W.LONG), ("height", W.LONG),
                ("planes", W.WORD), ("bits", W.WORD), ("compression", W.DWORD),
                ("imageSize", W.DWORD), ("xPels", W.LONG), ("yPels", W.LONG),
                ("used", W.DWORD), ("important", W.DWORD)]


def prototype(lib, name, restype, *args):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = restype, list(args)
    return fn


prototype(user, "EnumWindows", W.BOOL, ENUMPROC, LPARAM)
prototype(user, "GetWindowThreadProcessId", W.DWORD, HWND, C.POINTER(W.DWORD))
prototype(user, "GetWindowTextW", C.c_int, HWND, W.LPWSTR, C.c_int)
prototype(user, "GetClassNameW", C.c_int, HWND, W.LPWSTR, C.c_int)
prototype(user, "GetClientRect", W.BOOL, HWND, C.POINTER(W.RECT))
prototype(user, "GetWindowRect", W.BOOL, HWND, C.POINTER(W.RECT))
prototype(user, "ClientToScreen", W.BOOL, HWND, C.POINTER(W.POINT))
prototype(user, "IsWindowVisible", W.BOOL, HWND)
prototype(user, "SetWindowPos", W.BOOL, HWND, HWND, C.c_int, C.c_int, C.c_int, C.c_int, W.UINT)
prototype(user, "GetWindowLongPtrW", C.c_ssize_t, HWND, C.c_int)
prototype(user, "GetDpiForWindow", W.UINT, HWND)
prototype(user, "GetDC", W.HDC, HWND)
prototype(user, "ReleaseDC", C.c_int, HWND, W.HDC)
prototype(user, "DefWindowProcW", LRESULT, HWND, W.UINT, W.WPARAM, LPARAM)
prototype(user, "RegisterClassW", W.ATOM, C.POINTER(WNDCLASS))
prototype(user, "UnregisterClassW", W.BOOL, W.LPCWSTR, W.HINSTANCE)
prototype(user, "CreateWindowExW", HWND, W.DWORD, W.LPCWSTR, W.LPCWSTR, W.DWORD,
          C.c_int, C.c_int, C.c_int, C.c_int, HWND, W.HMENU, W.HINSTANCE, W.LPVOID)
prototype(user, "DestroyWindow", W.BOOL, HWND)
prototype(user, "ShowWindow", W.BOOL, HWND, C.c_int)
prototype(user, "InvalidateRect", W.BOOL, HWND, C.POINTER(W.RECT), W.BOOL)
prototype(user, "UpdateWindow", W.BOOL, HWND)
prototype(user, "BeginPaint", W.HDC, HWND, C.POINTER(PAINTSTRUCT))
prototype(user, "EndPaint", W.BOOL, HWND, C.POINTER(PAINTSTRUCT))
prototype(user, "FillRect", C.c_int, W.HDC, C.POINTER(W.RECT), W.HBRUSH)
prototype(user, "PostMessageW", W.BOOL, HWND, W.UINT, W.WPARAM, LPARAM)
prototype(user, "PeekMessageW", W.BOOL, C.POINTER(W.MSG), HWND, W.UINT, W.UINT, W.UINT)
prototype(user, "TranslateMessage", W.BOOL, C.POINTER(W.MSG))
prototype(user, "DispatchMessageW", LRESULT, C.POINTER(W.MSG))
prototype(gdi, "CreateSolidBrush", W.HBRUSH, W.DWORD)
prototype(gdi, "CreatePolygonRgn", W.HANDLE, C.POINTER(W.POINT), C.c_int, C.c_int)
prototype(user, "SetWindowRgn", C.c_int, HWND, W.HANDLE, W.BOOL)
prototype(gdi, "DeleteObject", W.BOOL, W.HANDLE)
prototype(gdi, "CreateCompatibleDC", W.HDC, W.HDC)
prototype(gdi, "DeleteDC", W.BOOL, W.HDC)
prototype(gdi, "CreateCompatibleBitmap", W.HBITMAP, W.HDC, C.c_int, C.c_int)
prototype(gdi, "SelectObject", W.HANDLE, W.HDC, W.HANDLE)
prototype(gdi, "BitBlt", W.BOOL, W.HDC, C.c_int, C.c_int, C.c_int, C.c_int,
          W.HDC, C.c_int, C.c_int, W.DWORD)
prototype(gdi, "GetDIBits", C.c_int, W.HDC, W.HBITMAP, W.UINT, W.UINT,
          W.LPVOID, C.POINTER(BITMAPINFOHEADER), W.UINT)
prototype(kernel, "GetModuleHandleW", W.HMODULE, W.LPCWSTR)
prototype(dwm, "DwmFlush", C.c_int)
prototype(dwm, "DwmGetWindowAttribute", C.c_int, HWND, W.DWORD, W.LPVOID, W.DWORD)
prototype(dwm, "DwmSetWindowAttribute", C.c_int, HWND, W.DWORD, W.LPVOID, W.DWORD)


def pump(seconds):
    end = time.monotonic() + seconds
    msg = W.MSG()
    while time.monotonic() < end:
        while user.PeekMessageW(C.byref(msg), None, 0, 0, 1):
            user.TranslateMessage(C.byref(msg))
            user.DispatchMessageW(C.byref(msg))
        time.sleep(.01)


def own_start(pid):
    found = []

    @ENUMPROC
    def callback(hwnd, _):
        owner = W.DWORD()
        user.GetWindowThreadProcessId(hwnd, C.byref(owner))
        if owner.value == pid and user.IsWindowVisible(hwnd):
            title, cls = C.create_unicode_buffer(512), C.create_unicode_buffer(128)
            user.GetWindowTextW(hwnd, title, 512)
            user.GetClassNameW(hwnd, cls, 128)
            rect = W.RECT()
            user.GetClientRect(hwnd, C.byref(rect))
            if cls.value == "Tauri Window" and title.value == "PanoOne" and rect.right >= 560:
                found.append((hwnd, rect.right, rect.bottom))
        return True

    user.EnumWindows(callback, 0)
    return found[0] if found else None


def desktop_capture(x, y, width, height):
    # CopyFromScreen equivalent: source DC is the composited desktop, not HWND.
    screen = user.GetDC(None)
    memory = gdi.CreateCompatibleDC(screen)
    bitmap = gdi.CreateCompatibleBitmap(screen, width, height)
    previous = gdi.SelectObject(memory, bitmap)
    try:
        if not gdi.BitBlt(memory, 0, 0, width, height, screen, x, y, 0x00CC0020 | 0x40000000):
            raise C.WinError(C.get_last_error())
        gdi.SelectObject(memory, previous)
        info = BITMAPINFOHEADER(C.sizeof(BITMAPINFOHEADER), width, -height, 1, 32, 0, 0, 0, 0, 0, 0)
        pixels = C.create_string_buffer(width * height * 4)
        if gdi.GetDIBits(memory, bitmap, 0, height, pixels, C.byref(info), 0) != height:
            raise C.WinError(C.get_last_error())
        return Image.frombytes("RGB", (width, height), pixels.raw, "raw", "BGRX")
    finally:
        gdi.SelectObject(memory, previous)
        gdi.DeleteObject(bitmap)
        gdi.DeleteDC(memory)
        user.ReleaseDC(None, screen)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--executable", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--settle", type=float, default=4)
    parser.add_argument("--shape", action="store_true", help="Apply the proposed continuous native region only to this test process")
    parser.add_argument("--client-size", help="Resize only the owned test window, e.g. 600x460")
    parser.add_argument("--topmost", action="store_true", help="Keep only this test HWND and backdrop above normal windows during capture")
    parser.add_argument("--resize-cycle", action="store_true", help="Capture default, 600x460 and restored 900x600 on the same owned HWND")
    parser.add_argument("--no-dwm-border", action="store_true", help="Temporarily suppress the native frame border of the owned test HWND")
    args = parser.parse_args()
    executable = Path(args.executable).resolve(strict=True)
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    runtime = output / "isolated-state"
    runtime.mkdir(exist_ok=True)
    report = {"executable": str(executable), "capture": "composited desktop BitBlt / CopyFromScreen equivalent",
              "userWindowPidsTouched": [], "samples": [], "passed": False, "topmostRequested": args.topmost}
    env = os.environ.copy()
    with socket.socket() as port_probe:
        port_probe.bind(("127.0.0.1", 0))
        unused_port = port_probe.getsockname()[1]
    env.update({"PANOON_DIAGNOSTICS_DIR": str(runtime / "diagnostics"),
                "PANOON_RUNTIME_STATE_DIR": str(runtime / "runtime"),
                "PANOON_AREA_JOB_STATE_FILE": str(runtime / "area.json"),
                "PANOON_WEBVIEW_DATA_DIR": str(runtime / "webview"),
                "WEBVIEW2_USER_DATA_FOLDER": str(runtime / "webview"),
                "PANOON_SERVICE_URL": "http://127.0.0.1:" + str(unused_port),
                "PANOON_SERVICE_PINNED": "1",
                "TEMP": str(runtime), "TMP": str(runtime)})
    proc, hwnd, backing = None, None, None
    brush = None
    class_name = "PanoOneNativeCornerProbe" + str(os.getpid())
    instance = kernel.GetModuleHandleW(None)

    @WNDPROC
    def procedure(window, message, wparam, lparam):
        if message == 0x14:  # WM_ERASEBKGND
            rect = W.RECT()
            user.GetClientRect(window, C.byref(rect))
            user.FillRect(wparam, C.byref(rect), brush)
            return 1
        if message == 0x0F:  # WM_PAINT
            paint = PAINTSTRUCT()
            dc = user.BeginPaint(window, C.byref(paint))
            user.FillRect(dc, C.byref(paint.rect), brush)
            user.EndPaint(window, C.byref(paint))
            return 0
        return user.DefWindowProcW(window, message, wparam, lparam)

    with (output / "stdout.log").open("wb") as stdout, (output / "stderr.log").open("wb") as stderr:
        try:
            proc = subprocess.Popen([str(executable)], cwd=str(executable.parent), env=env,
                                    stdout=stdout, stderr=stderr, creationflags=0x08000000)
            report["testPid"] = proc.pid
            deadline = time.monotonic() + 30
            selected = None
            while not selected and time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise RuntimeError("Test process exited before its start window appeared")
                selected = own_start(proc.pid)
                pump(.1)
            if not selected:
                raise RuntimeError("Own start window did not appear")
            hwnd, width, height = selected
            report["testHwnd"] = hwnd
            outer = W.RECT()
            user.GetWindowRect(hwnd, C.byref(outer))
            native_width, native_height = outer.right - outer.left, outer.bottom - outer.top
            if args.client_size:
                target_width, target_height = map(int, args.client_size.lower().split("x"))
                native_width += target_width - width
                native_height += target_height - height
                report["requestedClientSize"] = [target_width, target_height]
            x = max(48, (user.GetSystemMetrics(0) - native_width) // 2)
            y = max(48, (user.GetSystemMetrics(1) - native_height) // 2)
            # Only this Popen PID's HWND is moved; never an existing app window.
            if not user.SetWindowPos(hwnd, HWND(-1) if args.topmost else None, x, y, native_width, native_height, 0x0010):
                raise C.WinError(C.get_last_error())
            if args.no_dwm_border:
                no_border = W.DWORD(0xFFFFFFFE)
                report["disableDwmBorderHresult"] = dwm.DwmSetWindowAttribute(hwnd, 34, C.byref(no_border), 4)
            brush = gdi.CreateSolidBrush(0x00FF00FF)
            cls = WNDCLASS(0, procedure, 0, 0, instance, None, None, brush, None, class_name)
            if not user.RegisterClassW(C.byref(cls)):
                raise C.WinError(C.get_last_error())
            # TOOLWINDOW + NOACTIVATE, opaque POPUP, behind only the test HWND.
            backing = user.CreateWindowExW(0x08000080, class_name, "PanoOne corner test backdrop",
                                           0x80000000, x - 32, y - 32, native_width + 64,
                                           native_height + 64, None, None, instance, None)
            if not backing:
                raise C.WinError(C.get_last_error())
            user.ShowWindow(backing, 4)
            user.SetWindowPos(backing, HWND(-1) if args.topmost else hwnd, x - 32, y - 32, native_width + 64, native_height + 64, 0x0010)
            user.SetWindowPos(hwnd, HWND(-1) if args.topmost else None, x, y, native_width, native_height, 0x0010)
            pump(args.settle)
            client = W.RECT()
            user.GetClientRect(hwnd, C.byref(client))
            width, height = client.right, client.bottom
            phases = [("default", None), ("resized", (600, 460)), ("restored", (900, 600))] if args.resize_cycle else [("default", None)]
            phase_results = []
            for phase, target in phases:
                capture_dir = output / phase if args.resize_cycle else output
                capture_dir.mkdir(exist_ok=True)
                report["samples"] = []
                if target:
                    user.GetWindowRect(hwnd, C.byref(outer))
                    client = W.RECT()
                    user.GetClientRect(hwnd, C.byref(client))
                    native_width = outer.right - outer.left + target[0] - client.right
                    native_height = outer.bottom - outer.top + target[1] - client.bottom
                    user.SetWindowPos(hwnd, HWND(-1) if args.topmost else None, x, y, native_width, native_height, 0x0010)
                    user.SetWindowPos(backing, HWND(-1) if args.topmost else hwnd, x - 32, y - 32, native_width + 64, native_height + 64, 0x0010)
                    user.SetWindowPos(hwnd, HWND(-1) if args.topmost else None, x, y, native_width, native_height, 0x0010)
                    pump(.6)
                    user.GetClientRect(hwnd, C.byref(client))
                    width, height = client.right, client.bottom
                origin = W.POINT(0, 0)
                user.ClientToScreen(hwnd, C.byref(origin))
                if args.shape:
                    user.GetWindowRect(hwnd, C.byref(outer))
                    ox, oy = origin.x - outer.left, origin.y - outer.top
                    radius = min(32 * user.GetDpiForWindow(hwnd) / 96, width / 2, height / 2)
                    exponent = 2 ** 1.25
                    quarter = []
                    for row in range(math.ceil(radius)):
                        curve_y = min(radius, row + 1)
                        px = max(0, math.floor(radius * (1 - (1 - max(0, min(1, (radius - curve_y) / radius)) ** exponent) ** (1 / exponent))) - 1)
                        quarter.extend([(px, row), (px, row + 1)])
                    polygon = [(ox + px, oy + py) for px, py in reversed(quarter)]
                    polygon += [(ox + width - px, oy + py) for px, py in quarter]
                    polygon += [(ox + width - px, oy + height - py) for px, py in reversed(quarter)]
                    polygon += [(ox + px, oy + height - py) for px, py in quarter]
                    points_array = (W.POINT * len(polygon))(*(W.POINT(px, py) for px, py in polygon))
                    region = gdi.CreatePolygonRgn(points_array, len(polygon), 2)
                    if not region or not user.SetWindowRgn(hwnd, region, True):
                        if region:
                            gdi.DeleteObject(region)
                        raise C.WinError(C.get_last_error())
                    report["proposedRegion"] = {"radius": radius, "exponent": exponent, "clientOffset": [ox, oy], "points": len(polygon)}
                    pump(.2)
                corner_pref = C.c_int()
                corner_hresult = dwm.DwmGetWindowAttribute(hwnd, 33, C.byref(corner_pref), 4)
                report["native"] = {"style": hex(user.GetWindowLongPtrW(hwnd, -16)),
                                     "exStyle": hex(user.GetWindowLongPtrW(hwnd, -20)),
                                     "dpi": user.GetDpiForWindow(hwnd),
                                     "client": [width, height], "origin": [origin.x, origin.y],
                                     "dwmCornerPreference": corner_pref.value, "dwmCornerHresult": corner_hresult}
                points = []
                for corner, flip_x, flip_y in [("tl", False, False), ("tr", True, False),
                                               ("bl", False, True), ("br", True, True)]:
                    # At these positions CSS32 continuous corners expose backing.
                    for px, py in [(0, 8), (0, 16), (8, 0), (16, 0)]:
                        points.append((corner + ":" + str(px) + "," + str(py),
                                       width - 1 - px if flip_x else px,
                                       height - 1 - py if flip_y else py))
                images = {}
                for label, rgb in [("magenta", (255, 0, 255)), ("cyan", (0, 255, 255))]:
                    old = brush
                    brush = gdi.CreateSolidBrush(rgb[0] | rgb[1] << 8 | rgb[2] << 16)
                    user.InvalidateRect(backing, None, True)
                    user.UpdateWindow(backing)
                    pump(.4)
                    dwm.DwmFlush()
                    image = desktop_capture(origin.x - 24, origin.y - 24, width + 48, height + 48)
                    images[label] = image
                    image.save(capture_dir / (label + "-native.png"))
                    gdi.DeleteObject(old)
                    samples = [{"point": name, "xy": [px, py], "rgb": image.getpixel((px + 24, py + 24))}
                               for name, px, py in points]
                    for sample in samples:
                        sample["maxChannelError"] = max(abs(a - b) for a, b in zip(sample["rgb"], rgb))
                    board = image.getpixel((1, 1))
                    # These straight nonclient points reveal the unwanted native
                    # rectangular border around the CSS curved transparent area.
                    frame = [image.getpixel(p) for p in [(23, 88), (width + 24, 88), (88, 23), (88, height + 24)]]
                    report["samples"].append({"backdrop": label, "expected": rgb, "boardPixel": board,
                                               "boardMatches": max(abs(a - b) for a, b in zip(board, rgb)) <= 24,
                                               "corners": samples,
                                               "nativeFramePixels": frame,
                                               "insidePixel": image.getpixel((88, 88)),
                                               "allCornersExposeBackdrop": all(s["maxChannelError"] <= 24 for s in samples)})
                # Scan all confidently transparent CSS corner pixels, including
                # the adjacent 2px nonclient strip where Windows draws its 8px
                # frame. A black shadow scales the backing color; an opaque pale
                # frame introduces green into magenta and red into cyan.
                radius = min(32 * user.GetDpiForWindow(hwnd) / 96, width / 2, height / 2)
                exponent = 2 ** 1.25
                dense = []
                for name, flip_x, flip_y in [("tl", False, False), ("tr", True, False),
                                             ("bl", False, True), ("br", True, True)]:
                    pixels, opaque_frame, maximum_cross_channel = 0, 0, 0
                    for py in range(-2, math.ceil(radius)):
                        for px in range(-2, math.ceil(radius)):
                            curve = radius if py < 0 else radius * (1 - (1 - max(0, (radius - py - .5) / radius) ** exponent) ** (1 / exponent))
                            if px >= 0 and py >= 0 and px + 1.5 >= curve:
                                continue  # CSS visible content or its AA fringe.
                            sx = width - 1 - px if flip_x else px
                            sy = height - 1 - py if flip_y else py
                            magenta = images["magenta"].getpixel((sx + 24, sy + 24))
                            cyan = images["cyan"].getpixel((sx + 24, sy + 24))
                            cross = max(magenta[1], cyan[0])
                            pixels += 1
                            opaque_frame += cross > 12
                            maximum_cross_channel = max(maximum_cross_channel, cross)
                    dense.append({"corner": name, "transparentPixelsScanned": pixels,
                                  "paleNativeFramePixels": opaque_frame,
                                  "maximumCrossChannel": maximum_cross_channel})
                report["denseCorners"] = dense
                report["nativeFrameGone"] = all(corner["paleNativeFramePixels"] == 0 for corner in dense)
                report["transparencyPassed"] = all(s["boardMatches"] and s["allCornersExposeBackdrop"] for s in report["samples"])
                report["passed"] = report["transparencyPassed"] and report["nativeFrameGone"]
                phase_results.append({"phase": phase, **{key: report[key] for key in ["native", "samples", "denseCorners", "nativeFrameGone", "transparencyPassed", "passed"]}})
            report["phases"] = phase_results
            report["passed"] = all(phase["passed"] for phase in phase_results)
            report["captureUnobstructed"] = all(sample["boardMatches"] for phase in phase_results for sample in phase["samples"])
            if not report["captureUnobstructed"]:
                report["limitation"] = "The desktop backdrop was occluded or not composited at the sampled position; this run does not establish a corner failure."
        except Exception as error:
            report["failure"] = str(error)
        finally:
            if backing:
                user.DestroyWindow(backing)
            user.UnregisterClassW(class_name, instance)
            if brush:
                gdi.DeleteObject(brush)
            if hwnd:
                user.PostMessageW(hwnd, 0x10, 0, 0)
            if proc:
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.terminate()
                    proc.wait(timeout=5)
                    report["terminatedOwnProcessAfterTimeout"] = True
            (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
