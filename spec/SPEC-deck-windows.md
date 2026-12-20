# Spec: deck-windows

Status: implemented 20 Dec 2026 (v0.2.0)

## Objective

On Windows, Alt-Tab sometimes leaves the old window in front, or a window
won't take focus. A row of keys shows the first windows of a PC's Alt-Tab
list, each with its icon and title. Pressing one brings that window to the
front, reliably.

Doofer does the work on the PC: its *window switcher* action (`kind:
windows`, see Doofer's `spec/SPEC-window-switcher.md`) lists the windows
and brings one to the front. Doofer Deck only shows them and presses.

## The window key

| `type` | Fields | Press |
|---|---|---|
| `window` | `computer` (a Doofer PC id), `position` (1–8: the place in the Alt-Tab list, 1 is the window in front) | `doofer.run` of the PC's window switcher with `{window: <id>}` |

It may have `label`, `color` and `icon` like any key. The label and icon
are shown only while there is no window to show.

## How it resolves

Doofer's switcher is a sensor with `doofer_windows: true`, `doofer_computer`,
`key` (its action), `state` (the approval) and `windows`: `[{id, title,
app, icon}]`. `icon` is a path, `/api/doofer/icons/<pc>/<hash>`, that needs
a token.

| The switcher | The resolved key |
|---|---|
| missing | `disabled: No window switcher` |
| not approved | `disabled: Waiting for approval on the PC` / `Not ready on the PC` |
| the PC offline | `disabled: PC is offline` |
| no window at `position` | `empty: true`, `label: ""`, `disabled: No window` |
| a window | `label`: its title, `window: {id, title, app, image}` |

A change to the window list changes the etag, so the long poll wakes the
board. The switcher's own button is left out of *Fill from Doofer*, because
it can't be pressed without a window.

## The press

`POST …/press {folder, slot, window}`. `window` is the id the board was
showing (digits only). If that window is no longer in the list, the press
fails with "That window is no longer in the Alt-Tab list" and does not
bring whatever moved into that place. Without `window`, as with *Try it*
in the panel, the window at `position` now is used.

## The board

- A window key draws the window's own icon (a PNG fetched once with the
  board's token, at most 256 KB, the last 64 kept) and its title. Until the
  icon arrives, or if there is none, it draws the key's icon.
- A key with no window there is drawn as an empty place, and pressing it
  does nothing.
- Only one window press runs at a time; other window keys ignore presses
  until it answers. Success shows "In front".

## The editor

*Window* is a key type: pick the PC (only PCs with a switcher are listed)
and the place (1–8, starting at the key's column). The editor shows the
window there now. *Fill this row with windows* puts window keys on the
row's free places, at positions 1, 2, … by column. A Neo's bottom row
becomes windows 1–4.

## Testing

- `tests_ha`: resolve for each switcher state, the long poll waking on a
  list change, presses with a window id and without, a stale id, a bad id
  (400), and *Fill from Doofer* skipping the switcher.
- `tests_js`: validation, `keyLook`, `windowRow`, `windowPosition`, and
  switchers read from states.
- `client`: drawing, icons fetched once, empty places, one press at a time,
  and a window that went away.
