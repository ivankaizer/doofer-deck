"""Tests of the board's program (spec/SPEC-deck-client.md). Run: python -m unittest test_doofer_deck"""

from __future__ import annotations

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

import doofer_deck as dd


class Surface:
    def __init__(self):
        self.keys, self.bar, self.touch, self.brightness = {}, None, None, None

    def set_key(self, i, face):
        self.keys[i] = face

    def set_bar(self, face):
        self.bar = face

    def set_touch(self, rgb):
        self.touch = rgb

    def set_brightness(self, p):
        self.brightness = p


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class FakeApi:
    def __init__(self, results=None):
        self.presses, self.results = [], results or {}

    def press(self, folder, slot, window=None):
        self.presses.append((folder, slot) if window is None else (folder, slot, window))
        r = self.results.get((folder, slot), {"status": "ok", "output": "", "error": ""})
        if isinstance(r, Exception):
            raise r
        return r

    def image(self, path):
        self.images = getattr(self, "images", []) + [path]
        if path.endswith("bad"):
            raise dd.ApiError(404, "gone")
        return PNG


def key(t, label="", **kw):
    return {"type": t, "label": label, "color": kw.pop("color", ""), "icon": kw.pop("icon", ""), "power": kw.pop("power", False),
            "disabled": kw.pop("disabled", None), **kw}


LAYOUT = {
    "deck": {"serial": "S", "name": "Office deck"},
    "root": "root",
    "etag": "e1",
    "folders": {
        "root": {"name": "Home", "keys": {
            "0": key("doofer", "Switch window", color="red", kind="keys"),
            "1": key("doofer", "Shut down", power=True, kind="power"),
            "2": key("folder", "Games", folder="games", icon="folder"),
            "3": key("doofer", "Toggle FPS", disabled="Waiting for approval on the PC"),
            "5": key("action", "Lamp", icon="lightbulb"),
            "9": key("action", "Page two"),
        }},
        "games": {"name": "Games", "keys": {"0": key("back", "Back"), "1": key("doofer", "Steam", kind="open")}},
    },
}


def controller(layout=LAYOUT, api=None, **cfg):
    surface, clock = Surface(), Clock()
    ran = []
    ctl = dd.Controller(dd.Config(**cfg), surface, keys=8, touch=2, clock=clock, spawn=lambda f, *a: ran.append((f, a)))
    ctl.api = api if api is not None else FakeApi()
    ctl.apply(layout)
    ctl.set_problem("")

    def run_spawned():
        while ran:
            f, a = ran.pop(0)
            f(*a)

    return ctl, surface, clock, run_spawned


class Navigation(unittest.TestCase):
    def test_draws_the_root_and_pages(self):
        ctl, s, _, _ = controller()
        self.assertEqual(s.keys[0][0], "Switch window")
        self.assertEqual(s.keys[0][2], "red")
        self.assertEqual(s.keys[1][2], "gold")  # a power key without a colour
        self.assertIsNone(s.keys[4])  # an empty place
        self.assertEqual(s.bar[1], "Home 1/2")  # slot 9 is on page two
        self.assertEqual(s.touch, dd.TOUCH_LIT)
        ctl.press(9)  # right touch point
        self.assertEqual(s.keys[1][0], "Page two")
        self.assertEqual(s.bar[1], "Home 2/2")
        ctl.press(9)  # no third page
        self.assertEqual(ctl.page, 1)
        ctl.press(8)
        self.assertEqual(ctl.page, 0)

    def test_folders_open_and_go_back(self):
        ctl, s, _, run = controller()
        ctl.press(2)
        self.assertEqual(ctl.path, ["root", "games"])
        self.assertEqual(s.keys[0][0], "Back")
        self.assertEqual(s.bar[1], "Home › Games")
        ctl.press(0)  # the back key
        self.assertEqual(ctl.path, ["root"])
        ctl.press(2)
        ctl.press(8)  # the left touch point on a first page goes back too
        self.assertEqual(ctl.path, ["root"])
        ctl.press(8)  # at the root it does nothing
        self.assertEqual(ctl.path, ["root"])
        self.assertEqual(ctl.api.presses, [])  # folders never go to Home Assistant

    def test_a_new_layout_keeps_the_open_folder_if_it_is_still_there(self):
        ctl, s, _, _ = controller()
        ctl.press(2)
        changed = json.loads(json.dumps(LAYOUT))
        changed["folders"]["games"]["keys"]["2"] = key("action", "New")
        ctl.apply(changed)
        self.assertEqual(ctl.path, ["root", "games"])
        self.assertEqual(s.keys[2][0], "New")
        gone = json.loads(json.dumps(LAYOUT))
        del gone["folders"]["games"]
        del gone["folders"]["root"]["keys"]["2"]
        ctl.apply(gone)
        self.assertEqual(ctl.path, ["root"])

    def test_an_empty_layout_says_how_to_set_it_up(self):
        ctl, s, _, _ = controller({"deck": {"name": "Neo"}, "root": "root", "folders": {"root": {"name": "Home", "keys": {}}}})
        self.assertIn("Set me up in Home Assistant", s.bar[2])
        self.assertEqual(s.touch, (0, 0, 0))


class Presses(unittest.TestCase):
    def test_a_press_goes_to_home_assistant_and_shows_the_answer(self):
        api = FakeApi({("root", 0): {"status": "ok", "output": "Pressed alt+tab", "error": ""}})
        ctl, s, _, run = controller(api=api)
        ctl.press(0)
        self.assertEqual(s.keys[0][6], "running")
        run()
        self.assertEqual(api.presses, [("root", 0)])
        self.assertEqual(s.keys[0][6:8], ("ok", "Done"))
        self.assertEqual(s.bar[2], "Switch window: Pressed alt+tab")

    def test_failures_and_unreachable(self):
        api = FakeApi({("root", 5): {"status": "failed", "error": "Service light.toggle not found", "output": ""},
                       ("root", 0): dd.Unreachable("down")})
        ctl, s, _, run = controller(api=api)
        ctl.press(5)
        run()
        self.assertEqual(s.keys[5][6:8], ("failed", "Failed"))
        self.assertEqual(s.bar[2], "Lamp: Service light.toggle not found")
        ctl.press(0)
        run()
        self.assertEqual(s.keys[0][6:8], ("failed", "No HA"))

    def test_a_power_key_asks_twice(self):
        ctl, s, clock, run = controller()
        ctl.press(1)
        self.assertEqual(s.keys[1][6:8], ("armed", "Again?"))
        run()
        self.assertEqual(ctl.api.presses, [])
        clock.t += 1
        ctl.press(1)
        run()
        self.assertEqual(ctl.api.presses, [("root", 1)])
        # Too late for the second press: it asks again.
        clock.t += 10
        ctl.tick()
        ctl.press(1)
        clock.t += dd.ARM_SECONDS + 1
        ctl.press(1)
        self.assertEqual(s.keys[1][6], "armed")

    def test_a_disabled_key_says_why_and_runs_nothing(self):
        ctl, s, _, run = controller()
        self.assertEqual(s.keys[3][5], "Approve on PC")
        ctl.press(3)
        run()
        self.assertEqual(ctl.api.presses, [])
        self.assertEqual(s.bar[2], "Toggle FPS: Waiting for approval on the PC")

    def test_info_answers_on_the_key(self):
        layout = {"root": "root", "folders": {"root": {"name": "Home", "keys": {"0": key("doofer", "CPU", kind="info")}}}}
        ctl, s, _, run = controller(layout, api=FakeApi({("root", 0): {"status": "ok", "output": "52 °C\nmore", "error": ""}}))
        ctl.press(0)
        run()
        self.assertEqual(s.keys[0][7], "52 °C")


class Sleep(unittest.TestCase):
    def test_goes_dark_and_the_first_press_only_wakes(self):
        ctl, s, clock, run = controller(sleep_after=300, brightness=70)
        clock.t += 301
        ctl.tick()
        self.assertTrue(ctl.asleep)
        self.assertEqual(s.brightness, 0)
        ctl.press(0)
        run()
        self.assertFalse(ctl.asleep)
        self.assertEqual(s.brightness, 70)
        self.assertEqual(ctl.api.presses, [])


class FakeLinkApi:
    calls: list = []

    def __init__(self, url, token, serial):
        self.url, self.token, self.serial = url, token, serial
        FakeLinkApi.calls.append(("new", token, serial))

    def register(self, info):
        FakeLinkApi.calls.append(("register", info["model"]))
        return {**LAYOUT, "etag": "e1"}

    def layout(self, etag):
        FakeLinkApi.calls.append(("layout", etag))
        if len([c for c in FakeLinkApi.calls if c[0] == "layout"]) > 1:
            raise dd.ApiError(401, "refused")
        return {**LAYOUT, "etag": "e2"}


class LinkLoop(unittest.TestCase):
    def test_registers_then_long_polls_and_reports_problems(self):
        with TemporaryDirectory() as tmp:
            token = Path(tmp) / "ha_token"
            token.write_text("secret\n", encoding="utf-8")
            cfg = dd.Config(ha_url="http://ha:8123", ha_token_file=str(token))
            ctl, s, _, _ = controller({})
            ctl.api = None
            FakeLinkApi.calls = []
            sleeps = []
            link = dd.Link(cfg, ctl, "S1", {"model": "Stream Deck Neo"}, make_api=FakeLinkApi)

            def sleep(seconds):
                sleeps.append(seconds)
                link.stop.set()
                return True

            link.sleep = sleep
            link.run()
            self.assertEqual(FakeLinkApi.calls[:4], [("new", "secret", "S1"), ("register", "Stream Deck Neo"), ("layout", "e1"), ("layout", "e2")])
            self.assertEqual(ctl.problem, "The Home Assistant token was refused")
            self.assertIsNone(ctl.api)
            self.assertEqual(sleeps, [dd.RETRY_MIN])

    def test_says_what_is_missing_in_the_config(self):
        ctl, s, _, _ = controller({})
        link = dd.Link(dd.Config(ha_url=""), ctl, "S", {})
        link.sleep = lambda _s: link.stop.set()
        link.run()
        self.assertIn("home_assistant: url", ctl.problem)
        with TemporaryDirectory() as tmp:
            link = dd.Link(dd.Config(ha_url="http://ha", ha_token_file=str(Path(tmp) / "none")), ctl, "S", {})
            link.sleep = lambda _s: link.stop.set()
            link.run()
            self.assertIn("No Home Assistant token", ctl.problem)


class Handler(BaseHTTPRequestHandler):
    seen: list = []

    def log_message(self, *a):
        pass

    def _send(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"null")

    def do_POST(self):
        Handler.seen.append(("POST", self.path, self.headers.get("Authorization"), self._body()))
        if self.path.endswith("/press"):
            return self._send(200, {"status": "ok", "output": "done", "error": ""})
        return self._send(200, {**LAYOUT, "etag": "e1"})

    def do_GET(self):
        Handler.seen.append(("GET", self.path, self.headers.get("Authorization"), None))
        if "NOPE" in self.path:
            return self._send(404, {"message": "This deck is not registered."})
        return self._send(200, {**LAYOUT, "etag": "e2"})


class RealApi(unittest.TestCase):
    def test_talks_to_the_integration(self):
        try:
            import requests  # noqa: F401
        except ImportError:
            self.skipTest("requests is not installed")
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{server.server_address[1]}"
            api = dd.Api(url, "tok", "A7BS")
            self.assertEqual(api.register({"model": "Stream Deck Neo"})["etag"], "e1")
            self.assertEqual(api.layout("e1", wait=1)["etag"], "e2")
            self.assertEqual(api.press("root", 3)["output"], "done")
            self.assertEqual(Handler.seen[0][:3], ("POST", "/api/doofer_deck/decks/A7BS", "Bearer tok"))
            self.assertEqual(Handler.seen[1][1], "/api/doofer_deck/decks/A7BS?wait=1&etag=e1")
            self.assertEqual(Handler.seen[2][1:], ("/api/doofer_deck/decks/A7BS/press", "Bearer tok", {"folder": "root", "slot": 3}))
            with self.assertRaises(dd.ApiError) as e:
                dd.Api(url, "tok", "NOPE").layout()
            self.assertEqual(e.exception.status, 404)
        finally:
            server.shutdown()
        with self.assertRaises(dd.Unreachable):
            dd.Api("http://127.0.0.1:9", "tok", "S").register({})


class Bits(unittest.TestCase):
    def test_config(self):
        try:
            import yaml  # noqa: F401
        except ImportError:
            self.skipTest("PyYAML is not installed")
        with TemporaryDirectory() as tmp:
            p = Path(tmp) / "config.yaml"
            p.write_text("home_assistant:\n  url: http://ha:8123/\n  token_file: /x/t\nbrightness: 40\nsleep_after: 0\n", encoding="utf-8")
            cfg = dd.load_config(str(p))
            self.assertEqual((cfg.ha_url, cfg.ha_token_file, cfg.brightness, cfg.sleep_after), ("http://ha:8123", "/x/t", 40, 0))
            p.write_text("brightness: 140\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                dd.load_config(str(p))
        self.assertEqual(dd.load_config("/nonexistent/config.yaml").brightness, 60)

    def test_serials_and_icons(self):
        self.assertEqual(dd.clean_serial("AB12 CD34/EF56GH"), "AB12CD34EF56GH")
        self.assertEqual(dd.clean_serial(""), "deck")
        icons = dd.bundled_icons()
        for name in ("folder", "arrow-left", "lightbulb", "gamepad-2"):
            self.assertIn(name, icons["icons"])
        panel = Path(__file__).parent.parent / "custom_components" / "doofer_deck" / "frontend" / "icons.json"
        if panel.exists():  # the panel and the deck draw the same icons
            self.assertEqual(json.loads(panel.read_text(encoding="utf-8")), json.loads(dd.ICONS_FILE.read_text(encoding="utf-8")))

    def test_renders_every_kind_of_key(self):
        try:
            import PIL  # noqa: F401
        except ImportError:
            self.skipTest("Pillow is not installed")
        ctl, s, _, _ = controller()
        for face in list(s.keys.values()) + [None]:
            img = dd.render_key(face, 96)
            self.assertEqual(img.size, (96, 96))
        self.assertEqual(dd.render_bar(s.bar, 248, 58).size, (248, 58))



def png():
    try:
        from PIL import Image
    except ImportError:
        return b"\x89PNG fake"
    import io

    out = io.BytesIO()
    Image.new("RGBA", (32, 32), (200, 40, 40, 255)).save(out, "PNG")
    return out.getvalue()


PNG = png()
ICON = "/api/doofer/icons/3f9c0a7d1e2b4c58/00000000000000aa"


def window(position, wid=None, title="", image="", disabled=None):
    k = key("window", title or f"Window {position}", icon="app-window", computer="3f9c0a7d1e2b4c58", position=position,
            disabled=disabled)
    if wid:
        k["window"] = {"id": wid, "title": title, "app": "app", "image": image}
    else:
        k["empty"] = True
        k["disabled"] = "No window"
    return k


WINDOWS = {"deck": {"name": "Neo"}, "root": "root", "folders": {"root": {"name": "Home", "keys": {
    "0": key("doofer", "Switch window", kind="keys"),
    "4": window(1, "1001", "notes.txt - Editor", ICON),
    "5": window(2, "2002", "News - Browser", "/api/doofer/icons/3f9c0a7d1e2b4c58/bad"),
    "6": window(3),
}}}}


class Windows(unittest.TestCase):
    def test_window_keys_show_their_windows_and_icons(self):
        ctl, s, _, run = controller(WINDOWS)
        self.assertEqual(s.keys[4][0], "notes.txt - Editor")
        self.assertEqual(s.keys[4][8], b"")  # the icon is on its way
        self.assertIsNone(s.keys[6])  # no window there: an empty place
        run()
        self.assertEqual(s.keys[4][8], PNG)
        self.assertEqual(s.keys[5][8], b"")  # no icon to be had: the plain one
        self.assertEqual(sorted(ctl.api.images), [ICON, "/api/doofer/icons/3f9c0a7d1e2b4c58/bad"])
        ctl.apply(WINDOWS)
        run()
        self.assertEqual(len(ctl.api.images), 2)  # asked once

    def test_a_window_key_brings_the_window_it_shows(self):
        ctl, s, _, run = controller(WINDOWS)
        run()
        ctl.press(6)  # an empty place does nothing
        ctl.press(4)
        self.assertEqual(s.keys[4][6], "running")
        ctl.press(5)  # one window at a time
        run()
        self.assertEqual(ctl.api.presses, [("root", 4, "1001")])
        self.assertEqual(s.keys[4][6:8], ("ok", "In front"))
        self.assertIn("notes.txt - Editor: in front", s.bar[2])
        ctl.press(5)
        run()
        self.assertEqual(ctl.api.presses[-1], ("root", 5, "2002"))

    def test_a_window_that_went_away_says_so(self):
        api = FakeApi({("root", 4): {"status": "failed", "output": "", "error": "That window is no longer open"}})
        ctl, s, _, run = controller(WINDOWS, api=api)
        ctl.press(4)
        run()
        self.assertEqual(s.keys[4][6], "failed")
        self.assertIn("no longer open", s.bar[2])
        self.assertFalse(ctl.switching)

    def test_renders_window_keys(self):
        try:
            import PIL  # noqa: F401
        except ImportError:
            self.skipTest("Pillow is not installed")
        ctl, s, _, run = controller(WINDOWS)
        run()
        img = dd.render_key(s.keys[4], 96)
        self.assertEqual(img.getpixel((25, 25)), (200, 40, 40))  # the window's own icon
        self.assertEqual(dd.render_key(s.keys[5], 72).size, (72, 72))
        self.assertIsNone(dd.picture(b"not a png", 40))


if __name__ == "__main__":
    unittest.main()
