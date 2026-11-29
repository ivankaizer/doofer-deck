"""An Online sensor for each deck: on while its board keeps asking."""

from __future__ import annotations

from datetime import timedelta

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.event import async_track_time_interval

from .const import DOMAIN, SIGNAL_DECK, SIGNAL_NEW_DECK
from .store import DeckStore


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    store: DeckStore = entry.runtime_data

    @callback
    def add(serial: str) -> None:
        async_add_entities([DeckOnline(store, serial)])

    for serial in list(store.decks):
        add(serial)
    entry.async_on_unload(async_dispatcher_connect(hass, SIGNAL_NEW_DECK, add))


class DeckOnline(BinarySensorEntity):
    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_device_class = BinarySensorDeviceClass.CONNECTIVITY
    _attr_translation_key = "online"

    def __init__(self, store: DeckStore, serial: str) -> None:
        self.store = store
        self.serial = serial
        self._attr_unique_id = f"{serial}_online"

    @property
    def device_info(self) -> DeviceInfo:
        deck = self.store.decks.get(self.serial, {})
        return DeviceInfo(identifiers={(DOMAIN, self.serial)}, name=deck.get("name"), manufacturer="Elgato", model=deck.get("model"))

    @property
    def is_on(self) -> bool:
        return self.store.online(self.serial)

    @property
    def extra_state_attributes(self) -> dict:
        deck = self.store.decks.get(self.serial, {})
        return {"doofer_deck": self.serial, "layout_version": deck.get("version")}

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(async_dispatcher_connect(self.hass, SIGNAL_DECK.format(self.serial), self.async_write_ha_state))
        self.async_on_remove(async_track_time_interval(self.hass, lambda _now: self.async_write_ha_state(), timedelta(seconds=15)))
