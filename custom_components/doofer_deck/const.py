"""Constants of the Doofer Deck integration."""

from __future__ import annotations

import re

DOMAIN = "doofer_deck"
STORAGE_KEY = "doofer_deck"
STORAGE_VERSION = 1

SERIAL_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
FOLDER_RE = re.compile(r"^[a-z0-9_]{1,32}$")
ROOT = "root"

MAX_FOLDERS = 64
MAX_SLOTS = 64
MAX_LABEL = 32

COLORS = ("red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gold", "gray")
KEY_TYPES = ("action", "doofer", "folder", "back", "window")
# A window key shows the window at this place of a PC's Alt-Tab list
# (Doofer's window switcher lists the first 8).
MAX_WINDOW_POSITION = 8

# A board that asked within this long is online.
ONLINE_FOR = 60.0
# How long a long poll waits for a change.
LONG_POLL = 25.0
# How long a press may take.
PRESS_TIMEOUT = 30.0

SIGNAL_DECK = "doofer_deck_deck_{}"  # .format(serial): the deck changed
SIGNAL_NEW_DECK = "doofer_deck_new_deck"

STATIC_URL = "/doofer_deck_static"
PANEL_URL = "doofer-deck"
PANEL_ELEMENT = "doofer-deck-panel"
