"""Doofer Deck: Stream Decks on small boards as remotes for Home Assistant,
laid out in Home Assistant's UI (spec/SPEC-deck-store.md)."""

from __future__ import annotations

from pathlib import Path

from homeassistant.components import frontend, panel_custom
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EVENT_STATE_CHANGED, Platform
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType
from homeassistant.loader import async_get_integration

from . import api
from .const import DOMAIN, PANEL_ELEMENT, PANEL_URL, STATIC_URL
from .store import DeckStore

PLATFORMS = [Platform.BINARY_SENSOR]
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Routes and files that last as long as Home Assistant runs."""
    hass.data.setdefault(DOMAIN, {})
    api.async_register(hass)
    await hass.http.async_register_static_paths(
        [StaticPathConfig(STATIC_URL, str(Path(__file__).parent / "frontend"), cache_headers=False)]
    )
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    store = DeckStore(hass)
    await store.async_load()
    hass.data[DOMAIN].update(store=store, entry_id=entry.entry_id)
    entry.runtime_data = store

    @callback
    def doofer_changed(event: Event) -> None:
        # An approval or a PC going offline changes what a deck shows.
        new, old = event.data.get("new_state"), event.data.get("old_state")
        if any(s is not None and s.attributes.get("doofer_computer") for s in (new, old)):
            store.poke()

    entry.async_on_unload(hass.bus.async_listen(EVENT_STATE_CHANGED, doofer_changed))
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    if "frontend" in hass.config.components:
        await _async_register_panel(hass)
    return True


async def _async_register_panel(hass: HomeAssistant) -> None:
    version = (await async_get_integration(hass, DOMAIN)).version
    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL,
        webcomponent_name=PANEL_ELEMENT,
        sidebar_title="Doofer Deck",
        sidebar_icon="mdi:keyboard-variant",
        module_url=f"{STATIC_URL}/doofer-deck-panel.js?v={version}",
        require_admin=True,
        config={"static": STATIC_URL},
    )


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if "frontend" in hass.config.components:
        frontend.async_remove_panel(hass, PANEL_URL)
    store: DeckStore = entry.runtime_data
    await store.async_flush()
    store.poke()
    hass.data[DOMAIN].pop("store", None)
    return ok
