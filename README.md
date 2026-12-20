<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/dark_logo@2x.png">
    <img src="brand/logo@2x.png" alt="Doofer Deck" height="96">
  </picture>
</p>

# Doofer Deck

A Stream Deck that runs by itself from a small Linux board next to it, as a
remote for all of Home Assistant, laid out in Home Assistant's UI: keys,
folders, colours and icons, dragged into place. No PC has to be on, and
nothing about a key lives on the board.

- **Lay it out in Home Assistant.** A *Doofer Deck* panel in the sidebar
  shows the deck as it is (a Neo: eight keys, the info bar and the touch
  points). Drag keys around, open folders, pick what a key does, its colour
  and icon, and save; the deck changes within a second.
- **Any Home Assistant action on a key**: a light, a scene, a script, a
  sequence of actions, waking a PC. And [Doofer](https://github.com/ivankaizer/doofer)
  actions on your PCs, picked by PC, with their approval shown on the key.
- **Windows of a PC** on a row of keys: the first windows of its Alt-Tab
  list, each with its own icon and title, live. A press brings that window
  to the front, also when Windows wouldn't (Doofer's window switcher).
- **Folders** nest; a folder longer than the deck pages with the touch
  points, and the left one goes back up from a folder's first page.
- **The deck says what happens**: blue while a key runs, then green or red,
  the answer on the info bar; a power key asks for a second press; a key
  that can't run now is hatched and says why.

## How it fits together

```
Stream Deck ── USB ── board (doofer_deck.py) ── HTTP, a token ── Home Assistant
                                                                  └ Doofer Deck integration:
                                                                    decks, layouts, the panel,
                                                                    runs what a key does
```

The board only draws what Home Assistant resolves (labels, colours, icons,
folders, whether a key can run) and sends presses back. Home Assistant
keeps the layouts and runs the actions, as the user whose token the board
has.

## Set up

### 1. The integration

HACS → ⋮ → Custom repositories → `https://github.com/ivankaizer/doofer-deck`,
category *Integration* → download **Doofer Deck** → restart Home Assistant →
Settings → Devices & services → Add integration → **Doofer Deck**. A
*Doofer Deck* panel appears in the sidebar (for admins). Home Assistant
2026.3 or later.

### 2. The board

Any Debian-based board (Armbian, Raspberry Pi OS) with the deck on USB:

```sh
git clone https://github.com/ivankaizer/doofer-deck && sh doofer-deck/client/install.sh
```

It installs the packages, a udev rule for Elgato's devices and the
`doofer-deck` service. Then:

1. In Home Assistant, your profile → Security → Long-lived access tokens →
   Create, and put it on the board (it never appears in the shell history):

   ```sh
   umask 077; cat > ~/.config/doofer-deck/ha_token   # paste, Enter, Ctrl-D
   ```

2. Set Home Assistant's address under `home_assistant: url:` in
   `~/.config/doofer-deck/config.yaml`, then
   `sudo systemctl restart doofer-deck`.

The deck lights up and registers itself: it appears as a device in Home
Assistant and in the panel, where you lay it out. `client/wifi.sh` puts the
board on Wi-Fi.

## On the deck

| | |
| --- | --- |
| A key | Runs it. Blue while it runs; then green "Done" (an Info action's answer, such as "52 °C"), or red "Failed". The info bar says more. |
| A power key (gold, dashed) | Asks first: "Again?", and a second press within 4 s runs it. |
| A key that can't run now | Hatched, with why: *Approve on PC*, *Offline*, *Needs value*, *Missing*. Pressing it runs nothing. |
| A folder / a back key | Opens it / goes back up. |
| A window key | The window at its place in the PC's Alt-Tab list, with its icon; a press brings it to the front ("In front"). Dark when there are fewer windows. |
| Touch points | Page through a folder longer than the deck; on a folder's first page the left one goes back. They glow when there is somewhere to go. |
| Info bar | Where you are, the last answer, and in red what is wrong with Home Assistant. |
| Sleep | After `sleep_after` seconds without a press (300; 0 never) it goes dark; the first press only wakes it. |

## Development

```sh
cd tests_ha && python -m pytest -q          # the integration (pytest-homeassistant-custom-component)
node --test tests_js/*.test.mjs             # the editor's layout logic
cd client && python -m unittest test_doofer_deck   # the board's program
```

Specs: [`spec/`](spec/capability-map.md).

## License

MIT. The bundled icons are [Lucide](https://lucide.dev) (ISC,
`client/LICENSE-lucide`). The wordmark is set in Bricolage Grotesque (SIL
Open Font License).
