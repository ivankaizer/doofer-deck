# Spec: deck-client — V1

Status: implemented 29 Nov 2026 (decided by the agent under the owner's standing instruction to finish every module)

Module `deck-client` of [the capability map](capability-map.md). Speaks the
board's API of [`deck-store`](SPEC-deck-store.md).

## Objective

The program on the board next to the deck: it registers the deck with Home
Assistant, draws the layout it gets, opens folders and goes back by itself,
and sends every other press to Home Assistant. It never sees what a key
does, so nothing on the board needs changing when a layout does.

## Behaviour

| On the deck | What happens |
|---|---|
| Start | Registers (`POST`) with the deck's serial, model, keys, columns, rows, touch points and info bar, then long-polls the layout (`GET ?etag=`); a change in HA shows within a second. |
| A key | `POST …/press`; blue while it runs, then green "Done" (an Info answer's first line on the key) or red "Failed"; the info bar says more. |
| A power key | Asks first: "Again?", a second press within 4 s runs it. |
| A key that can't run now | Hatched, with HA's reason in short (*Approve on PC*, *Offline*, *Needs value*, *Missing*); a press says the whole reason and runs nothing. |
| A folder key / a back key | Opens it / goes up, on the board alone. |
| A window key | Shows a window of a PC's Alt-Tab list (its icon and title) and brings it to the front; an empty place when there is none ([SPEC-deck-windows](SPEC-deck-windows.md)). |
| Touch points | Page through a folder longer than the deck; on its first page the left one goes back up. They glow when there is somewhere to go. |
| Info bar | Where you are ("Home › Games 1/2"), then the last answer, or in red what is wrong with Home Assistant. An empty layout says "Set me up in Home Assistant". |
| A new layout | Stays in the open folder if it is still there, else the root. |
| Sleep | After `sleep_after` seconds (300; 0 never) dark; the first press only wakes it. |
| HA unreachable, token refused, integration missing | Said on the info bar; retries 2 s doubling to 30 s; a new token file is picked up without a restart. |

Config (`~/.config/doofer-deck/config.yaml`): `home_assistant: {url,
token_file}`, `brightness`, `sleep_after`. Wake-on-LAN, keys of its own and
values for keys moved to Home Assistant (a key can run any HA action).

Installed by `client/install.sh` as the `doofer-deck` service (the same
name, folders and config as the deck that came with Doofer, so it replaces
it in place).

## Testing

`python -m unittest test_doofer_deck` in `client/`: drawing and paging,
folders and back (key and touch), keeping the folder across layouts, the
empty-layout hint, presses and their answers, failures and an unreachable
HA, the power key's second press, disabled keys, Info answers, sleep, the
link loop (register, long poll, a refused token, missing config), the HTTP
API against a local server, the config, serials, the icon set (the same as
the panel's) and rendering every kind of key.

## Out of Scope (Deferred)

- Decks other than the Neo on real hardware (the code takes any key count
  and draws no bar without a screen, but only the Neo was run).
- Key state feedback from HA: V2.
