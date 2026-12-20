"""Tests of deck-store (spec/SPEC-deck-store.md)."""

from __future__ import annotations

import asyncio

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_mock_service

from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse
from homeassistant.helpers import device_registry as dr, entity_registry as er
from homeassistant.setup import async_setup_component

from custom_components.doofer_deck.const import DOMAIN

SERIAL = "AB12CD34EF56GH"
PC = "3f9c0a7d1e2b4c58"
NEO = {"model": "Stream Deck Neo", "keys": 8, "cols": 4, "rows": 2, "touch": 2, "info_bar": True, "client": "0.1.0"}


async def setup(hass: HomeAssistant) -> MockConfigEntry:
    entry = MockConfigEntry(domain=DOMAIN, unique_id=DOMAIN, title="Doofer Deck", data={})
    entry.add_to_hass(hass)
    assert await async_setup_component(hass, DOMAIN, {})
    await hass.async_block_till_done()
    return entry


@pytest.fixture
async def client(hass: HomeAssistant, hass_client):
    await setup(hass)
    return await hass_client()


async def register(client, serial=SERIAL, info=NEO):
    r = await client.post(f"/api/doofer_deck/decks/{serial}", json=info)
    assert r.status == 200, await r.text()
    return await r.json()


def doofer_pc(hass: HomeAssistant, state="approved", online=True, needs=False):
    """Doofer's entities as its integration publishes them."""
    hass.states.async_set("binary_sensor.office_pc_online", "on" if online else "off", {"doofer_computer": PC})
    for i, (key, name, kind, color) in enumerate(
        (("switch_window", "Switch window", "keys", "red"), ("shut_down", "Shut down", "power", None), ("volume", "Set Volume", "volume", "blue"))
    ):
        hass.states.async_set(
            f"button.office_pc_{key}",
            "unknown",
            {
                "doofer_computer": PC,
                "key": key,
                "action_name": name,
                "kind": kind,
                "power": kind == "power",
                "state": state,
                "needs_values": needs and kind == "volume",
                "look": {**({"color": color} if color else {}), "position": i},
            },
        )


def layout(keys, folders=None):
    return {"root": "root", "folders": {"root": {"name": "Home", "keys": keys}, **(folders or {})}}


async def ws(hass_ws_client, hass, msg):
    c = await hass_ws_client(hass)
    await c.send_json_auto_id(msg)
    return await c.receive_json()


async def test_register_makes_a_device_and_an_online_sensor(hass: HomeAssistant, client) -> None:
    body = await register(client)
    assert body["deck"] == {"serial": SERIAL, "name": "Stream Deck Neo"}
    assert body["folders"] == {"root": {"name": "Home", "keys": {}}} and body["etag"]
    await hass.async_block_till_done()
    dev = dr.async_get(hass).async_get_device(identifiers={(DOMAIN, SERIAL)})
    assert dev and dev.model == "Stream Deck Neo" and dev.manufacturer == "Elgato" and dev.serial_number == SERIAL
    eid = er.async_get(hass).async_get_entity_id("binary_sensor", DOMAIN, f"{SERIAL}_online")
    assert eid and hass.states.get(eid).state == "on"
    r = await client.get("/api/doofer_deck/decks/NOPE")
    assert r.status == 404
    r = await client.post("/api/doofer_deck/decks/bad serial!", json=NEO)
    assert r.status in (400, 404)


async def test_the_api_needs_a_token(hass: HomeAssistant, hass_client_no_auth) -> None:
    await setup(hass)
    anon = await hass_client_no_auth()
    assert (await anon.post(f"/api/doofer_deck/decks/{SERIAL}", json=NEO)).status == 401
    assert (await anon.get(f"/api/doofer_deck/decks/{SERIAL}")).status == 401


async def test_save_checks_the_shape_and_the_version(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    good = layout(
        {"0": {"type": "folder", "folder": "games", "label": "Games", "color": "purple"}},
        {"games": {"name": "Games", "keys": {"0": {"type": "back"}, "1": {"type": "action", "actions": [{"action": "light.toggle", "target": {"entity_id": "light.desk"}}]}}}},
    )
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": good, "version": 1})
    assert r["success"] and r["result"]["version"] == 2
    stale = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": good, "version": 1})
    assert not stale["success"] and stale["error"]["code"] == "conflict"
    for bad in (
        layout({"0": {"type": "folder", "folder": "nowhere"}}),
        layout({"0": {"type": "action", "label": "x", "color": "chartreuse", "actions": [{"action": "light.toggle"}]}}),
        layout({"99": {"type": "back"}}),
        layout({"0": {"type": "action", "actions": [{"nonsense": 1}]}}),
        layout({"0": {"type": "doofer", "computer": "not-an-id", "action": "x"}}),
        {"root": "home", "folders": {"root": {"name": "Home"}}},
    ):
        r = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": bad, "version": 2})
        assert not r["success"] and r["error"]["code"] == "invalid", bad
    got = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/get", "serial": SERIAL})
    assert got["result"]["version"] == 2 and got["result"]["layout"]["folders"]["games"]["keys"]["0"] == {"type": "back"}


async def test_the_board_sees_what_to_draw(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    doofer_pc(hass, state="pending")
    keys = {
        "0": {"type": "doofer", "computer": PC, "action": "switch_window", "color": "red"},
        "1": {"type": "doofer", "computer": PC, "action": "shut_down"},
        "2": {"type": "doofer", "computer": PC, "action": "gone"},
        "3": {"type": "folder", "folder": "more"},
        "5": {"type": "action", "label": "Lamp", "icon": "lightbulb", "actions": [{"action": "light.toggle"}]},
    }
    await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout(keys, {"more": {"name": "More", "keys": {"0": {"type": "back"}}}}), "version": 1})
    body = await (await client.get(f"/api/doofer_deck/decks/{SERIAL}?wait=0")).json()
    k = body["folders"]["root"]["keys"]
    assert k["0"]["label"] == "Switch window" and k["0"]["color"] == "red" and k["0"]["disabled"] == "Waiting for approval on the PC"
    assert k["1"]["power"] is True
    assert k["2"]["disabled"] == "Missing action"
    assert k["3"] == {"type": "folder", "folder": "more", "label": "", "color": "", "icon": "folder", "power": False, "disabled": None}
    assert k["5"]["label"] == "Lamp" and k["5"]["disabled"] is None and "actions" not in k["5"]
    assert body["folders"]["more"]["keys"]["0"]["label"] == "Back"
    doofer_pc(hass, state="approved", online=False)
    body = await (await client.get(f"/api/doofer_deck/decks/{SERIAL}?wait=0")).json()
    assert body["folders"]["root"]["keys"]["0"]["disabled"] == "PC is offline"
    doofer_pc(hass, state="approved", online=True)
    body = await (await client.get(f"/api/doofer_deck/decks/{SERIAL}?wait=0")).json()
    assert body["folders"]["root"]["keys"]["0"]["disabled"] is None


async def test_long_poll_waits_and_wakes(hass: HomeAssistant, client, hass_ws_client) -> None:
    first = await register(client)
    # Nothing changed: it waits the whole (short) time and answers the same.
    same = await (await client.get(f"/api/doofer_deck/decks/{SERIAL}?etag={first['etag']}&wait=0.2")).json()
    assert same["etag"] == first["etag"]
    # A save wakes a waiting board.
    poll = asyncio.ensure_future(client.get(f"/api/doofer_deck/decks/{SERIAL}?etag={first['etag']}&wait=10"))
    await asyncio.sleep(0.1)
    assert not poll.done()
    await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout({"0": {"type": "back"}}), "version": 1})
    body = await (await asyncio.wait_for(poll, 5)).json()
    assert body["etag"] != first["etag"] and "0" in body["folders"]["root"]["keys"]
    # So does Doofer approving an action the deck shows.
    doofer_pc(hass, state="pending")
    await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout({"0": {"type": "doofer", "computer": PC, "action": "switch_window"}}), "version": 2})
    now = await (await client.get(f"/api/doofer_deck/decks/{SERIAL}?wait=0")).json()
    poll = asyncio.ensure_future(client.get(f"/api/doofer_deck/decks/{SERIAL}?etag={now['etag']}&wait=10"))
    await asyncio.sleep(0.1)
    doofer_pc(hass, state="approved")
    body = await (await asyncio.wait_for(poll, 5)).json()
    assert body["folders"]["root"]["keys"]["0"]["disabled"] is None


async def test_presses_run_actions_and_doofer(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    toggles = async_mock_service(hass, "light", "toggle")
    runs: list[ServiceCall] = []

    async def doofer_run(call: ServiceCall):
        runs.append(call)
        if call.data["action"] == "shut_down":
            return {"status": "failed", "error": "This action is waiting for approval on the PC.", "output": ""}
        return {"status": "ok", "output": "Pressed alt+tab", "error": ""}

    hass.services.async_register("doofer", "run", doofer_run, supports_response=SupportsResponse.OPTIONAL)
    keys = {
        "0": {"type": "action", "actions": [{"action": "light.toggle", "target": {"entity_id": "light.desk"}}]},
        "1": {"type": "action", "actions": [{"action": "nothing.here"}]},
        "2": {"type": "doofer", "computer": PC, "action": "switch_window"},
        "3": {"type": "doofer", "computer": PC, "action": "shut_down"},
        "4": {"type": "doofer", "computer": PC, "action": "volume", "params": {"level": 30}},
    }
    await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout(keys), "version": 1})

    async def press(slot, folder="root"):
        r = await client.post(f"/api/doofer_deck/decks/{SERIAL}/press", json={"folder": folder, "slot": slot})
        assert r.status == 200
        return await r.json()

    assert (await press(0))["status"] == "ok" and toggles[0].data["entity_id"] == ["light.desk"]
    failed = await press(1)
    assert failed["status"] == "failed" and failed["error"]
    assert await press(2) == {"status": "ok", "output": "Pressed alt+tab", "error": ""}
    assert (await press(3))["error"] == "This action is waiting for approval on the PC."
    await press(4)
    assert runs[-1].data == {"computer": PC, "action": "volume", "params": {"level": 30}}
    assert (await press(7))["status"] == "failed"  # an empty place
    # The editor can try a key too.
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/press", "serial": SERIAL, "folder": "root", "slot": 2})
    assert r["result"]["status"] == "ok"


async def test_a_layout_from_doofer(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    doofer_pc(hass)
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/from_doofer", "serial": SERIAL, "version": 1})
    keys = r["result"]["layout"]["folders"]["root"]["keys"]
    assert [(s, k["action"], k.get("color")) for s, k in keys.items()] == [
        ("0", "switch_window", "red"),
        ("1", "shut_down", None),
        ("2", "volume", "blue"),
    ]


async def test_decks_rename_and_remove(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/decks"})
    assert r["result"][0]["serial"] == SERIAL and r["result"][0]["online"] is True and r["result"][0]["keys"] == 8
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/deck/update", "serial": SERIAL, "name": "Office deck"})
    assert r["result"]["name"] == "Office deck"
    assert dr.async_get(hass).async_get_device(identifiers={(DOMAIN, SERIAL)}).name == "Office deck"
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/deck/remove", "serial": SERIAL})
    assert r["success"]
    assert dr.async_get(hass).async_get_device(identifiers={(DOMAIN, SERIAL)}) is None
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/get", "serial": SERIAL})
    assert r["error"]["code"] == "not_found"


async def test_layouts_survive_a_restart(hass: HomeAssistant, client, hass_ws_client, hass_storage) -> None:
    await register(client)
    await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout({"0": {"type": "back"}}), "version": 1})
    entry = hass.config_entries.async_entries(DOMAIN)[0]
    await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/get", "serial": SERIAL})
    assert r["result"]["version"] == 2 and r["result"]["layout"]["folders"]["root"]["keys"] == {"0": {"type": "back"}}



def doofer_windows(hass: HomeAssistant, windows, state="approved"):
    """Doofer's window switcher sensor for PC."""
    hass.states.async_set(
        "sensor.office_pc_windows",
        str(len(windows)),
        {"doofer_computer": PC, "doofer_windows": True, "key": "windows", "state": state, "computer_name": "Office PC",
         "windows": windows},
    )


WINDOWS = [
    {"id": "1001", "title": "notes.txt - Editor", "app": "notepad", "icon": f"/api/doofer/icons/{PC}/00000000000000aa"},
    {"id": "2002", "title": "News - Browser", "app": "brave", "icon": None},
]


async def test_window_keys(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    doofer_pc(hass)
    keys = {str(4 + i): {"type": "window", "computer": PC, "position": i + 1} for i in range(4)}
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout(keys), "version": 1})
    assert r["success"], r
    bad = {"0": {"type": "window", "computer": PC, "position": 9}}
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout(bad), "version": 2})
    assert not r["success"]

    async def keys_now():
        return (await (await client.get(f"/api/doofer_deck/decks/{SERIAL}?wait=0")).json())["folders"]["root"]["keys"]

    k = await keys_now()
    assert k["4"]["disabled"] == "No window switcher" and k["4"]["label"] == "Window 1"
    doofer_windows(hass, [], state="pending")
    assert (await keys_now())["4"]["disabled"] == "Waiting for approval on the PC"

    doofer_windows(hass, WINDOWS)
    k = await keys_now()
    assert k["4"]["label"] == "notes.txt - Editor" and k["4"]["disabled"] is None and k["4"]["position"] == 1
    assert k["4"]["window"] == {"id": "1001", "title": "notes.txt - Editor", "app": "notepad",
                                "image": f"/api/doofer/icons/{PC}/00000000000000aa"}
    assert k["5"]["window"]["image"] == ""
    assert k["6"]["empty"] is True and k["6"]["disabled"] == "No window" and "window" not in k["6"]

    doofer_pc(hass, online=False)
    assert (await keys_now())["4"]["disabled"] == "PC is offline"


async def test_the_window_list_wakes_the_board(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    doofer_pc(hass)
    doofer_windows(hass, WINDOWS)
    keys = {"4": {"type": "window", "computer": PC, "position": 1}}
    await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout(keys), "version": 1})
    now = await (await client.get(f"/api/doofer_deck/decks/{SERIAL}?wait=0")).json()
    poll = asyncio.ensure_future(client.get(f"/api/doofer_deck/decks/{SERIAL}?etag={now['etag']}&wait=10"))
    await asyncio.sleep(0.1)
    doofer_windows(hass, list(reversed(WINDOWS)))  # another window came to the front
    body = await (await asyncio.wait_for(poll, 5)).json()
    assert body["folders"]["root"]["keys"]["4"]["window"]["id"] == "2002"


async def test_a_window_key_brings_its_window_to_the_front(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    doofer_pc(hass)
    doofer_windows(hass, WINDOWS)
    runs: list[ServiceCall] = []

    async def doofer_run(call: ServiceCall):
        runs.append(call)
        return {"status": "ok", "output": "In front", "error": ""}

    hass.services.async_register("doofer", "run", doofer_run, supports_response=SupportsResponse.OPTIONAL)
    keys = {"4": {"type": "window", "computer": PC, "position": 1}, "5": {"type": "window", "computer": PC, "position": 2},
            "6": {"type": "window", "computer": PC, "position": 3}}
    await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/save", "serial": SERIAL, "layout": layout(keys), "version": 1})

    async def press(slot, **extra):
        r = await client.post(f"/api/doofer_deck/decks/{SERIAL}/press", json={"folder": "root", "slot": slot, **extra})
        return r.status, await r.json()

    # The window the board showed, even if the list moved since.
    assert await press(5, window="1001") == (200, {"status": "ok", "output": "In front", "error": ""})
    assert runs[-1].data == {"computer": PC, "action": "windows", "params": {"window": "1001"}}
    # Without one: the window at the key's place now.
    await press(5)
    assert runs[-1].data["params"] == {"window": "2002"}
    status, body = await press(4, window="9999")
    assert body["status"] == "failed" and "no longer" in body["error"] and len(runs) == 2
    status, body = await press(6)
    assert body["status"] == "failed" and len(runs) == 2
    status, _ = await press(4, window="notepad")
    assert status == 400


async def test_a_layout_from_doofer_leaves_out_the_switcher_button(hass: HomeAssistant, client, hass_ws_client) -> None:
    await register(client)
    doofer_pc(hass)
    hass.states.async_set("button.office_pc_windows", "unknown",
                          {"doofer_computer": PC, "key": "windows", "action_name": "Windows", "kind": "windows", "state": "approved",
                           "needs_values": True, "look": {"position": 9}})
    r = await ws(hass_ws_client, hass, {"type": "doofer_deck/layout/from_doofer", "serial": SERIAL, "version": 1})
    actions = [k["action"] for k in r["result"]["layout"]["folders"]["root"]["keys"].values()]
    assert "windows" not in actions and "switch_window" in actions
