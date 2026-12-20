"""Layouts: their shape, what the board draws from one, and one made from
Doofer's actions."""

from __future__ import annotations

import hashlib
import json
from typing import Any

import voluptuous as vol

from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv

from .const import COLORS, FOLDER_RE, KEY_TYPES, MAX_FOLDERS, MAX_LABEL, MAX_SLOTS, MAX_WINDOW_POSITION, ROOT


def _folder_id(value: Any) -> str:
    value = cv.string(value)
    if not FOLDER_RE.match(value):
        raise vol.Invalid(f"folder id {value!r} must be 1-32 characters of a-z, 0-9 and _")
    return value


def _slot(value: Any) -> str:
    try:
        n = int(value)
    except (TypeError, ValueError) as err:
        raise vol.Invalid(f"slot {value!r} is not a number") from err
    if not 0 <= n < MAX_SLOTS or str(n) != str(value):
        raise vol.Invalid(f"slot {value!r} must be 0 to {MAX_SLOTS - 1}")
    return str(n)


def _actions(value: Any) -> list:
    """An action sequence as a script has it. Checked with HA's script
    schema, but kept as written: the checked form holds templates and
    durations that don't go back to JSON."""
    if isinstance(value, dict):
        value = [value]
    if not isinstance(value, list) or not value:
        raise vol.Invalid("actions must be a list of at least one action")
    try:
        json.dumps(value)
    except (TypeError, ValueError) as err:
        raise vol.Invalid("actions must be plain JSON") from err
    cv.SCRIPT_SCHEMA(value)
    return value


LOOK = {
    vol.Optional("label"): vol.All(cv.string, vol.Length(max=MAX_LABEL)),
    vol.Optional("color"): vol.Any("", vol.In(COLORS)),
    vol.Optional("icon"): vol.All(cv.string, vol.Length(max=64)),
}

KEY_SCHEMAS = {
    "action": vol.Schema({vol.Required("type"): "action", vol.Required("actions"): _actions, **LOOK}),
    "doofer": vol.Schema(
        {
            vol.Required("type"): "doofer",
            vol.Required("computer"): vol.All(cv.string, vol.Match(r"^[0-9a-f]{16}$")),
            vol.Required("action"): vol.All(cv.string, vol.Match(r"^[a-z0-9_]{1,64}$")),
            vol.Optional("params"): {cv.string: vol.Any(int, float, cv.string)},
            **LOOK,
        }
    ),
    "folder": vol.Schema({vol.Required("type"): "folder", vol.Required("folder"): _folder_id, **LOOK}),
    "back": vol.Schema({vol.Required("type"): "back", **LOOK}),
    # The window at a place of a PC's Alt-Tab list (Doofer's window switcher).
    "window": vol.Schema(
        {
            vol.Required("type"): "window",
            vol.Required("computer"): vol.All(cv.string, vol.Match(r"^[0-9a-f]{16}$")),
            vol.Required("position"): vol.All(vol.Coerce(int), vol.Range(min=1, max=MAX_WINDOW_POSITION)),
            **LOOK,
        }
    ),
}


def _key(value: Any) -> dict:
    if not isinstance(value, dict) or value.get("type") not in KEY_TYPES:
        raise vol.Invalid(f"a key's type must be one of {', '.join(KEY_TYPES)}")
    return KEY_SCHEMAS[value["type"]](value)


FOLDER_SCHEMA = vol.Schema(
    {
        vol.Required("name"): vol.All(cv.string, vol.Length(min=1, max=MAX_LABEL)),
        vol.Optional("keys", default={}): vol.Schema({_slot: _key}),
    }
)


def validate(layout: Any) -> dict:
    """The layout as stored, or vol.Invalid saying what is wrong."""
    shape = vol.Schema(
        {
            vol.Optional("root", default=ROOT): _folder_id,
            vol.Required("folders"): vol.All(vol.Schema({_folder_id: FOLDER_SCHEMA}), vol.Length(min=1, max=MAX_FOLDERS)),
        }
    )
    out = shape(layout)
    if out["root"] not in out["folders"]:
        raise vol.Invalid(f"the root folder {out['root']!r} is not among the folders")
    for fid, folder in out["folders"].items():
        for slot, key in folder["keys"].items():
            if key["type"] == "folder":
                if key["folder"] not in out["folders"]:
                    raise vol.Invalid(f"key {slot} of {fid!r} opens folder {key['folder']!r}, which is not there")
                if key["folder"] == out["root"]:
                    raise vol.Invalid(f"key {slot} of {fid!r} opens the root folder; use a back key")
    return out


def empty_layout() -> dict:
    return {"root": ROOT, "folders": {ROOT: {"name": "Home", "keys": {}}}}


# --- what the board draws ---


def _doofer_states(hass: HomeAssistant) -> tuple[dict, dict]:
    """Doofer's buttons by (computer, key), and whether each PC is online."""
    buttons: dict[tuple[str, str], dict] = {}
    online: dict[str, bool] = {}
    for state in hass.states.async_all(("button", "binary_sensor")):
        cid = state.attributes.get("doofer_computer")
        if not cid:
            continue
        if state.domain == "button" and state.attributes.get("key"):
            buttons[(cid, state.attributes["key"])] = {**state.attributes, "_state": state.state}
        elif state.domain == "binary_sensor":
            online[cid] = state.state == "on"
    return buttons, online


def switchers(hass: HomeAssistant) -> dict[str, dict]:
    """Doofer's window switchers by computer: the sensor's attributes (its
    action key, approval state and the Alt-Tab list)."""
    out: dict[str, dict] = {}
    for state in hass.states.async_all("sensor"):
        a = state.attributes
        if a.get("doofer_windows") and a.get("doofer_computer"):
            out[a["doofer_computer"]] = {**a, "_state": state.state}
    return out


def window_at(switcher: dict | None, position: int) -> dict | None:
    """The window at a place (1 = the one in front) of a switcher's list."""
    windows = (switcher or {}).get("windows") or []
    if switcher is None or switcher.get("state") != "approved" or not 1 <= position <= len(windows):
        return None
    w = windows[position - 1]
    return w if isinstance(w, dict) and w.get("id") else None


def _resolve_window(key: dict, out: dict, switcher: dict | None, online: dict) -> dict:
    out["position"] = key["position"]
    out["icon"] = out["icon"] or "app-window"
    if switcher is None:
        out["label"] = out["label"] or f"Window {key['position']}"
        out["disabled"] = "No window switcher"
        return out
    if switcher.get("state") != "approved":
        out["label"] = out["label"] or f"Window {key['position']}"
        out["disabled"] = "Waiting for approval on the PC" if switcher.get("state") == "pending" else "Not ready on the PC"
        return out
    if not online.get(key["computer"], False) or switcher.get("_state") == "unavailable":
        out["label"] = out["label"] or f"Window {key['position']}"
        out["disabled"] = "PC is offline"
        return out
    w = window_at(switcher, key["position"])
    if w is None:  # fewer windows than places: an empty key
        out["label"], out["empty"], out["disabled"] = "", True, "No window"
        return out
    out["label"] = str(w.get("title") or "")[:200]
    out["window"] = {
        "id": str(w["id"]),
        "title": str(w.get("title") or ""),
        "app": str(w.get("app") or ""),
        "image": str(w.get("icon") or ""),  # an /api path; the board reads it with its token
    }
    return out


def _resolve_key(key: dict, buttons: dict, online: dict, windows: dict | None = None) -> dict:
    out: dict[str, Any] = {
        "type": key["type"],
        "label": key.get("label", ""),
        "color": key.get("color", ""),
        "icon": key.get("icon", ""),
        "power": False,
        "disabled": None,
    }
    if key["type"] == "folder":
        out["folder"] = key["folder"]
        out["icon"] = out["icon"] or "folder"
    elif key["type"] == "back":
        out["label"] = out["label"] or "Back"
        out["icon"] = out["icon"] or "arrow-left"
    elif key["type"] == "doofer":
        b = buttons.get((key["computer"], key["action"]))
        if b is None:
            out["label"] = out["label"] or key["action"]
            out["disabled"] = "Missing action"
            return out
        out["label"] = out["label"] or b.get("action_name") or key["action"]
        out["kind"] = b.get("kind") or ""
        out["power"] = bool(b.get("power"))
        if b.get("state") != "approved":
            out["disabled"] = "Waiting for approval on the PC" if b.get("state") == "pending" else "Not ready on the PC"
        elif not online.get(key["computer"], False):
            out["disabled"] = "PC is offline"
        elif b.get("needs_values") and not key.get("params"):
            out["disabled"] = "Needs a value"
    elif key["type"] == "window":
        return _resolve_window(key, out, (windows or {}).get(key["computer"]), online)
    return out


def resolve(hass: HomeAssistant, layout: dict) -> dict:
    """What the board draws: every key's look and whether it can run now."""
    buttons, online = _doofer_states(hass)
    windows = switchers(hass)
    folders = {
        fid: {
            "name": f["name"],
            "keys": {
                slot: _resolve_key(k, buttons, online, windows) for slot, k in sorted(f["keys"].items(), key=lambda kv: int(kv[0]))
            },
        }
        for fid, f in layout["folders"].items()
    }
    return {"root": layout["root"], "folders": folders}


def etag(resolved: dict) -> str:
    return hashlib.sha256(json.dumps(resolved, sort_keys=True).encode()).hexdigest()[:16]


# --- from Doofer ---


def from_doofer(hass: HomeAssistant) -> dict:
    """A layout of every Doofer action, in Doofer's order, with its look."""
    buttons, _ = _doofer_states(hass)
    # A window switcher's button can't be pressed alone: its windows are keys of their own.
    buttons = {k: v for k, v in buttons.items() if v.get("kind") != "windows"}
    items = sorted(
        buttons.items(),
        key=lambda kv: (kv[0][0], int(((kv[1].get("look") or {}).get("position")) or 0), kv[0][1]),
    )
    keys: dict[str, dict] = {}
    for i, ((cid, key), attrs) in enumerate(items[:MAX_SLOTS]):
        look = attrs.get("look") or {}
        k: dict[str, Any] = {"type": "doofer", "computer": cid, "action": key}
        if look.get("color") in COLORS:
            k["color"] = look["color"]
        if look.get("icon"):
            k["icon"] = str(look["icon"])[:64]
        keys[str(i)] = k
    layout = empty_layout()
    layout["folders"][ROOT]["keys"] = keys
    return validate(layout)
