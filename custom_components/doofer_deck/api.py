"""The board's REST API and the editor's websocket commands."""

from __future__ import annotations

from http import HTTPStatus
from typing import Any

from aiohttp import web
import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.components.http import HomeAssistantView
from homeassistant.core import Context, HomeAssistant, callback

from .const import DOMAIN, LONG_POLL, MAX_LABEL, SERIAL_RE
from .layout import from_doofer
from .store import Conflict, DeckStore


def _store(hass: HomeAssistant) -> DeckStore | None:
    return hass.data.get(DOMAIN, {}).get("store")


def _bad(message: str, status: HTTPStatus = HTTPStatus.BAD_REQUEST) -> web.Response:
    return web.json_response({"message": message}, status=status)


class DeckView(HomeAssistantView):
    """GET: the resolved layout (long poll with ?etag=). POST: register."""

    url = "/api/doofer_deck/decks/{serial}"
    name = "api:doofer_deck:deck"

    async def get(self, request: web.Request, serial: str) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        store = _store(hass)
        if store is None:
            return _bad("Doofer Deck is not set up.", HTTPStatus.SERVICE_UNAVAILABLE)
        if serial not in store.decks:
            return _bad("This deck is not registered.", HTTPStatus.NOT_FOUND)
        store.seen(serial)
        try:
            wait = min(float(request.query.get("wait", LONG_POLL)), LONG_POLL)
        except ValueError:
            wait = LONG_POLL
        body = await store.async_wait(serial, request.query.get("etag"), wait)
        store.seen(serial)
        return web.json_response(body)

    async def post(self, request: web.Request, serial: str) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        store = _store(hass)
        if store is None:
            return _bad("Doofer Deck is not set up.", HTTPStatus.SERVICE_UNAVAILABLE)
        if not SERIAL_RE.match(serial):
            return _bad("A deck's serial is 1-64 characters of letters, digits, _ and -.")
        try:
            info = await request.json()
        except ValueError:
            return _bad("Send JSON.")
        if not isinstance(info, dict):
            return _bad("Send a JSON object.")
        clean: dict[str, Any] = {}
        for field, kind in (("model", str), ("client", str), ("keys", int), ("cols", int), ("rows", int), ("touch", int), ("info_bar", bool)):
            if field in info and isinstance(info[field], kind):
                clean[field] = info[field][:64] if kind is str else info[field]
        store.register(hass.data[DOMAIN]["entry_id"], serial, clean)
        return web.json_response(store.resolved(serial))


class PressView(HomeAssistantView):
    """POST {folder, slot}: run that key."""

    url = "/api/doofer_deck/decks/{serial}/press"
    name = "api:doofer_deck:press"

    async def post(self, request: web.Request, serial: str) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        store = _store(hass)
        if store is None or serial not in store.decks:
            return _bad("This deck is not registered.", HTTPStatus.NOT_FOUND)
        try:
            body = await request.json()
            folder, slot = str(body["folder"]), int(body["slot"])
            window = body.get("window")  # a window key: the window the board showed
            if window is not None and not (isinstance(window, str) and window.isdigit() and len(window) <= 20):
                raise ValueError("window")
        except (ValueError, KeyError, TypeError, AttributeError):
            return _bad("Send {folder, slot} (and for a window key, window).")
        store.seen(serial)
        user = request.get("hass_user")
        result = await store.async_press(serial, folder, slot, Context(user_id=user.id if user else None), window)
        return web.json_response(result)


# --- websocket, for the editor ---


def _deck_summary(store: DeckStore, serial: str) -> dict[str, Any]:
    d = store.decks[serial]
    return {
        "serial": serial,
        "name": d.get("name", ""),
        "model": d.get("model", ""),
        "keys": d.get("keys", 8),
        "cols": d.get("cols", 4),
        "rows": d.get("rows", 2),
        "touch": d.get("touch", 0),
        "info_bar": d.get("info_bar", False),
        "online": store.online(serial),
        "version": d["version"],
    }


def _ws_store(hass: HomeAssistant, connection, msg) -> DeckStore | None:
    store = _store(hass)
    if store is None:
        connection.send_error(msg["id"], "not_loaded", "Doofer Deck is not set up.")
        return None
    if "serial" in msg and msg["serial"] not in store.decks:
        connection.send_error(msg["id"], "not_found", f"No deck {msg['serial']}.")
        return None
    return store


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "doofer_deck/decks"})
@callback
def ws_decks(hass: HomeAssistant, connection, msg) -> None:
    if (store := _ws_store(hass, connection, msg)) is None:
        return
    connection.send_result(msg["id"], [_deck_summary(store, s) for s in store.decks])


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "doofer_deck/layout/get", vol.Required("serial"): str})
@callback
def ws_layout_get(hass: HomeAssistant, connection, msg) -> None:
    if (store := _ws_store(hass, connection, msg)) is None:
        return
    d = store.decks[msg["serial"]]
    connection.send_result(msg["id"], {"layout": d["layout"], "version": d["version"], "deck": _deck_summary(store, msg["serial"])})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "doofer_deck/layout/save", vol.Required("serial"): str, vol.Required("layout"): dict, vol.Required("version"): int}
)
@callback
def ws_layout_save(hass: HomeAssistant, connection, msg) -> None:
    if (store := _ws_store(hass, connection, msg)) is None:
        return
    try:
        version = store.save_layout(msg["serial"], msg["layout"], msg["version"])
    except Conflict as err:
        connection.send_error(msg["id"], "conflict", str(err))
        return
    except vol.Invalid as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    connection.send_result(msg["id"], {"version": version})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "doofer_deck/layout/from_doofer", vol.Required("serial"): str, vol.Required("version"): int}
)
@callback
def ws_layout_from_doofer(hass: HomeAssistant, connection, msg) -> None:
    if (store := _ws_store(hass, connection, msg)) is None:
        return
    try:
        version = store.save_layout(msg["serial"], from_doofer(hass), msg["version"])
    except Conflict as err:
        connection.send_error(msg["id"], "conflict", str(err))
        return
    connection.send_result(msg["id"], {"version": version, "layout": store.decks[msg["serial"]]["layout"]})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "doofer_deck/press", vol.Required("serial"): str, vol.Required("folder"): str, vol.Required("slot"): int}
)
@websocket_api.async_response
async def ws_press(hass: HomeAssistant, connection, msg) -> None:
    if (store := _ws_store(hass, connection, msg)) is None:
        return
    result = await store.async_press(msg["serial"], msg["folder"], msg["slot"], connection.context(msg))
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "doofer_deck/deck/update", vol.Required("serial"): str, vol.Required("name"): vol.All(str, vol.Length(min=1, max=MAX_LABEL))}
)
@callback
def ws_deck_update(hass: HomeAssistant, connection, msg) -> None:
    if (store := _ws_store(hass, connection, msg)) is None:
        return
    store.rename(msg["serial"], msg["name"].strip() or msg["name"])
    connection.send_result(msg["id"], _deck_summary(store, msg["serial"]))


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "doofer_deck/deck/remove", vol.Required("serial"): str})
@callback
def ws_deck_remove(hass: HomeAssistant, connection, msg) -> None:
    if (store := _ws_store(hass, connection, msg)) is None:
        return
    store.remove(msg["serial"])
    connection.send_result(msg["id"], None)


@callback
def async_register(hass: HomeAssistant) -> None:
    hass.http.register_view(DeckView())
    hass.http.register_view(PressView())
    for command in (ws_decks, ws_layout_get, ws_layout_save, ws_layout_from_doofer, ws_press, ws_deck_update, ws_deck_remove):
        websocket_api.async_register_command(hass, command)

