# Spec: deck-release — V1

Status: implemented 29 Nov 2026 (decided by the agent under the owner's standing instruction to finish every module)

Module `deck-release` of [the capability map](capability-map.md).

## Objective

Doofer Deck can be installed by anyone: a public repository that HACS
takes as a custom repository, with CI that checks every part and a release
to install.

## Done

- **Repository** `ivankaizer/doofer-deck`, public from v0.1.0; MIT
  (`LICENSE`); Lucide's ISC licence beside the icons.
- **HACS**: `hacs.json` (HA 2026.3+, when custom integrations carry their
  own brand images), the integration in `custom_components/doofer_deck`
  with a complete manifest; the panel's files ship inside it.
- **Brand**: the K3 keycap family of Doofer. The icon is the light key with
  a Neo's 4 × 2 keys on its face, the first one orange; the logo is
  Doofer's "[d]oofer" with "deck" in orange. `brand/` has the PNGs, SVG
  sources and the script; the PNGs are also in
  `custom_components/doofer_deck/brand/`.
- **CI** (`.github/workflows/ci.yml`): the integration's tests, hassfest and
  the HACS action; the editor parsed and its layout logic tested with
  Node; the board's program tested with Python 3.11 (Armbian's) and its
  shell scripts checked; a `v*` tag makes a GitHub release.
- **README** for someone who has never seen it: what it is, how it fits
  together, setting up the integration and the board, what the deck does.
