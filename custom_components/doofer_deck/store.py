"""The decks, their layouts, and running what a board presses."""

from __future__ import annotations

import asyncio
import copy
import logging
import time
from typing import Any

from homeassistant.core import Context, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import config_validation as cv, device_registry as dr
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.script import Script, async_validate_actions_config
from homeassistant.helpers.storage import Store

from .const import DOMAIN, ONLINE_FOR, PRESS_TIMEOUT, SIGNAL_DECK, SIGNAL_NEW_DECK, STORAGE_KEY, STORAGE_VERSION
from .layout import empty_layout, etag, resolve, switchers, validate, window_at

_LOGGER = logging.getLogger(__name__)

GEOMETRY = ("model", "keys", "cols", "rows", "touch", "info_bar", "client")


class Conflict(HomeAssistantError):
    """The layout changed since it was read."""


class DeckStore:
    """Every deck, kept in HA's storage."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._store: Store = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self.decks: dict[str, dict[str, Any]] = {}
        self._seen: dict[str, float] = {}  # serial -> monotonic time of the last request
        self._changed = asyncio.Event()  # set (and replaced) on any change that may alter a resolved layout

    async def async_load(self) -> None:
        data = await self._store.async_load() or {}
        self.decks = data.get("decks", {})

    def _save(self) -> None:
        self._store.async_delay_save(lambda: {"decks": self.decks}, 1)

    async def async_flush(self) -> None:
        """Write now (a delayed save would be lost on an unload)."""
        await self._store.async_save({"decks": self.decks})

    @callback
    def poke(self) -> None:
        """Something a resolved layout depends on changed: wake long polls."""
        self._changed.set()
        self._changed = asyncio.Event()

    def _announce(self, serial: str) -> None:
        async_dispatcher_send(self.hass, SIGNAL_DECK.format(serial))
        self.poke()

    # --- decks ---

    @callback
    def register(self, entry_id: str, serial: str, info: dict[str, Any]) -> dict[str, Any]:
        new = serial not in self.decks
        deck = self.decks.setdefault(
            serial, {"serial": serial, "name": "", "layout": empty_layout(), "version": 1}
        )
        deck.update({k: info[k] for k in GEOMETRY if k in info})
        if not deck.get("name"):
            deck["name"] = str(info.get("model") or "Stream Deck")
        self.seen(serial)
        dr.async_get(self.hass).async_get_or_create(
            config_entry_id=entry_id,
            identifiers={(DOMAIN, serial)},
            manufacturer="Elgato",
            model=deck.get("model") or "Stream Deck",
            name=deck["name"],
            serial_number=serial,
            sw_version=deck.get("client"),
        )
        self._save()
        if new:
            async_dispatcher_send(self.hass, SIGNAL_NEW_DECK, serial)
        self._announce(serial)
        return deck

    @callback
    def seen(self, serial: str) -> None:
        was = self.online(serial)
        self._seen[serial] = time.monotonic()
        if not was:
            async_dispatcher_send(self.hass, SIGNAL_DECK.format(serial))

    def online(self, serial: str) -> bool:
        t = self._seen.get(serial)
        return t is not None and time.monotonic() - t < ONLINE_FOR

    def get(self, serial: str) -> dict[str, Any]:
        deck = self.decks.get(serial)
        if deck is None:
            raise HomeAssistantError(f"No deck {serial}")
        return deck

    @callback
    def rename(self, serial: str, name: str) -> None:
        deck = self.get(serial)
        deck["name"] = name
        dev = dr.async_get(self.hass).async_get_device(identifiers={(DOMAIN, serial)})
        if dev:
            dr.async_get(self.hass).async_update_device(dev.id, name=name)
        self._save()
        self._announce(serial)

    @callback
    def remove(self, serial: str) -> None:
        self.decks.pop(serial, None)
        self._seen.pop(serial, None)
        dev = dr.async_get(self.hass).async_get_device(identifiers={(DOMAIN, serial)})
        if dev:
            dr.async_get(self.hass).async_remove_device(dev.id)
        self._save()
        self.poke()

    # --- layouts ---

    @callback
    def save_layout(self, serial: str, layout: dict, version: int) -> int:
        deck = self.get(serial)
        if version != deck["version"]:
            raise Conflict(f"The layout changed since it was opened (version {deck['version']}, not {version}).")
        deck["layout"] = validate(copy.deepcopy(layout))
        deck["version"] += 1
        self._save()
        self._announce(serial)
        return deck["version"]

    def resolved(self, serial: str) -> dict[str, Any]:
        deck = self.get(serial)
        body = resolve(self.hass, deck["layout"])
        return {"deck": {"serial": serial, "name": deck["name"]}, **body, "etag": etag(body | {"name": deck["name"]})}

    async def async_wait(self, serial: str, old_etag: str | None, timeout: float) -> dict[str, Any]:
        """The resolved layout once its etag differs from old_etag, or after timeout."""
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        while True:
            current = self.resolved(serial)
            left = end - loop.time()
            if current["etag"] != old_etag or left <= 0:
                return current
            try:
                await asyncio.wait_for(self._changed.wait(), left)
            except TimeoutError:
                return self.resolved(serial)

    # --- presses ---

    async def async_press(
        self, serial: str, folder: str, slot: int | str, context: Context | None = None, window: str | None = None
    ) -> dict[str, Any]:
        deck = self.get(serial)
        key = deck["layout"]["folders"].get(folder, {}).get("keys", {}).get(str(slot))
        if key is None:
            return _result("failed", error="There is no such key (the layout changed?).")
        if key["type"] in ("folder", "back"):
            return _result("ok")  # the board opens folders itself
        if key["type"] == "doofer":
            return await self._press_doofer(key, context)
        if key["type"] == "window":
            return await self._press_window(key, window, context)
        return await self._press_actions(key, deck, context)

    async def _press_doofer(self, key: dict, context: Context | None) -> dict[str, Any]:
        if not self.hass.services.has_service("doofer", "run"):
            return _result("failed", error="Doofer is not set up in Home Assistant.")
        data: dict[str, Any] = {"computer": key["computer"], "action": key["action"]}
        if key.get("params"):
            data["params"] = key["params"]
        try:
            run = await self.hass.services.async_call(
                "doofer", "run", data, blocking=True, return_response=True, context=context
            )
        except HomeAssistantError as err:
            return _result("failed", error=str(err))
        run = run or {}
        status = "ok" if run.get("status") == "ok" else "failed"
        return _result(status, output=run.get("output") or "", error=run.get("error") or "")

    async def _press_window(self, key: dict, window: str | None, context: Context | None) -> dict[str, Any]:
        """Bring a window to the front: the one the board showed (window), if
        it is still in the list, else the one at the key's place now."""
        switcher = switchers(self.hass).get(key["computer"])
        if switcher is None:
            return _result("failed", error="This PC has no window switcher in Doofer.")
        if switcher.get("state") != "approved":
            return _result("failed", error="The window switcher waits for approval on the PC.")
        listed = [w for w in switcher.get("windows") or [] if isinstance(w, dict)]
        if window:
            if not any(str(w.get("id")) == window for w in listed):
                return _result("failed", error="That window is no longer in the Alt-Tab list.")
            wid = window
        else:
            w = window_at(switcher, key["position"])
            if w is None:
                return _result("failed", error="There is no window at this place.")
            wid = str(w["id"])
        return await self._press_doofer(
            {"computer": key["computer"], "action": switcher.get("key", ""), "params": {"window": wid}}, context
        )

    async def _press_actions(self, key: dict, deck: dict, context: Context | None) -> dict[str, Any]:
        try:
            sequence = await async_validate_actions_config(self.hass, cv.SCRIPT_SCHEMA(key["actions"]))
            script = Script(self.hass, sequence, f"Doofer Deck {deck['name']}", DOMAIN, max_runs=4)
            await asyncio.wait_for(script.async_run(context=context), PRESS_TIMEOUT)
        except TimeoutError:
            return _result("failed", error="It took too long.")
        except Exception as err:  # noqa: BLE001 - every failure goes back to the deck
            _LOGGER.info("Deck %s: key failed: %s", deck["serial"], err)
            return _result("failed", error=str(err) or type(err).__name__)
        return _result("ok")


def _result(status: str, output: str = "", error: str = "") -> dict[str, Any]:
    return {"status": status, "output": output, "error": error}
