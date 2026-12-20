# Spec: deck-editor — V1

Status: implemented 29 Nov 2026 (decided by the agent under the owner's standing instruction to finish every module)

Module `deck-editor` of [the capability map](capability-map.md). Uses the
editor's websocket API of [`deck-store`](SPEC-deck-store.md).

## Objective

Lay a deck out in Home Assistant's sidebar, seeing it as it is.

## The panel

`custom_components/doofer_deck/frontend/doofer-deck-panel.js`, a
self-contained web component (no build, no dependencies) registered as
HA's custom panel *Doofer Deck* for admins; HA's theme colours, light and
dark; at phone width the editor stacks under the deck.

- **Decks**: a picker with an online dot and the model; rename; remove
  (asked in the page). With no deck: how to set the board up.
- **The deck as it is**: the key grid by the deck's columns and rows; on a
  Neo the info bar (folder and page) and the two touch points under it.
  Keys drawn as on the board (palette, icons, power keys gold, empty places
  dashed, keys that can't run marked with the reason).
- **Folders and pages**: breadcrumb, back, double-click opens a folder;
  page tabs and "+ page" for folders longer than the deck.
- **Moving keys**: drag onto a key to swap, onto an empty place to move,
  onto a page tab or a folder in the breadcrumb; or "Move to folder".
- **Adding a key** on an empty place: a Doofer action, a Home Assistant
  action, a folder (a new one, starting with a Back key), Back, or a
  Window (a PC and a place in its Alt-Tab list; *Fill this row with
  windows*).
- **A key's editor**: label, colour, icon (searchable) with a live
  preview; Doofer actions by PC with their approval state and values; an
  HA action with suggestions for actions and entities, data as JSON, or the
  whole action list as JSON; a folder's name, open or delete it; *Try it*
  on the saved layout.
- **Saving**: Save or Ctrl/Cmd+S; the layout is checked first (the same
  rules as `layout.py`, each problem with *Show*); a stale version says the
  layout changed elsewhere and offers Reload; leaving with unsaved changes
  warns. *Fill from Doofer* on an empty root folder.
- Never `alert`, `confirm` or `prompt`.

The layout logic (page math, moves, folders and their cleanup, ids,
validation, the simple action editor, reading Doofer's buttons) is in
`layout-ops.js`, without the DOM.

## Testing

`node --test tests_js/*.test.mjs`: 50 tests of `layout-ops.js` and a parse
check of the panel.

Checked in Chrome (29 Nov 2026) on a local page with a stand-in `hass`
holding the real deck's layout and Doofer's real buttons (no credentials in
the browser): the deck drawn, selecting, dragging (swap), adding a page, a
folder and an HA action, opening and leaving folders, saving (button and
Ctrl+S; the saved layout passes `layout.py`), a stale save refused with
Reload, Try it, the unsaved-changes warning, the light theme and 400 px.
It found three bugs, fixed in 0.1.1: double-click did not open a folder (the
first click redraws the key), "+ page" counted on top of filled pages, and
a Doofer action without values still offered a Values box.

Then checked inside Home Assistant 2026.11 (v0.1.1): the sidebar entry,
the panel in HA's shell and dark theme, the deck online with its eight
keys, the editor reading Doofer's seven actions from `hass.states` with
their approval, Try it taking a real screenshot on the PC, and no console
errors on load. Saving was checked against the real integration through a
local proxy (a colour change reached the board, then was put back).

## Out of Scope (Deferred)

- Undo; drag and drop by touch; the deck in the page's URL (the open deck
  is remembered in the browser).
