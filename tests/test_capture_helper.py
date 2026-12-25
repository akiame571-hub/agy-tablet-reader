import base64
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from PIL import Image, ImageDraw

from scripts import capture_helper as helper


ROOT = Path(__file__).resolve().parents[1]


class ImageTests(unittest.TestCase):
    def test_letterbox_trim_stops_at_first_content(self):
        image = Image.new("RGB", (200, 120), (10, 10, 10))
        draw = ImageDraw.Draw(image)
        draw.rectangle((20, 10, 179, 99), fill="white")
        draw.rectangle((20, 30, 179, 38), fill="black")
        draw.point((30, 0), fill="white")
        trimmed = helper.trim_black_bars(image)
        self.assertEqual(trimmed.size, (160, 90))
        self.assertEqual(trimmed.getpixel((30, 24)), (0, 0, 0))

    def test_trim_preserves_white_and_dark_canvases(self):
        for color in ["white", "black", (11, 11, 11)]:
            image = Image.new("RGB", (150, 100), color)
            self.assertEqual(helper.trim_black_bars(image).size, image.size)
        for box in [(1, 45, 148, 62), (40, 3, 64, 98)]:
            image = Image.new("RGB", (150, 100), "black")
            ImageDraw.Draw(image).rectangle(box, fill="white")
            self.assertEqual(helper.trim_black_bars(image).size, image.size)

    def test_exactly_two_percent_content_stops_trim(self):
        image = Image.new("RGB", (100, 100), "white")
        ImageDraw.Draw(image).rectangle((0, 0, 97, 9), fill="black")
        self.assertEqual(helper.trim_black_bars(image).size, image.size)

    def test_roi_applies_after_trim_and_rounds_outward(self):
        image = Image.new("RGB", (120, 70), "black")
        ImageDraw.Draw(image).rectangle((10, 10, 109, 59), fill="white")
        crop = dict(left=.251, top=.20, right=.751, bottom=.80)
        self.assertEqual(helper.process_image(image, crop=crop, enhance=True).size, (51, 30))
        with self.assertRaises(helper.CaptureError):
            helper.crop_roi(image, {**crop, "left": .9})

    def test_black_gpu_viewport_ignores_chrome(self):
        image = Image.new("RGB", (500, 500), "white")
        ImageDraw.Draw(image).rectangle((10, 40, 489, 489), fill=(2, 2, 2))
        metrics = helper.frame_diagnostics(image)
        self.assertTrue(helper.is_black_frame(metrics))
        self.assertEqual(metrics["edge_density"], 0)
        self.assertFalse(helper.is_black_frame({**metrics, "near_black_fraction": .992}))
        self.assertFalse(helper.is_black_frame({**metrics, "mean_luminance": 4.0}))

    def test_blank_or_sparse_white_page_is_valid(self):
        image = Image.new("RGB", (400, 400), "white")
        blank = helper.frame_diagnostics(image)
        self.assertFalse(helper.is_black_frame(blank))
        self.assertGreater(blank["mean_luminance"], 254)
        self.assertEqual(blank["std_dev"], 0)
        ImageDraw.Draw(image).line((60, 60, 80, 80), fill="black")
        sparse = helper.frame_diagnostics(image)
        self.assertFalse(helper.is_black_frame(sparse))
        self.assertGreater(sparse["edge_density"], 0)

    def test_negative_coordinates_and_dwm_borders(self):
        box = helper.client_box((-1910, -45, -1110, 555), (-1902, -14), (784, 561))
        self.assertEqual(box, (8, 31, 792, 592))


class RustDeskTests(unittest.TestCase):
    windows = [
        {"title": "Slate - RustDesk", "hwnd": 1, "pid": 101, "is_session": True, "score": 6},
        {"title": "笔记 - RustDesk", "hwnd": 2, "pid": 102, "is_session": True, "score": 6},
        {"title": "RustDesk", "hwnd": 3, "pid": 103, "is_session": False, "score": -100},
    ]

    def test_window_scoring(self):
        for title in ["RustDesk", "RustDesk - Main", "RustDesk - Connect", "RustDesk 1.4.2",
                      "Settings - RustDesk", "连接管理器", "Connecting to 123456",
                      "File Transfer - RustDesk", "RustDesk - Settings"]:
            self.assertLess(helper.window_score(title, 920, 560, "Flutter"), 0)
        self.assertGreaterEqual(helper.window_score("123 456 789 - RustDesk", 960, 640), 3)
        self.assertGreaterEqual(helper.window_score("My Slate - RustDesk", 960, 640), 3)
        self.assertLess(helper.window_score("123456789", 600, 400, "#32770"), 0)

    def test_ambiguous_windows_and_explicit_selection(self):
        with self.assertRaises(helper.CaptureError) as caught:
            helper.select_window(self.windows)
        self.assertEqual(caught.exception.result["code"], "multiple_rustdesk_windows")
        self.assertEqual(len(caught.exception.result["candidates"]), 2)
        self.assertEqual(helper.select_window(self.windows, title_filter="sLaTe")["hwnd"], 1)
        self.assertEqual(helper.select_window(self.windows, hwnd=2)["hwnd"], 2)
        with self.assertRaises(helper.CaptureError):
            helper.select_window(self.windows, hwnd=3)

    def test_black_frame_retries_twice(self):
        black = Image.new("RGB", (32, 32), "black")
        with (patch.object(helper, "rustdesk_windows", return_value=self.windows[:1]),
              patch.object(helper.win32gui, "IsIconic", return_value=False),
              patch.object(helper, "print_client", return_value=black) as render,
              patch.object(helper.time, "sleep") as wait):
            with self.assertRaises(helper.CaptureError) as caught:
                helper.capture_rustdesk({}, {})
        self.assertEqual(caught.exception.result["code"], "rustdesk_black_frame")
        self.assertEqual(render.call_count, 3)
        self.assertEqual(wait.call_count, 2)
        wait.assert_called_with(.3)

    def test_minimized_requires_opt_in(self):
        with (patch.object(helper, "rustdesk_windows", return_value=self.windows[:1]),
              patch.object(helper.win32gui, "IsIconic", return_value=True),
              patch.object(helper.win32gui, "ShowWindow") as show):
            with self.assertRaises(helper.CaptureError) as caught:
                helper.capture_rustdesk({"auto_restore_minimized": True}, {"auto_restore_minimized": False})
        self.assertEqual(caught.exception.result["code"], "rustdesk_minimized")
        show.assert_not_called()

    def test_temporary_restore_respects_focus_and_movement(self):
        rect = (10, 10, 900, 700)
        moved = (20, 10, 910, 700)
        for focus, final_rect, expected in [(9, rect, 1), (1, rect, 0), (9, moved, 0)]:
            with (patch.object(helper, "rustdesk_windows", return_value=self.windows[:1]),
                  patch.object(helper, "win32gui") as gui,
                  patch.object(helper.win32process, "GetWindowThreadProcessId", return_value=(11, 101)),
                  patch.object(helper, "print_client", return_value=Image.new("RGB", (20, 20), "white"))):
                gui.IsIconic.side_effect = lambda hwnd: not gui.ShowWindow.called
                gui.GetWindowPlacement.return_value = (0, 2, (-1, -1), (-1, -1), rect)
                gui.GetWindowRect.side_effect = [rect, rect, final_rect]
                gui.GetForegroundWindow.side_effect = [9, 9, 9, focus]
                helper.capture_rustdesk({}, {"auto_restore_minimized": True})
                gui.ShowWindow.assert_called_once_with(1, helper.win32con.SW_SHOWNOACTIVATE)
                self.assertEqual(gui.SetWindowPlacement.call_count, expected)


class AdbTests(unittest.TestCase):
    def test_only_adb_exe_can_be_configured(self):
        with (tempfile.TemporaryDirectory(dir=ROOT / "tests") as temp,
              patch.object(helper.subprocess, "run") as run):
            folder = Path(temp)
            adb = folder / "adb.exe"
            adb.touch()
            self.assertEqual(helper.resolve_adb(str(adb)), str(adb))
            self.assertEqual(helper.resolve_adb(str(folder / "ADB.EXE")).casefold(), str(adb).casefold())
            for name in ["cmd.exe", "fake.exe", "adb.exe.cmd"]:
                with self.subTest(name=name):
                    other = folder / name
                    other.touch()
                    self.assertIsNone(helper.resolve_adb(str(other)))
                    with self.assertRaises(helper.CaptureError) as caught:
                        helper.capture_adb({"adb_path": str(other)}, {})
                    self.assertEqual(caught.exception.result["code"], "adb_not_found")
                    self.assertIn("TABLET_READER_ADB", caught.exception.result["message"])
            run.assert_not_called()

    def test_auto_discovery_skips_a_wrong_executable_from_path(self):
        with tempfile.TemporaryDirectory(dir=ROOT / "tests") as temp:
            fake = Path(temp) / "fake.exe"
            fake.touch()
            adb = Path(temp) / "Android" / "Sdk" / "platform-tools" / "adb.exe"
            adb.parent.mkdir(parents=True)
            adb.touch()
            with (patch.object(helper.shutil, "which", return_value=str(fake)),
                  patch.dict(os.environ, {"LOCALAPPDATA": temp})):
                self.assertEqual(helper.resolve_adb(None), str(adb))
                self.assertIsNone(helper.resolve_adb("adb"))

    @staticmethod
    def adb_run(*responses):
        replies = iter(responses)

        def run(command, *, stdout, stderr, **kwargs):
            response = next(replies)
            if isinstance(response, subprocess.TimeoutExpired):
                raise response
            if isinstance(response, bytes):
                response = subprocess.CompletedProcess(command, 0, response)
            stdout.write(response.stdout or b"")
            stderr.write(response.stderr or b"")
            return subprocess.CompletedProcess(command, response.returncode)

        return run

    @staticmethod
    def png():
        output = io.BytesIO()
        Image.new("RGB", (24, 32), "white").save(output, "PNG")
        return output.getvalue()

    def test_devices_and_errors(self):
        devices = helper.parse_adb_devices(
            "* daemon started successfully *\nList of devices attached\n"
            "192.0.2.3:4000\tdevice product:slate model:My_Pad transport_id:1\n"
            "abc unauthorized\nxyz\toffline\nbad recovery\n")
        self.assertEqual(len(devices), 3)
        self.assertEqual(devices[0]["model"], "My_Pad")
        self.assertEqual(helper.select_device(devices), "192.0.2.3:4000")
        for serial, code in [("xyz", "adb_offline"), ("abc", "adb_unauthorized"), ("missing", "adb_unreachable")]:
            with self.assertRaises(helper.CaptureError) as caught:
                helper.select_device(devices, serial)
            self.assertEqual(caught.exception.result["code"], code)
        with self.assertRaises(helper.CaptureError) as caught:
            helper.select_device(devices + [{"serial": "usb", "state": "device"}])
        self.assertEqual(caught.exception.result["code"], "adb_multiple_devices")

    def test_png_signature_and_decode(self):
        data = io.BytesIO()
        Image.new("RGB", (16, 20), "white").save(data, "PNG")
        self.assertEqual(helper.decode_png(data.getvalue()).size, (16, 20))
        for bad in [b"permission denied", b"\x89PNG\r\n\x1a\nbad"]:
            with self.assertRaises(helper.CaptureError) as caught:
                helper.decode_png(bad)
            self.assertEqual(caught.exception.result["code"], "adb_invalid_png")

    def test_allowlist_and_endpoint(self):
        self.assertTrue(helper.valid_endpoint("pad.local:41233"))
        self.assertTrue(helper.valid_endpoint("192.0.2.8:5555"))
        with patch.object(helper.subprocess, "run") as run:
            for args in [["shell", "ls"], ["connect", "host:5555 & echo"], ["connect", "host:0"],
                         ["connect", "256.2.3.1:4444"], ["connect", "-host:80"], ["connect", "pad:65536"],
                         ["-s", "usb", "shell", "getprop", "ro.serialno", "id"],
                         ["-s", "usb", "shell", "getprop", "ro.product.model"],
                         ["-s", "usb", "shell", "id"], ["-d", "get-serialno", "extra"],
                         ["mdns", "services", "--all"], ["pair", "pad:5555"],
                         ["-s", "bad;id", "exec-out", "screencap", "-p"]]:
                with self.assertRaises(helper.CaptureError):
                    helper.adb_command("adb.exe", args)
            run.assert_not_called()

    def test_connect_targets_endpoint_even_if_usb_device_present(self):
        with (patch.object(helper, "resolve_adb", return_value="adb.exe"),
              patch.object(helper.subprocess, "run") as run):
            cold_start = subprocess.CompletedProcess([], 0, b"usb\tdevice\n",
                b"* daemon not running; starting now at tcp:5037\n* daemon started successfully *\n")
            run.side_effect = self.adb_run(cold_start, b"", b"connected to pad:5555",
                                           b"usb\tdevice\npad:5555\tdevice\n", self.png())
            image, info = helper.capture_adb({"adb_endpoint": "pad:5555"}, {})
            self.assertEqual(info, {"device_serial": "pad:5555"})
            self.assertEqual(image.size, (24, 32))
            self.assertEqual(run.call_args_list[1].args[0], ["adb.exe", "mdns", "services"])
            self.assertEqual(run.call_args_list[2].args[0], ["adb.exe", "connect", "pad:5555"])
            self.assertEqual(run.call_args.args[0], ["adb.exe", "-s", "pad:5555", "exec-out", "screencap", "-p"])
            self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list], [10, 2, 8, 10, 12])
            for call in run.call_args_list:
                self.assertFalse(call.kwargs["shell"])
                self.assertTrue(call.kwargs["close_fds"])
                self.assertNotEqual(call.kwargs["stdout"], subprocess.PIPE)
                self.assertNotEqual(call.kwargs["stderr"], subprocess.PIPE)

    def test_connect_rejects_zero_exit_failure_on_either_stream(self):
        for stdout, stderr in [(b"cannot connect to pad:5555", b""),
                               (b"", b"Unable to connect to pad:5555"),
                               (b"failed to connect to 'pad:5555': Connection refused", b"")]:
            with self.subTest(stdout=stdout, stderr=stderr), patch.object(helper.subprocess, "run") as run:
                run.side_effect = self.adb_run(subprocess.CompletedProcess([], 0, stdout, stderr))
                with self.assertRaises(helper.CaptureError) as caught:
                    helper.adb_command("adb.exe", ["connect", "pad:5555"], timeout=8)
                self.assertEqual(caught.exception.result["code"], "adb_unreachable")
                self.assertIn("pad:5555", caught.exception.result["detail"])

    def test_unreachable_or_missing_endpoint_falls_back_to_single_online_usb(self):
        for reply in [b"cannot connect to pad:5555", b"connected to pad:5555",
                      subprocess.CompletedProcess([], 1, b"", b"connection refused"),
                      subprocess.TimeoutExpired(["adb.exe", "connect", "pad:5555"], 8)]:
            with (self.subTest(reply=reply),
                  patch.object(helper, "resolve_adb", return_value="adb.exe"),
                  patch.object(helper.subprocess, "run") as run):
                run.side_effect = self.adb_run(b"usb\tdevice\n", b"", reply, b"usb\tdevice\n", b"usb\r\n", self.png())
                image, info = helper.capture_adb({"adb_endpoint": "pad:5555"}, {})
                self.assertEqual(image.size, (24, 32))
                self.assertEqual(info, {"device_serial": "usb", "endpoint_fallback": True})
                self.assertEqual(run.call_args_list[-2].args[0], ["adb.exe", "-d", "get-serialno"])
                self.assertEqual(run.call_args.args[0], ["adb.exe", "-s", "usb", "exec-out", "screencap", "-p"])

    def test_endpoint_failure_never_overrides_explicit_serial(self):
        for config, options in [({"adb_serial": "pad:5555"}, {}), ({}, {"device_serial": "pad:5555"})]:
            with (self.subTest(config=config, options=options),
                  patch.object(helper, "resolve_adb", return_value="adb.exe"),
                  patch.object(helper.subprocess, "run") as run):
                run.side_effect = self.adb_run(b"usb\tdevice\n", b"", b"cannot connect to pad:5555", b"usb\tdevice\n")
                with self.assertRaises(helper.CaptureError) as caught:
                    helper.capture_adb({"adb_endpoint": "pad:5555", **config}, options)
                self.assertEqual(caught.exception.result["code"], "adb_unreachable")
                self.assertEqual(run.call_count, 4)

    def test_endpoint_fallback_requires_exactly_one_authorized_device(self):
        for listing, code in [(b"one device\ntwo device\n", "adb_multiple_devices"),
                              (b"usb unauthorized\n", "adb_unauthorized"),
                              (b"pad:5555 offline\n", "adb_offline"),
                              (b"", "adb_unreachable")]:
            with (self.subTest(code=code),
                  patch.object(helper, "resolve_adb", return_value="adb.exe"),
                  patch.object(helper.subprocess, "run") as run):
                run.side_effect = self.adb_run(b"usb device\n", b"", b"unable to connect to pad:5555", listing,
                                               subprocess.CompletedProcess([], 1, b"", b"no USB device"))
                with self.assertRaises(helper.CaptureError) as caught:
                    helper.capture_adb({"adb_endpoint": "pad:5555"}, {})
                self.assertEqual(caught.exception.result["code"], code)
                self.assertEqual(run.call_count, 5 if b" device" in listing else 4)

    def test_mdns_parser_and_status(self):
        listing = (b"List of discovered mdns services\r\n"
                   b"adb-TABLET001\t_adb._tcp.\t192.0.2.20:5555\r\n"
                   b"adb-TABLET001-42   _adb-tls-connect._tcp  pad.local:43210\n"
                   b"adb-TABLET001 _adb-tls-pairing._tcp. 192.0.2.20:43123\n"
                   b"other _adb._tcp [fe80::12]:5555\nbad _adb._tcp a:90000\n"
                   b"other _http._tcp 192.0.2.45:80\n")
        expected = [{"name": "adb-TABLET001", "type": "_adb._tcp", "endpoint": "192.0.2.20:5555"},
                    {"name": "adb-TABLET001-42", "type": helper.TLS_SERVICE, "endpoint": "pad.local:43210"}]
        self.assertEqual(helper.parse_adb_mdns_services(listing.decode()), expected)
        with (patch.object(helper, "resolve_adb", return_value="adb.exe"),
              patch.object(helper, "rustdesk_windows", return_value=[]),
              patch.object(helper.subprocess, "run", side_effect=self.adb_run(b"", listing))):
            adb = helper.status({"inbox_dir": str(ROOT / "tests")})["adb"]
        self.assertEqual(adb["mdns_services"], expected)
        self.assertEqual(adb["unsupported_ipv6"], ["[fe80::12]:5555"])

    def test_migration_verifies_new_ip_without_connecting_stale_endpoint(self):
        config = {"adb_endpoint": "192.0.2.10:5555", "adb_hardware_serial": "TABLET001"}
        with (patch.object(helper, "resolve_adb", return_value="adb.exe"),
              patch.object(helper.subprocess, "run") as run):
            run.side_effect = self.adb_run(
                b"", b"adb-TABLET001 _adb._tcp. 192.0.2.20:5555\r\n", b"connected",
                b"192.0.2.20:5555 device\n", b"TABLET001\r\n", self.png())
            _, diagnostics = helper.capture_adb(config, {})
        address = "192.0.2.20:5555"
        self.assertEqual(diagnostics["discovered_endpoint"], address)
        self.assertEqual(diagnostics["discovered_mdns_service"], "adb-TABLET001")
        self.assertEqual([call.args[0][1:] for call in run.call_args_list], [
            ["devices", "-l"], ["mdns", "services"], ["connect", address], ["devices", "-l"],
            ["-s", address, "shell", "getprop", "ro.serialno"], ["-s", address, "exec-out", "screencap", "-p"]])

    def test_matching_tls_prefix_uses_already_online_instance(self):
        alias = "adb-TABLET001-abcd._adb-tls-connect._tcp"
        with (patch.object(helper, "resolve_adb", return_value="adb.exe"),
              patch.object(helper.subprocess, "run") as run):
            run.side_effect = self.adb_run((alias + " device\n").encode(),
                                           b"adb-TABLET001-abcd _adb-tls-connect._tcp. pad:33445", self.png())
            _, info = helper.capture_adb({"adb_mdns_service": "adb-TABLET001"}, {})
            self.assertEqual(info["device_serial"], alias)
            self.assertEqual(info["discovered_endpoint"], "pad:33445")
            self.assertEqual(run.call_count, 3)

    def test_ambiguous_transports_never_downgrade_to_plaintext(self):
        with (patch.object(helper, "resolve_adb", return_value="adb.exe"),
              patch.object(helper.subprocess, "run") as run):
            run.side_effect = self.adb_run(b"", b"adb-X _adb._tcp pad:5555\nadb-X-a _adb-tls-connect._tcp pad:41000")
            with self.assertRaises(helper.CaptureError) as caught:
                helper.capture_adb({"adb_mdns_service": "adb-X", "adb_endpoint": "old:5555"}, {})
            self.assertEqual(caught.exception.result["code"], "adb_mdns_ambiguous")
            self.assertEqual(len(caught.exception.result["candidates"]), 2)
            self.assertEqual(run.call_count, 2)

    def test_never_adopts_sole_advertisement_or_unrelated_network_transport(self):
        for config in [{}, {"adb_mdns_service": "adb-X"}, {"adb_hardware_serial": "X"}]:
            with (self.subTest(config=config), patch.object(helper, "resolve_adb", return_value="adb.exe"),
                  patch.object(helper.subprocess, "run") as run):
                run.side_effect = self.adb_run(b"other:5555 device", b"adb-XX _adb-tls-connect._tcp other:5555",
                                               subprocess.CompletedProcess([], 1, b"", b"no device"))
                with self.assertRaises(helper.CaptureError):
                    helper.capture_adb(config, {})
                self.assertEqual([call.args[0][1] for call in run.call_args_list], ["devices", "mdns", "-d"])

    def test_online_endpoint_and_usb_both_require_correct_hardware(self):
        with (patch.object(helper, "resolve_adb", return_value="adb.exe"),
              patch.object(helper.subprocess, "run") as run):
            run.side_effect = self.adb_run(b"old:5555 device\nOTHER device", b"STRANGER\n", b"", b"OTHER\n")
            with self.assertRaises(helper.CaptureError) as caught:
                helper.capture_adb({"adb_endpoint": "old:5555", "adb_hardware_serial": "X"}, {})
            self.assertEqual(caught.exception.result["code"], "adb_identity_mismatch")
            self.assertEqual(run.call_count, 4)

    def test_online_pin_and_endpoint_skip_discovery(self):
        for config in [{"adb_endpoint": "pad:5555"}, {"adb_serial": "pad:5555", "adb_endpoint": "other:5555"}]:
            with (patch.object(helper, "resolve_adb", return_value="adb.exe"),
                  patch.object(helper.subprocess, "run") as run):
                run.side_effect = self.adb_run(b"pad:5555 device\nother:5555 device", self.png())
                _, info = helper.capture_adb(config, {})
                self.assertEqual(info, {"device_serial": "pad:5555"})
                self.assertEqual(run.call_count, 2)

    def test_shared_deadline_and_nonfatal_mdns_timeout(self):
        with (patch.object(helper, "resolve_adb", return_value="adb.exe"),
              patch.object(helper.time, "monotonic", side_effect=[1, 2, 4, 5, 6]),
              patch.object(helper.subprocess, "run") as run):
            run.side_effect = self.adb_run(b"", subprocess.TimeoutExpired([], 2), b"ok",
                                           b"pad:5555 device", self.png())
            _, info = helper.capture_adb({"adb_endpoint": "pad:5555"}, {}, deadline=8)
            self.assertEqual(info["mdns_error"], "adb_unreachable")
            self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list], [7, 2, 4, 3, 2])


class PreviewTests(unittest.TestCase):
    def test_noisy_preview_and_capture_fit_strict_serialized_limit(self):
        with tempfile.TemporaryDirectory(dir=ROOT / "tests") as temp:
            folder = Path(temp)
            image = Image.effect_noise((1600, 1400), 100).convert("RGB")
            image.save(folder / "噪点.png")
            original = folder / "original.tmp"
            response = helper.capture({"source": "inbox", "options": {}, "config": {"inbox_dir": temp},
                                       "output_path": str(original), "include_preview": True})
            with Image.open(original) as saved:
                self.assertEqual(saved.size, image.size)
                self.assertEqual(saved.format, "PNG")
            for limit, result in [(280000, response), (32000, helper.preview(
                    {"image_path": str(original), "max_dim": 720, "max_result_bytes": 32000}))]:
                self.assertLess(len(helper.serialize(result)), limit)
                jpeg = base64.b64decode(result["preview_data_url"].split(",")[1], validate=True)
                self.assertEqual(result["bytes"], len(jpeg))
                with Image.open(io.BytesIO(jpeg)) as preview:
                    self.assertEqual(preview.format, "JPEG")
                    self.assertEqual(preview.size, (result["preview_width"], result["preview_height"]))
                    self.assertLessEqual(max(preview.size), 960 if limit == 280000 else 720)


class InboxTests(unittest.TestCase):
    def create_symlink(self, link, target):
        try:
            link.symlink_to(target, target_is_directory=target.is_dir())
        except OSError as exc:
            if getattr(exc, "winerror", None) != 1314:
                raise
            # Windows without Developer Mode may deny symlink creation. Keep the
            # same readable fixture and simulate only the link attribute.
            if target.is_dir():
                shutil.copytree(target, link)
            else:
                shutil.copy2(target, link)
            is_symlink = Path.is_symlink
            check = patch.object(Path, "is_symlink", lambda path: path == link or is_symlink(path))
            check.start()
            self.addCleanup(check.stop)

    def test_inbox_skips_linked_images_even_when_newer(self):
        with tempfile.TemporaryDirectory(dir=ROOT / "tests") as temp:
            inbox = Path(temp) / "inbox"
            inbox.mkdir()
            outside = Path(temp) / "outside.png"
            Image.new("RGB", (30, 40), "red").save(outside)
            self.create_symlink(inbox / "link.png", outside)
            self.assertIsNone(helper.newest_image(inbox))
            with self.assertRaises(helper.CaptureError) as caught:
                helper.capture_inbox(inbox)
            self.assertEqual(caught.exception.result["code"], "inbox_empty")
            page = inbox / "page.png"
            Image.new("RGB", (10, 20), "white").save(page)
            older = time.time() - 60
            os.utime(page, (older, older))
            image, info = helper.capture_inbox(inbox)
            self.assertEqual(info["source_file"], str(page))
            self.assertEqual(image.size, (10, 20))

    def test_inbox_refuses_a_linked_directory(self):
        with tempfile.TemporaryDirectory(dir=ROOT / "tests") as temp:
            outside = Path(temp) / "outside"
            outside.mkdir()
            Image.new("RGB", (30, 40), "red").save(outside / "page.png")
            inbox = Path(temp) / "inbox"
            self.create_symlink(inbox, outside)
            self.assertIsNone(helper.newest_image(inbox))
            with self.assertRaises(helper.CaptureError) as caught:
                helper.capture_inbox(inbox)
            self.assertEqual(caught.exception.result["code"], "inbox_empty")

    def test_newest_image_and_utf8_json_helper(self):
        with tempfile.TemporaryDirectory(dir=ROOT / "tests") as temp:
            folder = Path(temp)
            self.assertIsNone(helper.newest_image(folder))
            old = folder / "z.jpg"
            new = folder / "页码.PNG"
            Image.new("RGB", (15, 20), "red").save(old)
            Image.new("RGB", (200, 100), "white").save(new)
            now = time.time()
            os.utime(old, (now - 200, now - 200))
            os.utime(new, (now - 100, now - 100))
            (folder / "ignore.txt").write_text("ignored", encoding="utf-8")
            out = folder / "out.tmp"
            command = {"action": "capture", "source": "inbox", "config": {"inbox_dir": temp},
                       "options": {}, "output_path": str(out)}
            process = subprocess.run([sys.executable, "-E", "-s", "-B", "-X", "utf8",
                                      str(ROOT / "scripts" / "capture_helper.py")],
                                     input=json.dumps(command, ensure_ascii=False).encode("utf-8"),
                                     capture_output=True, timeout=15, check=True)
            self.assertEqual(process.stderr, b"")
            result = json.loads(process.stdout)
            self.assertTrue(result["ok"])
            self.assertEqual(result["source_file"], str(new))
            self.assertGreaterEqual(result["age_seconds"], 99)
            self.assertTrue(result["source_file_mtime"])
            with Image.open(out) as image:
                self.assertEqual(image.format, "PNG")
                self.assertEqual(image.size, (200, 100))
