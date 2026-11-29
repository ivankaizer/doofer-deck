# Spec: doofer-handover — V1

Status: implemented 29 Nov 2026 (decided by the agent under the owner's standing instruction to finish every module)

Module `doofer-handover` of [the capability map](capability-map.md).

## Objective

The deck stops being part of Doofer, and the office deck moves to Doofer
Deck with what it showed before.

## In the doofer repository (0.3.0)

- `deck/` and its CI job leave; the README points to Doofer Deck.
- The Add action form no longer asks for colour, icon or page. A look saved
  before stays (kept on Reconfigure, still on the button's `look`
  attribute) and `look:` in YAML is still accepted, so nothing breaks.

## The office deck

1. Doofer Deck installed in Home Assistant through HACS, Doofer updated to
   0.3.0, one restart, the Doofer Deck integration added.
2. On the board, the new `doofer_deck.py` and icons replace the old ones
   in `~/doofer-deck` (the same service, folders, config and token; the old
   config's `wake:` is no longer read), and the service restarts it.
3. The deck registers itself; its first layout is Doofer's actions in their
   order and colours (`layout/from_doofer`), plus a *Wake PC* key running
   HA's `script.wake_pc`, which replaces the deck's own Wake-on-LAN.

## Success Criteria

1. The deck shows the seven Doofer actions with their colours, and a press
   runs on the PC through Home Assistant.
2. The deck is a device in HA with an Online sensor that is on.
3. The doofer repository has no `deck/`; its CI passes.
