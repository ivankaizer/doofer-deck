#!/usr/bin/env python3
"""Doofer Deck: a Stream Deck on a small Linux board, as a remote for Home Assistant.

Home Assistant is the brain. The Doofer Deck integration keeps this deck's
layout (made in its panel in HA's sidebar): folders of keys, each with a
label, colour and icon. This program registers the deck, draws the layout
it gets, opens folders and goes back by itself, and sends every other
press to Home Assistant, which runs it (an HA action, or a Doofer action on
a PC) and answers. It never sees what a key does.

On a Stream Deck Neo: 8 keys, an info bar and two touch points. The touch
points page through a folder longer than the deck; on its first page the
left one goes back up. The info bar shows where you are and the last answer.

Hardware, fonts and the SVG renderer are imported only where they are used,
so the logic can be tested anywhere (test_doofer_deck.py).
"""

from __future__ import annotations

import argparse
import functools
import io
import json
import logging
import os
import re
import signal
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

log = logging.getLogger("doofer-deck")

VERSION = "0.2.0"
DEFAULT_CONFIG = "~/.config/doofer-deck/config.yaml"

ARM_SECONDS = 4.0  # a power key waits this long for its second press
PRESS_WAIT = 40  # how long a press may take before the deck gives up, seconds
LONG_POLL = 25  # Home Assistant holds a layout request this long
RETRY_MIN, RETRY_MAX = 2.0, 30.0
MAX_IMAGE = 256 * 1024  # a window's icon, bytes
MAX_IMAGES = 64  # window icons kept

PALETTE = {
    "red": "#ff8a8e",
    "orange": "#ffa860",
    "yellow": "#f5cf5e",
    "green": "#5fd39b",
    "teal": "#4fd1d9",
    "blue": "#8fbbf5",
    "purple": "#c4a1f5",
    "pink": "#f58fc9",
    "gold": "#e8c876",
    "gray": "#8b98a5",
}
# A Doofer key without a colour of its own: the colour of its kind.
KIND_COLORS = {"keys": "red", "volume": "blue", "open": "green", "info": "yellow", "script": "purple"}
TYPE_COLORS = {"folder": "teal", "back": "gray"}
INK = "#e7edf2"
MUTED = "#8b98a5"
KEY_BG = "#1f2d3a"
HATCH = "#1a2733"
POWER_BG = "#2a2616"
POWER_HI = "#353019"
GOLD_LINE = "#6a5d2e"
WARN = "#f0c15c"
RUN_BG, RUN_INK = "#172b45", "#8fbbf5"
OK_BG, OK_INK = "#12382a", "#5fd39b"
BAD_BG, BAD_INK = "#3d1c1e", "#ff9a9d"
SCREEN = "#0f171f"
EMPTY_LINE = "#1c2935"
TERM_INK = "#b9f3cf"
TOUCH_LIT = (36, 70, 130)  # the touch points glow when there is somewhere to go

# What the deck says on a key that can't run now (Home Assistant says why).
SHORT = {
    "Waiting for approval on the PC": "Approve on PC",
    "Not ready on the PC": "Not ready",
    "PC is offline": "Offline",
    "Needs a value": "Needs value",
    "Missing action": "Missing",
    "No window switcher": "No switcher",
}


# --- config ---


@dataclass
class Config:
    ha_url: str = ""
    ha_token_file: str = "~/.config/doofer-deck/ha_token"
    brightness: int = 60
    # Seconds without a press before the deck goes dark (0: never). The
    # press that wakes it only wakes it.
    sleep_after: int = 300


def load_config(path: str) -> Config:
    p = Path(os.path.expanduser(path))
    raw: dict = {}
    if p.exists():
        import yaml

        raw = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    cfg = Config()
    ha = raw.get("home_assistant") or {}
    cfg.ha_url = str(ha.get("url", "")).rstrip("/")
    cfg.ha_token_file = str(ha.get("token_file", cfg.ha_token_file))
    cfg.brightness = int(raw.get("brightness", cfg.brightness))
    cfg.sleep_after = int(raw.get("sleep_after", cfg.sleep_after) or 0)
    if not 0 <= cfg.brightness <= 100:
        raise ValueError("brightness is 0 to 100")
    if cfg.sleep_after < 0:
        raise ValueError("sleep_after is seconds, 0 for never")
    return cfg


def read_secret(path: str) -> str:
    try:
        return Path(os.path.expanduser(path)).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def clean_serial(serial: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "", serial or "")[:64] or "deck"


# --- the layout ---


@dataclass
class Key:
    """A key as Home Assistant resolved it."""

    folder: str  # the folder it is in
    slot: int
    type: str  # action, doofer, folder, back, window
    label: str = ""
    color: str = ""
    icon: str = ""
    kind: str = ""  # a Doofer action's kind
    power: bool = False
    disabled: Optional[str] = None
    target: str = ""  # the folder a folder key opens
    window: str = ""  # a window key: the id of the window it shows now
    image: str = ""  # its icon, a path on Home Assistant
    empty: bool = False  # a window key with no window at its place

    @property
    def id(self) -> str:
        return f"{self.folder}/{self.slot}"

    @property
    def accent(self) -> str:
        return self.color or ("gold" if self.power else TYPE_COLORS.get(self.type) or KIND_COLORS.get(self.kind, ""))


def keys_of(resolved: dict, folder: str) -> dict[int, Key]:
    f = (resolved.get("folders") or {}).get(folder) or {}
    out = {}
    for slot, k in (f.get("keys") or {}).items():
        try:
            n = int(slot)
        except ValueError:
            continue
        w = k.get("window") if isinstance(k.get("window"), dict) else {}
        out[n] = Key(
            folder=folder,
            slot=n,
            type=str(k.get("type", "")),
            label=str(k.get("label") or ""),
            color=str(k.get("color") or ""),
            icon=str(k.get("icon") or ""),
            kind=str(k.get("kind") or ""),
            power=bool(k.get("power")),
            disabled=k.get("disabled") or None,
            target=str(k.get("folder") or ""),
            window=str(w.get("id") or ""),
            image=str(w.get("image") or ""),
            empty=bool(k.get("empty")),
        )
    return out


# --- Home Assistant ---


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


class Unreachable(Exception):
    pass


ICONS_FILE = Path(__file__).with_name("icons.json")


@functools.lru_cache(maxsize=1)
def bundled_icons() -> dict:
    """The built-in icons (Lucide, ISC: LICENSE-lucide), as strokes for
    <svg viewBox="0 0 24 24">; the same set as the panel in Home Assistant."""
    try:
        data = json.loads(ICONS_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"icons": {}, "kinds": {}}
    return {"icons": data.get("icons") or {}, "kinds": data.get("kinds") or {}}


class Api:
    """The Doofer Deck integration's API for boards."""

    def __init__(self, url: str, token: str, serial: str):
        import requests

        self._requests = requests
        self.url = url
        self.base = f"{url}/api/doofer_deck/decks/{serial}"
        self.session = requests.Session()
        self.session.headers["Authorization"] = f"Bearer {token}"
        self.session.headers["User-Agent"] = f"doofer-deck/{VERSION}"

    def _do(self, method: str, url: str, body: Any = None, timeout: float = 15, params: Optional[dict] = None) -> Any:
        try:
            r = self.session.request(method, url, json=body, timeout=timeout, params=params)
        except self._requests.RequestException as e:
            raise Unreachable(str(e)) from e
        try:
            data = r.json()
        except ValueError:
            data = {}
        if r.status_code >= 400:
            message = data.get("message") if isinstance(data, dict) else ""
            if r.status_code == 404 and not message:
                message = "Doofer Deck is not set up in Home Assistant"
            raise ApiError(r.status_code, message or f"Home Assistant: HTTP {r.status_code}")
        return data

    def register(self, info: dict) -> dict:
        return self._do("POST", self.base, info)

    def layout(self, etag: str = "", wait: float = LONG_POLL) -> dict:
        params = {"wait": str(wait)}
        if etag:
            params["etag"] = etag
        return self._do("GET", self.base, timeout=wait + 15, params=params)

    def press(self, folder: str, slot: int, window: str = "") -> dict:
        body: dict = {"folder": folder, "slot": slot}
        if window:  # the window the key showed: the PC brings that one, or none
            body["window"] = window
        return self._do("POST", f"{self.base}/press", body, timeout=PRESS_WAIT)

    def image(self, path: str) -> bytes:
        """A window's icon (a PNG) from Home Assistant; only its own paths."""
        if not path.startswith("/api/"):
            raise ApiError(400, "not a Home Assistant path")
        try:
            r = self.session.get(self.url + path, timeout=10)
        except self._requests.RequestException as e:
            raise Unreachable(str(e)) from e
        if r.status_code >= 400:
            raise ApiError(r.status_code, f"Home Assistant: HTTP {r.status_code}")
        if len(r.content) > MAX_IMAGE:
            raise ApiError(413, "image too big")
        return r.content


# --- the controller: presses, navigation, and what to draw ---

NOT_DRAWN = object()  # a place on the deck that was never drawn (None is an empty key)


@dataclass
class Flash:
    """A key's state for a while: armed, running, ok, failed, note."""

    state: str
    text: str = ""
    until: float = 0.0  # 0: until changed


@dataclass
class Message:
    text: str
    until: float


def first_line(s: str, limit: int = 60) -> str:
    for line in (s or "").splitlines():
        if line.strip():
            line = line.strip()
            return line if len(line) <= limit else line[: limit - 1] + "…"
    return ""


class Controller:
    """Everything but the hardware. surface draws (set_key, set_bar,
    set_touch, set_brightness); api talks to Home Assistant. Presses come
    from the deck's reader thread, presses run on threads of their own, the
    rest from the main loop: state changes hold the lock."""

    def __init__(self, cfg: Config, surface, keys: int = 8, touch: int = 2, clock: Callable[[], float] = time.monotonic,
                 spawn: Optional[Callable] = None):
        self.cfg, self.surface, self.clock = cfg, surface, clock
        self.keys, self.touch = keys, touch
        self.spawn = spawn or (lambda f, *a: threading.Thread(target=f, args=a, daemon=True).start())
        self.api: Optional[Api] = None
        self.lock = threading.RLock()
        self.layout: dict = {}
        self.path: list[str] = []  # folders from the root to the open one
        self.page = 0
        self.flash: dict[str, Flash] = {}
        self.message: Optional[Message] = None
        self.problem = "Connecting to Home Assistant…"
        self.icons = bundled_icons()
        self.drawn: dict[Any, Any] = {}
        self.last_press = clock()
        self.asleep = False
        self.switching = False  # a window is being brought to the front: one at a time
        self.images: dict[str, bytes] = {}  # window icons by path (b"": none to be had)
        self.fetching: set[str] = set()

    # --- the layout ---

    def apply(self, resolved: dict) -> None:
        """A layout from Home Assistant; stay where we were if it is still there."""
        with self.lock:
            self.layout = resolved or {}
            folders = self.layout.get("folders") or {}
            root = self.layout.get("root") or "root"
            path = [f for f in self.path if f in folders]
            if not path or path[0] != root:
                path = [root]
            self.path = path
            self.page = min(self.page, self.pages() - 1)
            self.redraw()

    @property
    def folder(self) -> str:
        return self.path[-1] if self.path else (self.layout.get("root") or "root")

    def folder_keys(self) -> dict[int, Key]:
        return keys_of(self.layout, self.folder)

    def pages(self) -> int:
        slots = self.folder_keys()
        return max(slots) // self.keys + 1 if slots else 1

    def screen(self) -> list[Optional[Key]]:
        """The keys on the deck now, place by place."""
        slots = self.folder_keys()
        first = self.page * self.keys
        return [slots.get(first + i) for i in range(self.keys)]

    def can_go_back(self) -> bool:
        return len(self.path) > 1

    def set_problem(self, text: str) -> None:
        with self.lock:
            if text != self.problem:
                self.problem = text
                self.redraw()

    # --- presses ---

    def press(self, index: int) -> None:
        with self.lock:
            now = self.clock()
            self.last_press = now
            if self.asleep:  # a press in the dark only wakes the deck
                return self.wake_up()
            if index >= self.keys:  # a touch point
                return self.turn(-1 if index == self.keys else +1)
            k = self.screen()[index] if index < self.keys else None
            if k is None:
                return
            if k.type == "folder":
                return self.open(k.target)
            if k.type == "back":
                return self.back()
            if k.empty:  # a window key with no window at its place
                return
            f = self.flash.get(k.id)
            if f and f.state == "running":
                return
            if k.type == "window" and self.switching:
                return
            if k.disabled:
                return self.note(k, SHORT.get(k.disabled, "Can't run"), f"{k.label}: {k.disabled}", now)
            if self.api is None:
                return self.note(k, "No HA", self.problem or "Home Assistant is not set up", now)
            if k.power and not (f and f.state == "armed" and now < f.until):
                self.flash[k.id] = Flash("armed", "Again?", now + ARM_SECONDS)
                self.say(f"Press again: {k.label}", now, ARM_SECONDS)
                return self.redraw()
            self.flash[k.id] = Flash("running")
            if k.type == "window":
                self.switching = True
            self.redraw()
        self.spawn(self.run, k)

    def open(self, folder: str) -> None:
        if folder in (self.layout.get("folders") or {}):
            self.path.append(folder)
            self.page = 0
            self.redraw()

    def back(self) -> None:
        if self.can_go_back():
            self.path.pop()
            self.page = 0
            self.redraw()

    def turn(self, step: int) -> None:
        if step < 0 and self.page == 0:
            return self.back()
        self.page = max(0, min(self.page + step, self.pages() - 1))
        self.redraw()

    def note(self, k: Key, text: str, message: str, now: float, state: str = "note") -> None:
        self.flash[k.id] = Flash(state, text, now + 3)
        self.say(message, now, 8)
        self.redraw()

    def say(self, text: str, now: float, seconds: float) -> None:
        self.message = Message(text, now + seconds)

    # --- runs (on a thread) ---

    def run(self, k: Key) -> None:
        try:
            if k.type == "window":
                result = self.api.press(k.folder, k.slot, k.window)
            else:
                result = self.api.press(k.folder, k.slot)
            state, key_text, said = self.outcome(k, result)
        except ApiError as e:
            state, key_text, said = "failed", "Failed", f"{k.label}: {e.message}"
        except Unreachable:
            state, key_text, said = "failed", "No HA", "Home Assistant is unreachable"
        except Exception as e:  # a press must never leave a key spinning
            log.exception("press %s", k.id)
            state, key_text, said = "failed", "Failed", f"{k.label}: {e}"
        self.finish(k, state, key_text, said)

    @staticmethod
    def outcome(k: Key, result: dict) -> tuple[str, str, str]:
        if result.get("status") == "ok":
            if k.type == "window":
                return "ok", "In front", f"{k.label}: in front"
            out = first_line(result.get("output", ""))
            if out and k.kind == "info":
                return "ok", first_line(out, 14), f"{k.label}: {out}"
            return "ok", "Done", f"{k.label}: {out}" if out else f"{k.label}: done"
        why = first_line(result.get("error", "")) or first_line(result.get("output", "")) or "failed"
        return "failed", "Failed", f"{k.label}: {why}"

    def finish(self, k: Key, state: str, key_text: str, said: str) -> None:
        with self.lock:
            now = self.clock()
            self.flash[k.id] = Flash(state, key_text, now + (6 if state == "failed" else 4))
            if k.type == "window":
                self.switching = False
            if said:
                self.say(said, now, 10)
            log.info("%s %s: %s", k.id, state, said)
            self.redraw()

    # --- time passing ---

    def tick(self) -> None:
        with self.lock:
            now = self.clock()
            for key, f in list(self.flash.items()):
                if f.until and now >= f.until:
                    del self.flash[key]
            if self.message and now >= self.message.until:
                self.message = None
            self.redraw()
            busy = any(f.state in ("running", "armed") for f in self.flash.values())
            if self.cfg.sleep_after and not self.asleep and not busy and now - self.last_press >= self.cfg.sleep_after:
                self.go_to_sleep()

    def go_to_sleep(self) -> None:
        log.info("asleep after %d s without a press", self.cfg.sleep_after)
        self.asleep = True
        self.surface.set_brightness(0)
        self.surface.set_touch((0, 0, 0))

    def wake_up(self) -> None:
        log.info("awake")
        self.asleep = False
        self.surface.set_brightness(int(self.cfg.brightness))
        self.surface.set_touch(self.drawn.get("touch", (0, 0, 0)))

    # --- drawing ---

    def key_face(self, k: Optional[Key]) -> Optional[tuple]:
        """Everything a key's image depends on: drawn again only when it changes."""
        if k is None or k.empty:  # a window key with no window looks like an empty place
            return None
        f = self.flash.get(k.id)
        icons = self.icons
        icon = icons["icons"].get(k.icon) or icons["kinds"].get(k.icon or k.kind, "")
        return (k.label, k.type, k.accent, icon, k.power, SHORT.get(k.disabled or "", k.disabled or ""),
                f.state if f else "", f.text if f else "", self.picture(k.image))

    def picture(self, path: str) -> bytes:
        """A window's icon if we have it; asks for it once if not."""
        if not path:
            return b""
        if path in self.images:
            return self.images[path]
        if path not in self.fetching and self.api is not None:
            self.fetching.add(path)
            self.spawn(self.fetch, self.api, path)
        return b""

    def fetch(self, api: Api, path: str) -> None:
        """On a thread: one icon from Home Assistant, then draw it."""
        try:
            data = api.image(path)
            if not data.startswith(b"\x89PNG"):
                data = b""
        except Unreachable:  # asked again once Home Assistant is back
            with self.lock:
                self.fetching.discard(path)
            return
        except Exception as e:  # none to be had: the key keeps its plain icon
            log.debug("icon %s: %s", path, e)
            data = b""
        with self.lock:
            self.fetching.discard(path)
            self.images[path] = data
            while len(self.images) > MAX_IMAGES:
                del self.images[next(iter(self.images))]
            self.redraw()

    def where(self) -> str:
        names = [((self.layout.get("folders") or {}).get(f) or {}).get("name", f) for f in self.path]
        label = " › ".join(names[-2:]) if names else ""
        pages = self.pages()
        return f"{label} {self.page + 1}/{pages}" if pages > 1 else label

    def bar_face(self) -> tuple:
        msg = self.message.text if self.message else ""
        deck = (self.layout.get("deck") or {}).get("name", "")
        empty = bool(self.layout) and not any((f.get("keys") or {}) for f in (self.layout.get("folders") or {}).values())
        hint = "Set me up in Home Assistant: Doofer Deck in the sidebar" if empty else ""
        return (deck, self.where(), msg or hint, self.problem)

    def touch_lit(self) -> tuple:
        somewhere = self.pages() > 1 or self.can_go_back()
        return TOUCH_LIT if somewhere and self.touch else (0, 0, 0)

    def redraw(self) -> None:
        for i, k in enumerate(self.screen()):
            face = self.key_face(k)
            if self.drawn.get(i, NOT_DRAWN) != face:
                self.drawn[i] = face
                self.surface.set_key(i, face)
        face = self.bar_face()
        if self.drawn.get("bar") != face:
            self.drawn["bar"] = face
            self.surface.set_bar(face)
        lit = self.touch_lit()
        if self.drawn.get("touch") != lit:
            self.drawn["touch"] = lit
            if not self.asleep:  # dark while asleep; wake_up lights them
                self.surface.set_touch(lit)


# --- talking to Home Assistant (a thread) ---


class Link:
    """Registers the deck, then keeps its layout current with long polls,
    and gives the controller an Api to press with. Starts over when the
    token file changes."""

    def __init__(self, cfg: Config, ctl: Controller, serial: str, info: dict, make_api: Callable = Api,
                 sleep: Optional[Callable[[float], bool]] = None):
        self.cfg, self.ctl, self.serial, self.info = cfg, ctl, serial, info
        self.make_api = make_api
        self.stop = threading.Event()
        self.sleep = sleep or self.stop.wait

    def run(self) -> None:
        backoff, token, api, etag = RETRY_MIN, None, None, ""
        while not self.stop.is_set():
            t = read_secret(self.cfg.ha_token_file)
            if t != token:  # a new token: start over with it
                token, api, etag = t, None, ""
                self.ctl.api = None
            if not self.cfg.ha_url:
                self.ctl.set_problem("No Home Assistant: set home_assistant: url in the config")
                self.sleep(10)
                continue
            if not token:
                self.ctl.set_problem(f"No Home Assistant token: put one in {self.cfg.ha_token_file}")
                self.sleep(10)
                continue
            try:
                if api is None:
                    api = self.make_api(self.cfg.ha_url, token, self.serial)
                    resolved = api.register(self.info)
                    self.ctl.api = api
                else:
                    resolved = api.layout(etag)
                etag = resolved.get("etag", "")
                self.ctl.apply(resolved)
                self.ctl.set_problem("")
                backoff = RETRY_MIN
            except Unreachable:
                self.ctl.set_problem("Home Assistant is unreachable")
                api = None
            except ApiError as e:
                if e.status == 401:
                    self.ctl.set_problem("The Home Assistant token was refused")
                elif e.status == 404:
                    self.ctl.set_problem("Add the Doofer Deck integration in Home Assistant")
                else:
                    self.ctl.set_problem(f"Home Assistant: {e.message}")
                api = None
            if api is None:
                self.ctl.api = None
                self.sleep(backoff)
                backoff = min(backoff * 2, RETRY_MAX)


# --- images ---


@functools.lru_cache(maxsize=None)
def font(size: int, bold: bool = False, mono: bool = False):
    from PIL import ImageFont

    names = ["DejaVuSansMono-Bold.ttf" if bold else "DejaVuSansMono.ttf"] if mono else \
        ["DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"]
    for d in ("/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/dejavu", str(Path(__file__).parent / "fonts")):
        for n in names:
            try:
                return ImageFont.truetype(os.path.join(d, n), size)
            except OSError:
                pass
    return ImageFont.load_default()


def plain(text: str, fnt) -> str:
    """Text the font can draw. Without DejaVu, Pillow's own bitmap font knows
    only Latin-1, and anything else would raise."""
    if hasattr(fnt, "path"):  # a TrueType font
        return text
    text = text.replace("…", "...").replace("›", ">")
    return text.encode("latin-1", "replace").decode("latin-1")


@functools.lru_cache(maxsize=256)
def glyph(body: str, color: str, size: int):
    """An icon (24x24 strokes), or None without an SVG renderer."""
    if not body:
        return None
    try:
        import cairosvg
    except ImportError:
        return None
    from PIL import Image

    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="{size}" height="{size}" '
           f'fill="none" stroke="{color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">{body}</svg>')
    png = cairosvg.svg2png(bytestring=svg.encode("utf-8"))
    return Image.open(io.BytesIO(png)).convert("RGBA")


@functools.lru_cache(maxsize=64)
def picture(png: bytes, size: int):
    """A window's icon (a PNG), or None if it isn't one."""
    from PIL import Image

    try:
        img = Image.open(io.BytesIO(png))
        img.load()
    except Exception:
        return None
    img = img.convert("RGBA")
    if img.size != (size, size):
        img = img.resize((size, size), Image.LANCZOS)
    return img


def fit(draw, text: str, fnt, width: int, lines: int) -> list[str]:
    """Words onto at most this many lines; what doesn't fit ends in an ellipsis."""

    ellipsis = plain("…", fnt)

    def wide(s: str) -> float:
        return draw.textlength(s, font=fnt)

    def clip(s: str) -> str:
        if wide(s) <= width:
            return s
        while s and wide(s + ellipsis) > width:
            s = s[:-1]
        return s.rstrip() + ellipsis

    words, out = plain(text, fnt).split(), []
    while words and len(out) < lines:
        line = words.pop(0)
        while words and wide(line + " " + words[0]) <= width:
            line += " " + words.pop(0)
        out.append(line)
    if words:  # more than fits: the last line runs over, and is clipped
        out[-1] += " " + " ".join(words)
    return [clip(line) for line in out]


def blend(color: str, toward: str, amount: float) -> str:
    a = [int(color[i : i + 2], 16) for i in (1, 3, 5)]
    b = [int(toward[i : i + 2], 16) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(x + (y - x) * amount):02x}" for x, y in zip(a, b))


def render_key(face: Optional[tuple], size: int = 96):
    from PIL import Image, ImageDraw

    img = Image.new("RGB", (size, size), "black")
    d = ImageDraw.Draw(img)
    if face is None:  # an empty place: a dark outline, so the deck looks on
        d.rounded_rectangle((6, 6, size - 7, size - 7), radius=12, outline=EMPTY_LINE, width=2)
        return img
    label, ktype, color, icon, power, disabled, state, text, image = face
    accent = PALETTE.get(color, INK)
    bg = POWER_BG if power else KEY_BG
    ink = INK
    bg = {"armed": POWER_HI, "running": RUN_BG, "ok": OK_BG, "failed": BAD_BG}.get(state, bg)
    d.rectangle((0, 0, size, size), fill=bg)
    if disabled and not state:
        for x in range(-size, size, 12):  # hatched: it can't run now
            d.line((x, size, x + size, 0), fill=HATCH, width=5)
    if power:  # dashed gold border
        for i in range(0, size, 10):
            for box in ((i, 1, i + 5, 1), (i, size - 2, i + 5, size - 2), (1, i, 1, i + 5), (size - 2, i, size - 2, i + 5)):
                d.line(box, fill=GOLD_LINE, width=2)
    if disabled and not state:
        accent, ink = blend(accent, bg, 0.55), blend(INK, bg, 0.45)
    g = (picture(image, 40) if image else None) or glyph(icon, accent, 34)
    if g is not None:
        img.paste(g, (9, 9), g)
    if ktype == "folder":  # a folder: a tab in the top right corner
        d.polygon(((size - 30, 14), (size - 22, 10), (size - 10, 10), (size - 10, 14)), fill=accent)
    elif not power and (color or ktype != "window"):  # the colour bar in the top right corner
        d.rounded_rectangle((size - 30, 10, size - 10, 14), radius=2, fill=accent)
    if state:
        note_ink = {"armed": PALETTE["gold"], "running": RUN_INK, "ok": OK_INK, "failed": BAD_INK}.get(state, WARN)
        label_text = text or {"running": "Running…"}.get(state, "")
        fnt = font(14, True)
        lines = fit(d, label_text, fnt, size - 14, 2)
        y = size - 10 - 17 * len(lines)
        for line in lines:
            d.text((8, y), line, font=fnt, fill=note_ink)
            y += 17
        return img
    fnt = font(13, True)
    lines = fit(d, label, fnt, size - 14, 2)
    y = size - 9 - 16 * len(lines) - (13 if disabled else 0)
    for line in lines:
        d.text((8, y), line, font=fnt, fill=ink)
        y += 16
    if disabled:
        d.text((8, y + 1), plain(disabled, font(10)), font=font(10), fill=WARN)
    return img


def render_bar(face: tuple, width: int = 248, height: int = 58):
    from PIL import Image, ImageDraw

    deck, where, msg, problem = face
    img = Image.new("RGB", (width, height), SCREEN)
    d = ImageDraw.Draw(img)
    fnt = font(14, True)
    top = fit(d, where or deck or "Doofer Deck", fnt, width - 16, 1)
    d.text((8, 5), top[0] if top else "", font=fnt, fill=INK)
    line = problem or msg
    ink = BAD_INK if problem else TERM_INK
    small = font(12, mono=True)
    for i, text in enumerate(fit(d, line, small, width - 14, 2)):
        d.text((8, 25 + i * 15), text, font=small, fill=ink)
    return img


# --- the hardware ---


class DeckSurface:
    def __init__(self, deck):
        from StreamDeck.ImageHelpers import PILHelper

        self.deck, self.helper = deck, PILHelper
        w, _ = deck.key_image_format()["size"]
        self.key_size = w
        self.keys = deck.key_count()
        self.has_screen = deck.is_visual() and hasattr(deck, "screen_image_format") and bool(deck.screen_image_format()["size"][0])
        self.touch = deck.touch_key_count() if hasattr(deck, "touch_key_count") else 0

    def set_key(self, i: int, face) -> None:
        image = self.helper.to_native_key_format(self.deck, render_key(face, self.key_size))
        with self.deck:
            self.deck.set_key_image(i, image)

    def set_bar(self, face) -> None:
        if not self.has_screen:
            return
        w, h = self.deck.screen_image_format()["size"]
        image = self.helper.to_native_screen_format(self.deck, render_bar(face, w, h))
        with self.deck:
            self.deck.set_screen_image(image)

    def set_brightness(self, percent: int) -> None:
        with self.deck:
            self.deck.set_brightness(percent)

    def set_touch(self, rgb) -> None:
        for i in range(self.touch):
            try:
                with self.deck:
                    self.deck.set_key_color(self.keys + i, *rgb)
            except Exception as e:  # not every firmware lights them
                log.debug("touch colour: %s", e)
                return


def deck_info(deck, surface) -> dict:
    """What Home Assistant learns about this deck when it registers."""
    rows, cols = deck.key_layout() if hasattr(deck, "key_layout") else (1, deck.key_count())
    return {
        "model": deck.deck_type(),
        "keys": deck.key_count(),
        "cols": cols,
        "rows": rows,
        "touch": surface.touch,
        "info_bar": surface.has_screen,
        "client": VERSION,
    }


def open_deck():
    from StreamDeck.DeviceManager import DeviceManager

    decks = [d for d in DeviceManager().enumerate() if d.is_visual()]
    if not decks:
        return None
    deck = decks[0]
    deck.open()
    deck.reset()
    log.info("%s, serial %s, firmware %s, %d keys + %d touch",
             deck.deck_type(), deck.get_serial_number(), deck.get_firmware_version(),
             deck.key_count(), deck.touch_key_count() if hasattr(deck, "touch_key_count") else 0)
    return deck


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--config", default=DEFAULT_CONFIG)
    ap.add_argument("-v", "--verbose", action="store_true")
    ap.add_argument("--version", action="version", version=VERSION)
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(levelname)s %(message)s")
    logging.getLogger("urllib3").setLevel(logging.WARNING)
    logging.getLogger("PIL").setLevel(logging.WARNING)
    cfg = load_config(args.config)

    deck = open_deck()
    if deck is None:
        log.error("no Stream Deck found (is it plugged in, and is the udev rule in place?)")
        return 1
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    link = None
    try:
        deck.set_brightness(int(cfg.brightness))
        surface = DeckSurface(deck)
        ctl = Controller(cfg, surface, keys=surface.keys, touch=surface.touch)
        ctl.redraw()

        def on_key(_deck, key, pressed):
            if pressed:
                log.debug("key %d", key)
                try:
                    ctl.press(key)
                except Exception:
                    log.exception("press %d", key)

        deck.set_key_callback(on_key)
        link = Link(cfg, ctl, clean_serial(deck.get_serial_number()), deck_info(deck, surface))
        threading.Thread(target=link.run, daemon=True).start()
        while not stop.is_set():
            if not deck.connected():
                log.error("the Stream Deck went away")
                return 1
            ctl.tick()
            stop.wait(0.25)
        return 0
    finally:
        if link:
            link.stop.set()
        try:
            with deck:
                deck.reset()
            deck.close()
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main())
