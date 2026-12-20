# Capability Map: Doofer Deck

Status: all modules implemented 29 Nov 2026 (v0.1.0; the office deck runs on it)

A Stream Deck that runs by itself from a small board (no PC on), as a
remote for all of Home Assistant, with its layout made in Home Assistant's
UI: keys, folders, colours and icons, dragged into place. Doofer (PC
actions) is one source of keys among many; it does not depend on this.

Why its own project: nothing does this today (see the survey of 29 Nov
2026: Companion has its own UI and needs arm64; the YAML project has no UI
and no confirmed Neo support; the Elgato plugins need a PC).

## Modules

| Module id | Responsibility | Depends on |
|---|---|---|
| `deck-store` | The HA integration's core (domain `doofer_deck`): each deck as an HA device, registered when its board first connects (by the deck's serial); one layout per deck: a tree of folders, each a grid sized to the model, each key one of *HA action* (any service call, with data), *Doofer action*, *folder*, *back*, or empty; its look (label, colour, icon). Kept in HA's storage, versioned. An API for the board (REST with a long-lived token, plus a websocket subscription so a change shows within a second), and websocket commands for the editor. | — |
| `deck-editor` | A panel in HA's sidebar: pick a deck, see its keys as on the hardware (Neo: 8 keys, info bar, two touch points), drag keys and folders into place, open folders, choose what a key does (HA's own action picker; Doofer's actions listed by PC), its colour and icon (the deck's bundled Lucide set) with a live preview; changes save to `deck-store`. Shipped inside the integration, so HACS installs it. | `deck-store` |
| `deck-client` | The board's program (today's `doofer_deck.py`, generalised): connects to HA, registers its deck, draws the layout it gets, opens folders and goes back, runs a key's action through HA, shows the result; sleeps, wakes, survives HA or Wi-Fi going away; installs as a service on Armbian / Raspberry Pi OS. Without a layout yet it shows "Set me up in Home Assistant". | `deck-store` |
| `doofer-handover` | Doofer gives up the deck: its `deck/` folder and the deck look fields (colour, icon, page) leave the doofer repository and form; the board in the office moves to Doofer Deck, with its current keys, order and colours made into its first layout. | `deck-client`, `deck-editor` |
| `deck-windows` | Window keys: the first windows of a PC's Alt-Tab list (from Doofer's window switcher) with their icons, each bringing its window to the front. Added 20 Dec 2026 (v0.2.0). | `deck-store`, `deck-client`, `deck-editor` |
| `deck-release` | Public repository, MIT, HACS (integration + panel), CI (integration tests, client tests, hassfest, HACS action), releases, brand (the K3 keycap family), README. | all |

Build order: `deck-store` → `deck-client`, `deck-editor` → `deck-release` → `doofer-handover`

(Approved 29 Nov 2026. `deck-release` moved before `doofer-handover`: HACS
installs only from a public repository, and the handover installs it.)

## Decisions this map assumes (correct any now)

1. **Hardware for V1:** the Stream Deck Neo, fully (keys, info bar, touch
   points). The layout model is sized per model so the 6/15/32-key decks
   can follow, but V1 tests only the Neo.
2. **Any HA action on a key**, not only Doofer's. Doofer actions get a
   friendlier picker (by PC), and stay pressable with their HA-side values.
3. **Folders nest**; inside a folder the left touch point goes back (and
   pages when there are more keys than fit); a *back* key can also be
   placed anywhere.
4. **The board talks only to HA** (REST + websocket, one long-lived
   token), never to PCs or MQTT. Wake-on-LAN becomes an HA action
   (`wake_on_lan.send_magic_packet`).
5. **The client stays Python** on the board (it already drives the Neo
   well); the editor is a self-contained web component, no build step
   beyond what CI can run.
6. **State on keys** (a light key lit when the light is on) is V2.
7. **Repository** `ivankaizer/doofer-deck`, private until `deck-release`,
   then public.
