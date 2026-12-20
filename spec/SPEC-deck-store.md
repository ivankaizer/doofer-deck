# Spec: deck-store — V1

Status: implemented 29 Nov 2026 (decided by the agent under the owner's standing instruction to finish every module)

Module `deck-store` of [the capability map](capability-map.md).

## Objective

Home Assistant keeps every deck and its layout, and gives the board what to
draw and runs what it presses. The board stays thin: it never sees an
action, only labels, colours, icons and where the folders go.

## The integration

Domain `doofer_deck`, one config entry (Settings → Add integration → Doofer
Deck, nothing to ask). Python, in `custom_components/doofer_deck/`.

- **Decks.** A board registers its deck by the deck's serial
  (`[A-Za-z0-9_-]{1,64}`) with its model and geometry; the deck becomes an
  HA device ("Stream Deck Neo", manufacturer Elgato) with an *Online*
  binary sensor (on while the board asked within the last 60 s).
- **Storage.** `.storage/doofer_deck` (HA's `Store`), one record per deck:
  name, model, geometry, layout, layout version, last seen.
- **Layout.** A tree of folders:

  ```json
  {"root": "root",
   "folders": {
     "root":  {"name": "Home", "keys": {"0": KEY, "5": KEY}},
     "games": {"name": "Games", "keys": {"0": KEY}}}}
  ```

  A folder's keys are by slot (0–63); slot `n` is on page `n // keys` of
  the deck, so a folder can be longer than the deck. At most 64 folders.
  A KEY is one of:

  | `type` | Fields | Press |
  |---|---|---|
  | `action` | `actions`: an HA action sequence (as in a script) | runs it as a script |
  | `doofer` | `computer`, `action` (a Doofer action key), optional `params` | `doofer.run`, its result |
  | `folder` | `folder`: a folder id | the board opens it |
  | `back` | — | the board goes up |
  | `window` | `computer`, `position` (1–8) | brings the window at that place of the PC's Alt-Tab list to the front ([SPEC-deck-windows](SPEC-deck-windows.md)) |

  and every key may have `label` (≤ 32), `color` (red, orange, yellow,
  green, teal, blue, purple, pink, gold, gray) and `icon` (a name in the
  bundled Lucide set). Saving checks the shape (folder ids, slots, colours,
  that folder keys point at folders, that the action sequence is a valid
  script) and the version it was edited from; a stale version is refused.

## The board's API (REST, a long-lived token)

| Request | Answer |
|---|---|
| `POST /api/doofer_deck/decks/{serial}` `{model, keys, cols, rows, touch, info_bar, client}` | registers or updates the deck; returns the resolved layout |
| `GET /api/doofer_deck/decks/{serial}?etag=E` | the resolved layout; if its etag is still `E`, waits up to 25 s for a change first (long poll), then answers anyway |
| `POST /api/doofer_deck/decks/{serial}/press` `{folder, slot}` (a window key also sends `window`, the id it showed) | runs the key; `{status: ok/failed, output, error}` |

The **resolved layout** is what the board draws: per key `type`, `label`,
`color`, `icon`, `folder` (for folder keys), `power`, and `disabled` (a
short reason the key can't run now: *Waiting for approval on the PC*, *PC
is offline*, *Needs a value*, *Missing action*). Doofer keys take their
label, kind and state from Doofer's button attributes unless the key sets
them. The etag is a hash of the resolved layout, so an approval or a PC
going offline also wakes the long poll.

## The editor's API (websocket, admins only)

`doofer_deck/decks`, `doofer_deck/layout/get`, `doofer_deck/layout/save`
(with the version), `doofer_deck/layout/from_doofer` (the Doofer actions in
their order and look, into the root folder), `doofer_deck/press` (try a
key), `doofer_deck/deck/update` (rename), `doofer_deck/deck/remove`.

## Testing

pytest-homeassistant-custom-component: registering makes a device and an
online sensor; save validates and versions; stale saves are refused; the
long poll answers at once on a new etag and wakes on a save and on a
Doofer state change; presses run scripts and `doofer.run` (mocked) and
report failures; from_doofer builds the layout from Doofer's attributes;
auth is required.

## Out of Scope (Deferred)

- Key state feedback (lit when the light is on): V2.
- Per-user layouts, layout import/export as YAML.
