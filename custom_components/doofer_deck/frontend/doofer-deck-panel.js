// Doofer Deck's panel in Home Assistant's sidebar: pick a deck, see its keys
// as on the hardware, and change them. Served as-is by the integration (no
// build step); the pure layout logic lives in layout-ops.js.
//
// HA sets `hass`, `narrow`, `route` and `panel` on the element. Everything
// talks to the integration over HA's websocket (see api.py).
//
// Rendering: the page has a few regions (header, deck bar, notice, deck,
// editor, dialog), each redrawn from state as an HTML string. Typing into an
// editor field changes the layout and redraws the deck and preview but not
// the editor itself, so the field keeps its focus. Events are delegated from
// the shadow root through data-act (clicks) and data-field (inputs).

import * as ops from "./layout-ops.js";

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const TYPES = {
  doofer: { name: "Doofer action", hint: "Runs an action on a PC through Doofer." },
  action: { name: "Home Assistant action", hint: "Runs an action, like turning on a light." },
  folder: { name: "Folder", hint: "Opens a new folder of keys." },
  back: { name: "Back", hint: "Goes up one folder." },
  window: { name: "Window", hint: "Shows a window of a PC's Alt-Tab list and brings it to the front." },
};
const RUN_STATE = { approved: "Approved on the PC", pending: "Waiting for approval on the PC" };
const SERIAL_KEY = "doofer-deck:serial";
const REFRESH_MS = 15000;

const svg = (inner, color, size = 24) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="${esc(color)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const MENU_ICON = '<path d="M4 6h16M4 12h16M4 18h16"/>';

class DooferDeckPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._s = {
      decks: null, // null while loading
      loadError: "",
      serial: "",
      deck: null,
      layout: null,
      version: 0,
      savedJson: "",
      layoutLoading: false,
      path: [], // folder ids from the root to the open folder
      page: 0,
      extraPages: {}, // folder id -> pages to show at least (added with "+ page")
      selected: null, // slot on the current page's folder, filled or empty
      addingFolder: false,
      notice: null, // {kind: ok|error|info, text, reload?}
      confirm: null, // {text, yes, run}
      renaming: false,
      saving: false,
      iconQuery: "",
      advanced: false,
      advText: null,
      advError: "",
      dataText: null,
      dataError: "",
      syncLabel: false,
      tryResult: null, // "running" or {status, output, error}
    };
    this._icons = {};
    this._kinds = {};
    this._doofer = { actions: [], online: {} };
    this._dooferSig = "";
    this._dragSlot = null;
    this._onWindowKey = this._onWindowKey.bind(this);
    this._onBeforeUnload = this._onBeforeUnload.bind(this);
    this._build();
  }

  // --- HA's properties ---

  set hass(hass) {
    const old = this._hass;
    this._hass = hass;
    if (old && old.dockedSidebar !== hass.dockedSidebar) this._renderHeader();
    if (!old) {
      this._updateDoofer();
      this._start();
    } else if (hass.states !== old.states && this._updateDoofer()) {
      this._renderDeck();
      // Refresh the editor's Doofer state unless the user is typing in it.
      const active = this.shadowRoot.activeElement;
      if (this._selectedKey()?.type === "doofer" && !(active && this._r.editor.contains(active) && active.matches("input,textarea"))) {
        this._renderEditor();
      }
    }
  }
  get hass() {
    return this._hass;
  }
  set narrow(value) {
    this._narrow = Boolean(value);
    this.toggleAttribute("narrow", this._narrow);
    if (this._r) this._renderHeader();
  }
  get narrow() {
    return this._narrow;
  }
  set panel(value) {
    this._panel = value;
  }
  get panel() {
    return this._panel;
  }
  set route(value) {
    this._route = value;
  }
  get route() {
    return this._route;
  }

  connectedCallback() {
    window.addEventListener("keydown", this._onWindowKey);
    window.addEventListener("beforeunload", this._onBeforeUnload);
    this._timer = setInterval(() => this._refreshDecks(), REFRESH_MS);
    this._start();
  }

  disconnectedCallback() {
    window.removeEventListener("keydown", this._onWindowKey);
    window.removeEventListener("beforeunload", this._onBeforeUnload);
    clearInterval(this._timer);
  }

  // --- state helpers ---

  get _cur() {
    return this._s.path[this._s.path.length - 1];
  }
  _folder() {
    return this._s.layout?.folders[this._cur];
  }
  _perPage() {
    const d = this._s.deck || {};
    return d.keys || (d.cols || 4) * (d.rows || 2) || 8;
  }
  _dirty() {
    return Boolean(this._s.layout) && JSON.stringify(this._s.layout) !== this._s.savedJson;
  }
  _selectedKey() {
    const s = this._s;
    return s.layout && s.selected != null ? ops.getKey(s.layout, this._cur, s.selected) : undefined;
  }
  _slotName(slot) {
    const per = this._perPage();
    return `page ${ops.pageOf(slot, per) + 1}, key ${(slot % per) + 1}`;
  }
  _folderName(id) {
    return this._s.layout?.folders[id]?.name || id;
  }

  /** Recompute Doofer's actions from hass.states; true if they changed. */
  _updateDoofer() {
    this._doofer = ops.dooferFromStates(this._hass?.states);
    const sig = JSON.stringify(this._doofer);
    if (sig === this._dooferSig) return false;
    this._dooferSig = sig;
    return true;
  }

  async _ws(msg) {
    return this._hass.callWS(msg);
  }

  // --- loading ---

  async _start() {
    if (this._started || !this._hass || !this.isConnected) return;
    this._started = true;
    this._renderAll();
    await Promise.all([this._loadIcons(), this._refreshDecks()]);
  }

  async _loadIcons() {
    const base = this._panel?.config?.static;
    const url = base ? `${base}/icons.json` : new URL("icons.json", import.meta.url).href;
    try {
      const data = await (await fetch(url)).json();
      this._icons = data.icons || {};
      this._kinds = data.kinds || {};
    } catch (err) {
      console.warn("Doofer Deck: no icons", err);
    }
    this._renderDeck();
    this._renderEditor();
  }

  async _refreshDecks() {
    if (!this._hass) return;
    const s = this._s;
    try {
      s.decks = await this._ws({ type: "doofer_deck/decks" });
      s.loadError = "";
    } catch (err) {
      if (s.decks === null) s.loadError = err?.message || String(err);
      this._renderAll();
      return;
    }
    const known = s.decks.some((d) => d.serial === s.serial);
    if (!known && !this._dirty()) {
      let saved = "";
      try {
        saved = localStorage.getItem(SERIAL_KEY) || "";
      } catch {
        // storage may be blocked; the first deck will do
      }
      const pick = s.decks.find((d) => d.serial === saved) || s.decks[0];
      s.serial = "";
      s.layout = null;
      s.deck = null;
      if (pick) {
        await this._loadLayout(pick.serial);
        return;
      }
    } else if (s.deck) {
      // Keep the open deck's online dot fresh.
      const d = s.decks.find((x) => x.serial === s.serial);
      if (d) s.deck = { ...s.deck, online: d.online, name: d.name };
    }
    if (!s.renaming) this._renderBar();
    if (!s.layout) this._renderAll();
  }

  async _loadLayout(serial) {
    const s = this._s;
    s.layoutLoading = true;
    s.serial = serial;
    try {
      localStorage.setItem(SERIAL_KEY, serial);
    } catch {
      // not remembered; fine
    }
    this._renderAll();
    try {
      const res = await this._ws({ type: "doofer_deck/layout/get", serial });
      this._setLayout(res.layout, res.version);
      s.deck = res.deck;
    } catch (err) {
      s.layout = null;
      this._notice("error", `Couldn't open the deck: ${err?.message || err}`);
    }
    s.layoutLoading = false;
    this._renderAll();
  }

  /** Take a layout as saved on the server. */
  _setLayout(layout, version) {
    const s = this._s;
    s.layout = layout;
    s.version = version;
    s.savedJson = JSON.stringify(layout);
    if (!layout.folders[this._cur]) {
      s.path = [layout.root || ops.ROOT];
      s.page = 0;
    }
    s.extraPages = {};
    this._select(null);
  }

  // --- changing the layout ---

  /** Use a changed layout; redraw the deck, the save button and the preview. */
  _change(layout, { editor = false } = {}) {
    this._s.layout = layout;
    this._renderDeck();
    this._renderSave();
    if (editor) this._renderEditor();
    else {
      this._renderPreview();
      this._renderTry(); // Try it only runs saved keys
    }
  }

  _select(slot) {
    const s = this._s;
    s.selected = slot;
    s.addingFolder = false;
    s.advText = null;
    s.advError = "";
    s.dataText = null;
    s.dataError = "";
    s.tryResult = null;
    s.iconQuery = "";
    const key = this._selectedKey();
    s.advanced = key?.type === "action" && !ops.simpleAction(key.actions);
    s.syncLabel = key?.type === "folder" && key.label === this._folderName(key.folder);
  }

  _openFolder(id) {
    const s = this._s;
    if (!s.layout.folders[id]) return;
    s.path = [...s.path, id];
    s.page = 0;
    this._select(null);
    this._renderDeck();
    this._renderEditor();
  }

  _goTo(path, page = 0, slot = null) {
    this._s.path = path;
    this._s.page = page;
    this._select(slot);
    this._renderDeck();
    this._renderEditor();
  }

  _notice(kind, text, extra = {}) {
    this._s.notice = { kind, text, ...extra };
    clearTimeout(this._noticeTimer);
    if (kind === "ok") this._noticeTimer = setTimeout(() => this._clearNotice(), 4000);
    this._renderNotice();
  }

  _clearNotice() {
    this._s.notice = null;
    this._renderNotice();
  }

  _ask(text, yes, run) {
    this._s.confirm = { text, yes, run };
    this._renderConfirm();
    this.shadowRoot.querySelector("[data-act=confirm-no]")?.focus();
  }

  _cancelConfirm() {
    const cancel = this._s.confirm?.cancel;
    this._s.confirm = null;
    this._renderConfirm();
    cancel?.();
  }

  // --- server actions ---

  async _save() {
    const s = this._s;
    if (!s.layout || s.saving || !this._dirty()) return;
    const problems = ops.validateLayout(s.layout);
    if (problems.length) {
      this._notice("error", problems.length === 1 ? "Fix the problem below, then save." : `Fix the ${problems.length} problems below, then save.`);
      return;
    }
    s.saving = true;
    this._renderSave();
    const sent = JSON.stringify(s.layout);
    try {
      const res = await this._ws({ type: "doofer_deck/layout/save", serial: s.serial, layout: s.layout, version: s.version });
      s.version = res.version;
      s.savedJson = sent; // changes made while saving stay unsaved
      s.tryResult = null;
      this._notice("ok", "Saved.");
    } catch (err) {
      if (err?.code === "conflict") {
        this._notice("error", "The layout changed in another window. Reload to see it; your changes here will be lost.", { reload: true });
      } else if (err?.code === "invalid") {
        this._notice("error", `Not saved: ${err.message}`);
      } else {
        this._notice("error", `Not saved: ${err?.message || err}`);
      }
    }
    s.saving = false;
    this._renderSave();
    this._renderEditor();
  }

  async _reload() {
    this._clearNotice();
    await this._loadLayout(this._s.serial);
  }

  async _fromDoofer() {
    const s = this._s;
    try {
      const res = await this._ws({ type: "doofer_deck/layout/from_doofer", serial: s.serial, version: s.version });
      this._setLayout(res.layout, res.version);
      s.path = [res.layout.root || ops.ROOT];
      s.page = 0;
      this._notice("ok", "Filled from Doofer and saved.");
    } catch (err) {
      if (err?.code === "conflict") {
        this._notice("error", "The layout changed in another window. Reload to see it.", { reload: true });
      } else this._notice("error", `Couldn't fill from Doofer: ${err?.message || err}`);
    }
    this._renderAll();
  }

  async _try() {
    const s = this._s;
    if (s.selected == null || this._dirty()) return;
    s.tryResult = "running";
    this._renderTry();
    try {
      s.tryResult = await this._ws({ type: "doofer_deck/press", serial: s.serial, folder: this._cur, slot: s.selected });
    } catch (err) {
      s.tryResult = { status: "failed", output: "", error: err?.message || String(err) };
    }
    this._renderTry();
  }

  async _renameDeck() {
    const s = this._s;
    const input = this.shadowRoot.querySelector("[data-field=deck-name]");
    const name = (input?.value || "").trim();
    if (!name) {
      this._notice("error", "Give the deck a name.");
      return;
    }
    try {
      const d = await this._ws({ type: "doofer_deck/deck/update", serial: s.serial, name: name.slice(0, ops.MAX_LABEL) });
      s.decks = s.decks.map((x) => (x.serial === d.serial ? d : x));
      s.deck = { ...s.deck, name: d.name };
      s.renaming = false;
      this._notice("ok", "Renamed.");
    } catch (err) {
      this._notice("error", `Couldn't rename the deck: ${err?.message || err}`);
    }
    this._renderBar();
  }

  async _removeDeck() {
    const s = this._s;
    try {
      await this._ws({ type: "doofer_deck/deck/remove", serial: s.serial });
      s.layout = null;
      s.deck = null;
      s.savedJson = "";
      s.serial = "";
      try {
        localStorage.removeItem(SERIAL_KEY);
      } catch {
        // nothing to forget
      }
      this._notice("ok", "Deck removed.");
      await this._refreshDecks();
    } catch (err) {
      this._notice("error", `Couldn't remove the deck: ${err?.message || err}`);
    }
    this._renderAll();
  }

  // --- events ---

  _onWindowKey(e) {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key?.toLowerCase() === "s" && this._s.layout) {
      e.preventDefault();
      this._save();
    }
  }

  _onBeforeUnload(e) {
    if (this._dirty()) {
      e.preventDefault();
      e.returnValue = "";
    }
  }

  _onClick(e) {
    // A double click on a key: a click redraws the key, so the browser
    // never sees two clicks on one element; count them here.
    const tile = e.target.closest(".key[data-slot]");
    if (tile) {
      const now = Date.now();
      const tap = { slot: tile.dataset.slot, folder: this._cur, t: now };
      const last = this._lastTap;
      this._lastTap = tap;
      if (last && last.slot === tap.slot && last.folder === tap.folder && now - last.t < 450) {
        this._lastTap = null;
        this._onDblClick(e);
        return;
      }
    }
    const el = e.target.closest("[data-act]");
    if (!el || el.disabled) return;
    const s = this._s;
    const d = el.dataset;
    const key = this._selectedKey();
    switch (d.act) {
      case "menu":
        this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true }));
        break;
      case "save":
        this._save();
        break;
      case "dismiss":
        this._clearNotice();
        break;
      case "reload":
        this._reload();
        break;
      case "retry":
        s.loadError = "";
        s.decks = null;
        this._renderAll();
        this._refreshDecks();
        break;
      case "rename":
        s.renaming = true;
        this._renderBar();
        this.shadowRoot.querySelector("[data-field=deck-name]")?.select();
        break;
      case "rename-save":
        this._renameDeck();
        break;
      case "rename-cancel":
        s.renaming = false;
        this._renderBar();
        break;
      case "remove-deck":
        this._ask(
          `Remove "${s.deck?.name || s.serial}"? Its layout is deleted. If its board program still runs, the deck comes back with no keys.`,
          "Remove",
          () => this._removeDeck(),
        );
        break;
      case "confirm-yes": {
        const run = s.confirm?.run;
        s.confirm = null;
        this._renderConfirm();
        run?.();
        break;
      }
      case "confirm-no":
        this._cancelConfirm();
        break;
      case "select":
        this._select(Number(d.slot) === s.selected ? null : Number(d.slot));
        this._renderDeck();
        this._renderEditor();
        break;
      case "close":
        this._select(null);
        this._renderDeck();
        this._renderEditor();
        break;
      case "crumb":
        this._goTo(s.path.slice(0, Number(d.depth) + 1));
        break;
      case "up":
        if (s.path.length > 1) this._goTo(s.path.slice(0, -1));
        break;
      case "page":
        s.page = Number(d.page);
        this._select(null);
        this._renderDeck();
        this._renderEditor();
        break;
      case "add-page": {
        const folder = this._folder();
        const per = this._perPage();
        // Remember how many pages to show, at least: one more than now.
        s.extraPages[this._cur] = ops.pageCount(folder, per, s.extraPages[this._cur] || 0) + 1;
        s.page = ops.pageCount(folder, per, s.extraPages[this._cur]) - 1;
        this._select(null);
        this._renderDeck();
        this._renderEditor();
        break;
      }
      case "goto": {
        const path = ops.pathTo(s.layout, d.folder);
        const slot = d.slot === "" ? null : Number(d.slot);
        this._goTo(path, slot == null ? 0 : ops.pageOf(slot, this._perPage()), slot);
        break;
      }
      case "from-doofer":
        if (this._dirty()) this._ask("Fill the deck from Doofer? Your unsaved changes are replaced.", "Fill from Doofer", () => this._fromDoofer());
        else this._fromDoofer();
        break;
      case "add":
        this._addKey(d.type);
        break;
      case "window-row":
        this._windowRow();
        break;
      case "folder-cancel":
        s.addingFolder = false;
        this._renderEditor();
        break;
      case "folder-create":
        this._createFolder();
        break;
      case "color":
        this._change(ops.updateKey(s.layout, this._cur, s.selected, { color: d.color || undefined }), { editor: true });
        break;
      case "icon":
        this._change(ops.updateKey(s.layout, this._cur, s.selected, { icon: d.icon || undefined }));
        this._renderIconGrid();
        break;
      case "advanced":
        this._toggleAdvanced();
        break;
      case "open-folder":
        if (key?.type === "folder") this._openFolder(key.folder);
        break;
      case "delete-folder":
        this._deleteFolder();
        break;
      case "delete-key": {
        const layout = ops.deleteKey(s.layout, this._cur, s.selected);
        this._select(null);
        this._change(layout, { editor: true });
        break;
      }
      case "move":
        this._moveToFolder();
        break;
      case "try":
        this._try();
        break;
    }
  }

  _onDblClick(e) {
    const tile = e.target.closest(".key[data-slot]");
    if (!tile) return;
    const key = ops.getKey(this._s.layout, this._cur, tile.dataset.slot);
    if (key?.type === "folder") this._openFolder(key.folder);
    else if (key?.type === "back" && this._s.path.length > 1) this._goTo(this._s.path.slice(0, -1));
  }

  _onKeyDown(e) {
    if (e.key === "Escape" && this._s.confirm) {
      this._cancelConfirm();
      return;
    }
    if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".key[data-slot]")) {
      e.preventDefault();
      e.target.click();
    }
    if (e.key === "Enter" && e.target.matches?.("[data-field=deck-name]")) this._renameDeck();
    if (e.key === "Enter" && e.target.matches?.("[data-field=new-folder]")) this._createFolder();
  }

  _onInput(e) {
    const el = e.target;
    const field = el.dataset?.field;
    if (!field) return;
    const s = this._s;
    const cur = this._cur;
    switch (field) {
      case "label":
        this._change(ops.updateKey(s.layout, cur, s.selected, { label: el.value }));
        break;
      case "icon-query":
        s.iconQuery = el.value;
        this._renderIconGrid();
        break;
      case "folder-name": {
        const key = this._selectedKey();
        let layout = ops.renameFolder(s.layout, key.folder, el.value.trim());
        if (s.syncLabel && el.value.trim()) {
          layout = ops.updateKey(layout, cur, s.selected, { label: el.value.trim().slice(0, ops.MAX_LABEL) });
        }
        this._change(layout);
        const label = this.shadowRoot.querySelector("[data-field=label]");
        if (label) label.value = ops.getKey(layout, cur, s.selected).label || "";
        break;
      }
      case "param": {
        const key = this._selectedKey();
        const params = { ...(key.params || {}) };
        const raw = el.value.trim();
        if (raw === "") delete params[el.dataset.name];
        else if (el.type === "number") {
          const n = Number(raw);
          if (Number.isFinite(n)) params[el.dataset.name] = el.dataset.kind === "int" ? Math.trunc(n) : n;
        } else params[el.dataset.name] = raw;
        this._change(ops.updateKey(s.layout, cur, s.selected, { params }));
        break;
      }
      case "params-text":
        this._change(ops.updateKey(s.layout, cur, s.selected, { params: ops.parseParamsText(el.value) }));
        break;
      case "svc":
        this._renderEntityList(el.value);
        this._renderServiceHint(el.value);
        this._applySimpleAction();
        break;
      case "entity":
        this._applySimpleAction();
        break;
      case "data":
        s.dataText = el.value;
        this._applySimpleAction();
        break;
      case "adv": {
        s.advText = el.value;
        const parsed = ops.parseActions(el.value);
        s.advError = parsed.error || "";
        this._renderFieldError("adv-error", s.advError);
        if (!parsed.error) this._change(ops.updateKey(s.layout, cur, s.selected, { actions: parsed.value }));
        break;
      }
    }
  }

  _onChange(e) {
    const el = e.target;
    const s = this._s;
    switch (el.dataset?.field) {
      case "deck": {
        const serial = el.value;
        if (serial === s.serial) return;
        const go = () => {
          s.savedJson = JSON.stringify(s.layout); // drop the dirty mark before switching
          s.path = [];
          this._loadLayout(serial);
        };
        if (this._dirty()) {
          this._ask("Switch decks? Your unsaved changes are lost.", "Discard and switch", go);
          s.confirm.cancel = () => this._renderBar();
        } else go();
        break;
      }
      case "window-pc":
        this._change(ops.updateKey(s.layout, this._cur, s.selected, { computer: el.value }), { editor: true });
        break;
      case "window-position":
        this._change(ops.updateKey(s.layout, this._cur, s.selected, { position: Number(el.value) }), { editor: true });
        break;
      case "doofer-action": {
        const [computer, action] = el.value.split("/");
        const found = this._doofer.actions.find((a) => a.computer === computer && a.key === action);
        if (!found) return;
        this._change(ops.setKey(s.layout, this._cur, s.selected, ops.applyDooferAction(this._selectedKey(), found)), { editor: true });
        break;
      }
    }
  }

  // Drag and drop: keys onto keys (move or swap), page tabs (first free slot
  // there) and breadcrumb folders (first free slot of that folder).
  _onDragStart(e) {
    const tile = e.target.closest?.(".key[draggable=true]");
    if (!tile) return;
    this._dragSlot = Number(tile.dataset.slot);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", tile.dataset.slot);
    tile.classList.add("dragging");
  }

  _dropTarget(e) {
    const el = e.target.closest?.("[data-drop]");
    if (!el || this._dragSlot == null) return null;
    if (el.dataset.drop === "crumb" && Number(el.dataset.depth) === this._s.path.length - 1) return null;
    return el;
  }

  _onDragOver(e) {
    const el = this._dropTarget(e);
    if (!el) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    el.classList.add("over");
  }

  _onDragLeave(e) {
    e.target.closest?.("[data-drop]")?.classList.remove("over");
  }

  _onDragEnd() {
    this._dragSlot = null;
    this.shadowRoot.querySelectorAll(".dragging,.over").forEach((x) => x.classList.remove("dragging", "over"));
  }

  _onDrop(e) {
    const el = this._dropTarget(e);
    if (!el) return;
    e.preventDefault();
    const s = this._s;
    const from = this._dragSlot;
    this._onDragEnd();
    const per = this._perPage();
    try {
      if (el.dataset.drop === "key") {
        const to = Number(el.dataset.slot);
        if (s.selected === from) s.selected = to;
        else if (s.selected === to) s.selected = from;
        this._change(ops.moveKey(s.layout, this._cur, from, to), { editor: true });
      } else if (el.dataset.drop === "page") {
        const page = Number(el.dataset.page);
        const slots = ops.pageSlots(page, per);
        const res = ops.moveKeyToFolder(s.layout, this._cur, from, this._cur, slots[0], slots[slots.length - 1] + 1);
        s.page = page;
        this._select(res.slot);
        this._change(res.layout, { editor: true });
      } else if (el.dataset.drop === "crumb") {
        const target = s.path[Number(el.dataset.depth)];
        const res = ops.moveKeyToFolder(s.layout, this._cur, from, target);
        if (s.selected === from) this._select(null);
        this._change(res.layout, { editor: true });
        this._notice("ok", `Moved to ${this._folderName(target)}, ${this._slotName(res.slot)}.`);
      }
    } catch (err) {
      this._notice("error", err.message);
    }
  }

  // --- editor actions ---

  _addKey(type) {
    const s = this._s;
    if (type === "folder") {
      s.addingFolder = true;
      this._renderEditor();
      this.shadowRoot.querySelector("[data-field=new-folder]")?.focus();
      return;
    }
    const opts = type === "window" ? { computer: this._switcherPcs()[0] || "", position: ops.windowPosition(s.selected, this._perPage(), this._cols()) } : {};
    const layout = ops.setKey(s.layout, this._cur, s.selected, ops.newKey(type, opts));
    s.layout = layout;
    this._select(s.selected);
    this._change(layout, { editor: true });
    const focus = { doofer: "[data-field=doofer-action]", action: "[data-field=svc]", window: "[data-field=window-pc]" }[type];
    if (focus) this.shadowRoot.querySelector(focus)?.focus();
  }

  /** PCs with a window switcher, by name. */
  _switcherPcs() {
    const sw = this._doofer?.switchers || {};
    return Object.keys(sw).sort((a, b) => sw[a].computerName.localeCompare(sw[b].computerName));
  }

  _cols() {
    return this._s.deck?.cols || Math.min(this._perPage(), 4);
  }

  /** Fill the selected key's row with window keys for its PC. */
  _windowRow() {
    const s = this._s;
    const key = this._selectedKey();
    if (key?.type !== "window") return;
    try {
      const { layout, added } = ops.windowRow(s.layout, this._cur, s.selected, this._perPage(), this._cols(), key.computer);
      this._change(layout, { editor: true });
      this._notice("ok", added === 1 ? "Added a window key." : `Added ${added} window keys.`);
    } catch (err) {
      this._notice("error", err.message);
    }
  }

  _createFolder() {
    const s = this._s;
    const input = this.shadowRoot.querySelector("[data-field=new-folder]");
    try {
      const { layout } = ops.addFolder(s.layout, this._cur, s.selected, input?.value || "");
      s.layout = layout;
      this._select(s.selected);
      this._change(layout, { editor: true });
    } catch (err) {
      this._renderFieldError("new-folder-error", err.message);
    }
  }

  _deleteFolder() {
    const s = this._s;
    const key = this._selectedKey();
    if (key?.type !== "folder") return;
    const run = () => {
      this._s.layout = ops.deleteFolder(s.layout, key.folder);
      this._select(null);
      this._change(this._s.layout, { editor: true });
    };
    if (!s.layout.folders[key.folder] || ops.isFolderEmpty(s.layout, key.folder)) run();
    else this._ask(`Delete the folder "${this._folderName(key.folder)}" and everything in it?`, "Delete folder", run);
  }

  _moveToFolder() {
    const s = this._s;
    const target = this.shadowRoot.querySelector("[data-field=move-target]")?.value;
    if (!target) return;
    try {
      const res = ops.moveKeyToFolder(s.layout, this._cur, s.selected, target);
      this._select(null);
      this._change(res.layout, { editor: true });
      this._notice("ok", `Moved to ${this._folderName(target)}, ${this._slotName(res.slot)}.`);
    } catch (err) {
      this._notice("error", err.message);
    }
  }

  /** Build the key's actions from the simple editor's three fields. */
  _applySimpleAction() {
    const s = this._s;
    const root = this.shadowRoot;
    const key = this._selectedKey();
    const before = ops.simpleAction(key.actions) || { data: {} };
    const parsed = ops.parseJsonObject(root.querySelector("[data-field=data]")?.value ?? "");
    s.dataError = parsed.error || "";
    this._renderFieldError("data-error", s.dataError);
    const actions = ops.buildSimpleAction({
      action: root.querySelector("[data-field=svc]")?.value || "",
      entity: root.querySelector("[data-field=entity]")?.value || "",
      data: parsed.error ? before.data : parsed.value,
    });
    this._change(ops.updateKey(s.layout, this._cur, s.selected, { actions }));
  }

  _toggleAdvanced() {
    const s = this._s;
    const key = this._selectedKey();
    if (s.advanced) {
      if (s.advError || !ops.simpleAction(key.actions)) return;
      s.advanced = false;
      s.dataText = null;
    } else {
      s.advanced = true;
      s.advText = JSON.stringify(key.actions ?? [], null, 2);
      s.advError = "";
    }
    this._renderEditor();
  }

  // --- rendering ---

  _build() {
    const root = this.shadowRoot;
    root.innerHTML = `<style>${STYLE}</style>
      <div class="app">
        <header class="bar"><div class="bar-left" id="header"></div><div class="bar-right" id="save"></div></header>
        <div class="content">
          <div id="deckbar"></div>
          <div id="notice" aria-live="polite"></div>
          <div class="main" id="main">
            <section class="deck-col" id="deck"></section>
            <aside class="editor-col" id="editor" aria-label="Key editor"></aside>
          </div>
        </div>
        <div id="dialog"></div>
      </div>`;
    this._r = {
      header: root.getElementById("header"),
      save: root.getElementById("save"),
      bar: root.getElementById("deckbar"),
      notice: root.getElementById("notice"),
      main: root.getElementById("main"),
      deck: root.getElementById("deck"),
      editor: root.getElementById("editor"),
      dialog: root.getElementById("dialog"),
    };
    root.addEventListener("click", (e) => this._onClick(e));
    root.addEventListener("keydown", (e) => this._onKeyDown(e));
    root.addEventListener("input", (e) => this._onInput(e));
    root.addEventListener("change", (e) => this._onChange(e));
    root.addEventListener("dragstart", (e) => this._onDragStart(e));
    root.addEventListener("dragover", (e) => this._onDragOver(e));
    root.addEventListener("dragleave", (e) => this._onDragLeave(e));
    root.addEventListener("dragend", () => this._onDragEnd());
    root.addEventListener("drop", (e) => this._onDrop(e));
    this._renderAll();
  }

  _renderAll() {
    this._renderHeader();
    this._renderSave();
    this._renderBar();
    this._renderNotice();
    this._renderDeck();
    this._renderEditor();
    this._renderConfirm();
  }

  _renderHeader() {
    const menu = this._narrow || this._hass?.dockedSidebar === "always_hidden";
    this._r.header.innerHTML = `${menu ? `<button class="icon-btn" data-act="menu" aria-label="Open the sidebar">${svg(MENU_ICON, "currentColor")}</button>` : ""}<h1>Doofer Deck</h1>`;
  }

  _renderSave() {
    const s = this._s;
    if (!s.layout) {
      this._r.save.innerHTML = "";
      return;
    }
    const dirty = this._dirty();
    const state = s.saving ? "Saving…" : dirty ? "Unsaved changes" : "";
    this._r.save.innerHTML = `<span class="save-state">${state}</span>
      <button class="btn save" data-act="save" title="Save (Ctrl+S)" ${!dirty || s.saving ? "disabled" : ""}>Save</button>`;
  }

  _renderBar() {
    const s = this._s;
    if (!s.decks?.length || !s.serial) {
      this._r.bar.innerHTML = "";
      return;
    }
    const d = s.decks.find((x) => x.serial === s.serial) || s.deck || { serial: s.serial, name: s.serial };
    let html;
    if (s.renaming) {
      html = `<input class="input grow" data-field="deck-name" maxlength="${ops.MAX_LABEL}" value="${esc(d.name)}" aria-label="Deck name">
        <button class="btn primary" data-act="rename-save">Save name</button>
        <button class="btn" data-act="rename-cancel">Cancel</button>`;
    } else {
      const picker =
        s.decks.length > 1
          ? `<select class="input deck-select" data-field="deck" aria-label="Deck">${s.decks
              .map((x) => `<option value="${esc(x.serial)}" ${x.serial === s.serial ? "selected" : ""}>${esc(x.name || x.serial)}</option>`)
              .join("")}</select>`
          : `<span class="deck-name">${esc(d.name || d.serial)}</span>`;
      html = `${picker}
        <span class="dot ${d.online ? "on" : ""}" title="${d.online ? "Online" : "Offline"}"></span>
        <span class="muted">${d.online ? "Online" : "Offline"}${d.model ? ` · ${esc(d.model)}` : ""}</span>
        <span class="grow"></span>
        <button class="btn" data-act="rename">Rename</button>
        <button class="btn danger-text" data-act="remove-deck">Remove</button>`;
    }
    this._r.bar.innerHTML = `<div class="deckbar card">${html}</div>`;
  }

  _renderNotice() {
    const n = this._s.notice;
    this._r.notice.innerHTML = n
      ? `<div class="notice ${n.kind}" role="${n.kind === "error" ? "alert" : "status"}">
          <span class="grow">${esc(n.text)}</span>
          ${n.reload ? `<button class="btn" data-act="reload">Reload</button>` : ""}
          <button class="icon-btn small" data-act="dismiss" aria-label="Dismiss">×</button>
        </div>`
      : "";
  }

  _renderConfirm() {
    const c = this._s.confirm;
    this._r.dialog.innerHTML = c
      ? `<div class="overlay"><div class="dialog card" role="alertdialog" aria-modal="true">
          <p>${esc(c.text)}</p>
          <div class="row end"><button class="btn" data-act="confirm-no">Cancel</button><button class="btn danger" data-act="confirm-yes">${esc(c.yes)}</button></div>
        </div></div>`
      : "";
  }

  _renderDeck() {
    const s = this._s;
    const r = this._r;
    r.main.classList.toggle("single", !s.layout);
    if (s.loadError) {
      r.deck.innerHTML = `<div class="card empty-state"><h2>Couldn't load your decks</h2><p class="muted">${esc(s.loadError)}</p><button class="btn primary" data-act="retry">Try again</button></div>`;
      return;
    }
    if (s.decks === null || s.layoutLoading) {
      r.deck.innerHTML = `<div class="card empty-state"><p class="muted">Loading…</p></div>`;
      return;
    }
    if (!s.decks.length) {
      r.deck.innerHTML = `<div class="card empty-state">
        <div class="big-icon">${svg(this._icons["layout-grid"] || "", "var(--primary-color)", 48)}</div>
        <h2>No deck yet</h2>
        <p>Install the board program next to your deck; it shows up here by itself.</p>
        <p class="muted">This page checks for new decks every few seconds.</p></div>`;
      return;
    }
    if (!s.layout) {
      r.deck.innerHTML = `<div class="card empty-state"><p class="muted">Pick a deck.</p></div>`;
      return;
    }
    const layout = s.layout;
    const fid = this._cur;
    const folder = layout.folders[fid];
    const per = this._perPage();
    const count = ops.pageCount(folder, per, s.extraPages[fid] || 0);
    if (s.page >= count) s.page = count - 1;
    const problems = ops.validateLayout(layout);
    const bad = new Set(problems.filter((p) => p.slot != null).map((p) => `${p.folder}/${p.slot}`));
    const deck = s.deck || {};
    const cols = deck.cols || Math.min(per, 4);

    const crumbs = s.path
      .map(
        (id, i) =>
          `<button class="crumb ${i === s.path.length - 1 ? "current" : ""}" data-act="crumb" data-depth="${i}" data-drop="crumb">${esc(this._folderName(id))}</button>`,
      )
      .join('<span class="sep">›</span>');
    let tabs = "";
    for (let p = 0; p < count; p++) {
      tabs += `<button class="tab ${p === s.page ? "on" : ""}" data-act="page" data-page="${p}" data-drop="page" aria-pressed="${p === s.page}">Page ${p + 1}</button>`;
    }
    if (count < ops.maxPages(per)) tabs += `<button class="tab add" data-act="add-page">+ page</button>`;

    const slots = ops.pageSlots(s.page, per);
    let tiles = "";
    for (let i = 0; i < per; i++) {
      const slot = slots[i];
      if (slot === undefined) {
        tiles += `<div class="key none" aria-hidden="true"></div>`;
        continue;
      }
      const key = folder.keys?.[String(slot)];
      const cls = ["key", key ? "" : "empty", s.selected === slot ? "selected" : "", bad.has(`${fid}/${slot}`) ? "bad" : ""].join(" ");
      if (!key) {
        tiles += `<div class="${cls}" data-act="select" data-slot="${slot}" data-drop="key" tabindex="0" role="button" aria-label="Empty, ${this._slotName(slot)}"><span class="plus">+</span></div>`;
        continue;
      }
      const look = ops.keyLook(key, this._doofer);
      tiles += `<div class="${cls} ${look.disabled ? "disabled" : ""}" data-act="select" data-slot="${slot}" data-drop="key" draggable="true" tabindex="0" role="button"
        aria-label="${esc(look.label || TYPES[key.type]?.name || "Key")}, ${this._slotName(slot)}" title="${esc(look.disabled || "")}">${this._tileInner(key, look)}</div>`;
    }

    let strip = "";
    if (deck.info_bar || deck.touch) {
      const left = Math.floor((deck.touch || 0) / 2);
      const right = (deck.touch || 0) - left;
      const touch = (n) => '<span class="touch"></span>'.repeat(n);
      const path = s.path.map((id) => this._folderName(id)).join(" › ");
      strip = `<div class="strip">${touch(left)}${
        deck.info_bar ? `<div class="infobar"><span class="ib-path">${esc(path)}</span><span>${s.page + 1}/${count}</span></div>` : '<span class="grow"></span>'
      }${touch(right)}</div>`;
    }

    let fill = "";
    if (fid === layout.root && !Object.keys(folder.keys || {}).length) {
      const any = this._doofer.actions.length > 0;
      fill = `<div class="card fill">
        <p><strong>This deck has no keys yet.</strong> ${any ? "Put every Doofer action on it, in Doofer's order, or add keys one by one." : "Add keys one by one, or install Doofer to fill it with your PC's actions."}</p>
        <button class="btn primary" data-act="from-doofer" ${any ? "" : "disabled"}>Fill from Doofer</button></div>`;
    }

    let list = "";
    if (problems.length) {
      const paths = ops.folderPaths(layout);
      list = `<div class="card problems"><strong>${problems.length === 1 ? "1 problem" : `${problems.length} problems`} to fix before saving</strong><ul>${problems
        .slice(0, 8)
        .map(
          (p) =>
            `<li><span>${esc(p.folder ? paths.get(p.folder) || p.folder : "Layout")}${p.slot != null ? `, ${this._slotName(p.slot)}` : ""}: ${esc(p.message)}</span>${
              p.folder && layout.folders[p.folder] ? `<button class="link" data-act="goto" data-folder="${esc(p.folder)}" data-slot="${p.slot ?? ""}">Show</button>` : ""
            }</li>`,
        )
        .join("")}</ul>${problems.length > 8 ? `<p class="muted">…and ${problems.length - 8} more.</p>` : ""}</div>`;
    }

    r.deck.innerHTML = `
      <div class="nav">
        ${s.path.length > 1 ? `<button class="btn" data-act="up">${svg(this._icons["arrow-left"] || "", "currentColor", 16)} Back</button>` : ""}
        <nav class="crumbs" aria-label="Folder">${crumbs}</nav>
      </div>
      <div class="tabs" role="toolbar" aria-label="Pages">${tabs}</div>
      <div class="device" style="--cols:${cols}">
        <div class="grid">${tiles}</div>
        ${strip}
      </div>
      <p class="hint muted">Click a key to change it, or an empty slot to add one. Drag keys to move them; drop on a page or folder name to move them there. Double-click a folder to open it.</p>
      ${fill}${list}`;
  }

  _tileInner(key, look, size = 34) {
    const icon = look.icon ? this._icons[look.icon] : key.type === "doofer" && look.kind ? this._kinds[look.kind] : "";
    return `<span class="glyph">${icon ? svg(icon, look.color, size) : ""}</span><span class="label">${esc(look.label)}</span>${
      look.disabled ? `<span class="warn" title="${esc(look.disabled)}">!</span>` : ""
    }`;
  }

  _renderPreview() {
    const el = this.shadowRoot.getElementById("preview");
    const key = this._selectedKey();
    if (el && key) {
      const look = ops.keyLook(key, this._doofer);
      el.className = `key preview ${look.disabled ? "disabled" : ""}`;
      el.innerHTML = this._tileInner(key, look, 44);
    }
    // A label placeholder follows the key's default label.
    const label = this.shadowRoot.querySelector("[data-field=label]");
    if (label && key) label.placeholder = ops.keyLook({ ...key, label: "" }, this._doofer).label || "No label";
  }

  _renderFieldError(id, text) {
    const el = this.shadowRoot.getElementById(id);
    if (el) el.textContent = text || "";
  }

  _renderEditor() {
    const s = this._s;
    const r = this._r;
    if (!s.layout) {
      r.editor.innerHTML = "";
      return;
    }
    if (s.selected == null) {
      r.editor.innerHTML = `<div class="card editor"><p class="muted">Pick a key to change it, or an empty slot to add a key.</p></div>`;
      return;
    }
    const key = this._selectedKey();
    if (!key) {
      r.editor.innerHTML = `<div class="card editor">${this._addHtml()}</div>`;
      return;
    }
    const look = ops.keyLook(key, this._doofer);
    const dflt = ops.keyLook({ ...key, label: "" }, this._doofer).label;
    r.editor.innerHTML = `<div class="card editor">
      <div class="ed-head">
        <div class="key preview ${look.disabled ? "disabled" : ""}" id="preview">${this._tileInner(key, look, 44)}</div>
        <div class="grow"><h2>${esc(TYPES[key.type].name)}</h2><div class="muted">${esc(this._folderName(this._cur))}, ${this._slotName(s.selected)}</div></div>
        <button class="icon-btn small" data-act="close" aria-label="Close">×</button>
      </div>
      ${this._typeHtml(key)}
      <div class="field">
        <label for="f-label">Label</label>
        <input class="input" id="f-label" data-field="label" maxlength="${ops.MAX_LABEL}" value="${esc(key.label || "")}" placeholder="${esc(dflt || "No label")}">
      </div>
      <div class="field"><span class="flabel">Colour</span><div class="swatches">${this._swatchesHtml(key, look)}</div></div>
      <div class="field">
        <label for="f-icon">Icon</label>
        <input class="input" id="f-icon" data-field="icon-query" type="search" placeholder="Search icons" value="${esc(s.iconQuery)}">
        <div class="icons" id="icon-grid">${this._iconGridHtml(key)}</div>
      </div>
      ${this._moveHtml(key)}
      ${this._tryHtml(key)}
      <div class="row">${
        key.type === "folder"
          ? `<button class="btn danger" data-act="delete-folder">Delete folder</button>`
          : `<button class="btn danger" data-act="delete-key">Delete key</button>`
      }</div>
    </div>`;
  }

  _addHtml() {
    const s = this._s;
    if (s.addingFolder) {
      return `<h2>New folder</h2>
        <div class="field"><label for="f-nf">Folder name</label>
        <input class="input" id="f-nf" data-field="new-folder" maxlength="${ops.MAX_LABEL}" placeholder="Games">
        <div class="field-error" id="new-folder-error"></div></div>
        <p class="muted">The folder starts with a Back key.</p>
        <div class="row end"><button class="btn" data-act="folder-cancel">Cancel</button><button class="btn primary" data-act="folder-create">Create folder</button></div>`;
    }
    const full = Object.keys(s.layout.folders).length >= ops.MAX_FOLDERS;
    return `<h2>Add a key</h2><p class="muted">${esc(this._folderName(this._cur))}, ${this._slotName(s.selected)}</p>
      <div class="choices">${["doofer", "action", "folder", "back", "window"]
        .map(
          (t) =>
            `<button class="choice" data-act="add" data-type="${t}" ${t === "folder" && full ? "disabled" : ""}><strong>${TYPES[t].name}</strong><span class="muted">${
              t === "folder" && full ? `A deck holds at most ${ops.MAX_FOLDERS} folders.` : TYPES[t].hint
            }</span></button>`,
        )
        .join("")}</div>`;
  }

  _swatchesHtml(key, look) {
    const cur = key.color || "";
    const none = `<button class="swatch none ${cur ? "" : "on"}" data-act="color" data-color="" title="${look.power ? "None (gold, as a power action)" : "None"}" aria-label="No colour" aria-pressed="${!cur}"></button>`;
    return (
      none +
      ops.COLOR_NAMES.map(
        (c) =>
          `<button class="swatch ${cur === c ? "on" : ""}" data-act="color" data-color="${c}" style="--c:${ops.COLORS[c]}" title="${c}" aria-label="${c}" aria-pressed="${cur === c}"></button>`,
      ).join("")
    );
  }

  _iconGridHtml(key) {
    const q = this._s.iconQuery.trim().toLowerCase();
    const look = ops.keyLook(key, this._doofer);
    const names = Object.keys(this._icons)
      .filter((n) => !q || n.includes(q))
      .sort();
    const cur = key.icon || "";
    const none = !q ? `<button class="icon-choice ${cur ? "" : "on"}" data-act="icon" data-icon="" title="No icon (default)" aria-label="No icon">—</button>` : "";
    const items = names
      .map(
        (n) =>
          `<button class="icon-choice ${cur === n ? "on" : ""}" data-act="icon" data-icon="${esc(n)}" title="${esc(n)}" aria-label="${esc(n)}">${svg(this._icons[n], look.color, 22)}</button>`,
      )
      .join("");
    if (!Object.keys(this._icons).length) return `<p class="muted">Loading icons…</p>`;
    return none + items + (names.length ? "" : `<p class="muted">No icon called "${esc(q)}".</p>`);
  }

  _renderIconGrid() {
    const el = this.shadowRoot.getElementById("icon-grid");
    const key = this._selectedKey();
    if (el && key) el.innerHTML = this._iconGridHtml(key);
  }

  _typeHtml(key) {
    switch (key.type) {
      case "doofer":
        return this._dooferHtml(key);
      case "action":
        return this._actionHtml(key);
      case "folder":
        return `<div class="field"><label for="f-fn">Folder name</label>
          <div class="row"><input class="input grow" id="f-fn" data-field="folder-name" maxlength="${ops.MAX_LABEL}" value="${esc(this._s.layout.folders[key.folder]?.name ?? "")}">
          <button class="btn" data-act="open-folder">Open</button></div></div>`;
      case "back":
        return `<p class="muted">Goes up one folder.</p>`;
      case "window":
        return this._windowHtml(key);
      default:
        return "";
    }
  }

  _dooferHtml(key) {
    const actions = this._doofer.actions;
    const selected = actions.find((a) => a.computer === key.computer && a.key === key.action);
    const groups = new Map();
    for (const a of actions) {
      if (!groups.has(a.computerName)) groups.set(a.computerName, []);
      groups.get(a.computerName).push(a);
    }
    let options = `<option value="" ${key.action ? "" : "selected"} disabled>Choose an action…</option>`;
    if (key.action && !selected) options += `<option value="" selected disabled>Missing: ${esc(key.action)}</option>`;
    for (const [pc, list] of groups) {
      options += `<optgroup label="${esc(pc)}${this._doofer.online[list[0].computer] ? "" : " (offline)"}">${list
        .map(
          (a) =>
            `<option value="${esc(`${a.computer}/${a.key}`)}" ${a === selected ? "selected" : ""}>${esc(a.name)}${a.state === "approved" ? "" : a.state === "pending" ? " — waiting for approval" : " — not ready"}</option>`,
        )
        .join("")}</optgroup>`;
    }
    const look = ops.keyLook(key, this._doofer);
    let status = "";
    if (selected) {
      const ok = !look.disabled;
      status = `<p class="status ${ok ? "ok" : "warn"}">${esc(ok ? RUN_STATE.approved : look.disabled)}</p>`;
    } else if (key.action) {
      status = `<p class="status warn">This action is not in Doofer any more.</p>`;
    }
    let params = "";
    if (selected?.params.length) {
      params = selected.params
        .map((p) => {
          const v = key.params?.[p.name] ?? "";
          const num = p.type !== "string";
          return `<div class="field"><label for="f-p-${esc(p.name)}">${esc(p.name)}${selected.needsValues ? "" : " (optional)"}</label>
            <input class="input" id="f-p-${esc(p.name)}" data-field="param" data-name="${esc(p.name)}" data-kind="${p.type}" type="${num ? "number" : "text"}" ${p.type === "int" ? 'step="1"' : num ? 'step="any"' : ""} value="${esc(v)}"></div>`;
        })
        .join("");
    } else if (key.params && Object.keys(key.params).length) {
      // Doofer lists an action's values; with none listed only values saved
      // before are shown, so they can be cleared.
      params = `<div class="field"><label for="f-pt">Values${selected?.needsValues ? "" : " (optional)"}</label>
        <textarea class="input mono" id="f-pt" data-field="params-text" rows="2" placeholder="level=30">${esc(ops.paramsText(key.params))}</textarea>
        <div class="muted small">One per line: name=value.</div></div>`;
    }
    const none = actions.length
      ? ""
      : `<p class="muted">No Doofer actions found. Install Doofer in Home Assistant and approve its actions on the PC.</p>`;
    return `<div class="field"><label for="f-da">Doofer action</label>
      <select class="input" id="f-da" data-field="doofer-action">${options}</select>${status}${none}</div>${params}`;
  }

  _windowHtml(key) {
    const sw = this._doofer.switchers || {};
    const pcs = this._switcherPcs();
    let options = `<option value="" ${key.computer ? "" : "selected"} disabled>Choose a PC…</option>`;
    if (key.computer && !sw[key.computer]) options += `<option value="" selected disabled>Missing: ${esc(key.computer)}</option>`;
    for (const pc of pcs) {
      const name = sw[pc].computerName + (this._doofer.online[pc] ? "" : " (offline)");
      options += `<option value="${esc(pc)}" ${pc === key.computer ? "selected" : ""}>${esc(name)}</option>`;
    }
    let places = "";
    for (let n = 1; n <= ops.MAX_WINDOW_POSITION; n++) {
      places += `<option value="${n}" ${n === key.position ? "selected" : ""}>${n === 1 ? "1 (the window in front)" : n}</option>`;
    }
    const look = ops.keyLook(key, this._doofer);
    let status = "";
    if (key.computer && sw[key.computer]) {
      status = look.window
        ? `<p class="status ok">Now: ${esc(look.window.title)}</p>`
        : `<p class="status warn">${esc(look.disabled)}</p>`;
    }
    const none = pcs.length
      ? ""
      : `<p class="muted">No window switcher found. In Doofer, add an action of the kind "Window switcher" to a PC and approve it there.</p>`;
    return `<div class="field"><label for="f-wpc">PC</label>
        <select class="input" id="f-wpc" data-field="window-pc">${options}</select>${status}${none}</div>
      <div class="field"><label for="f-wpos">Place in the Alt-Tab list</label>
        <select class="input" id="f-wpos" data-field="window-position">${places}</select>
        <div class="muted small">On the deck the key shows that window's icon and title, and brings it to the front. With fewer windows open it stays dark.</div></div>
      <div class="row"><button class="btn" data-act="window-row" ${key.computer ? "" : "disabled"}>Fill this row with windows</button></div>`;
  }

  _actionHtml(key) {
    const s = this._s;
    const simple = ops.simpleAction(key.actions);
    if (s.advanced || !simple) {
      const text = s.advText ?? JSON.stringify(key.actions ?? [], null, 2);
      return `<div class="field"><label for="f-adv">Actions (JSON)</label>
        <textarea class="input mono" id="f-adv" data-field="adv" rows="8" spellcheck="false">${esc(text)}</textarea>
        <div class="field-error" id="adv-error">${esc(s.advError)}</div>
        <div class="muted small">A list of actions, as in a script. Home Assistant checks them when you save.</div></div>
        <div class="row"><button class="btn" data-act="advanced" ${simple && !s.advError ? "" : "disabled"}>Simple editor</button>
        ${simple ? "" : '<span class="muted small">These actions need the JSON editor.</span>'}</div>`;
    }
    const services = [];
    for (const [domain, list] of Object.entries(this._hass?.services || {})) {
      for (const name of Object.keys(list)) services.push(`${domain}.${name}`);
    }
    services.sort();
    const dataText = s.dataText ?? (Object.keys(simple.data).length ? JSON.stringify(simple.data, null, 2) : "");
    return `<div class="field"><label for="f-svc">Action</label>
        <input class="input" id="f-svc" data-field="svc" list="dd-services" value="${esc(simple.action)}" placeholder="light.toggle" autocomplete="off" spellcheck="false">
        <datalist id="dd-services">${services.map((x) => `<option value="${esc(x)}"></option>`).join("")}</datalist>
        <div class="muted small" id="svc-hint">${esc(this._serviceHint(simple.action))}</div></div>
      <div class="field"><label for="f-ent">Entity (optional)</label>
        <input class="input" id="f-ent" data-field="entity" list="dd-entities" value="${esc(simple.entity)}" placeholder="light.desk" autocomplete="off" spellcheck="false">
        <datalist id="dd-entities">${this._entityOptions(simple.action)}</datalist></div>
      <div class="field"><label for="f-data">Data (optional, JSON)</label>
        <textarea class="input mono" id="f-data" data-field="data" rows="3" spellcheck="false" placeholder='{"brightness_pct": 50}'>${esc(dataText)}</textarea>
        <div class="field-error" id="data-error">${esc(s.dataError)}</div></div>
      <div class="row"><button class="btn" data-act="advanced">Advanced (JSON)</button></div>`;
  }

  _serviceHint(action) {
    const [domain, name] = String(action || "").split(".");
    const info = this._hass?.services?.[domain]?.[name];
    if (!info) return action && !action.includes("{{") ? "Not an action Home Assistant knows yet." : "";
    return info.name || info.description || "";
  }

  _renderServiceHint(action) {
    this._renderFieldError("svc-hint", this._serviceHint(action));
  }

  _entityOptions(action) {
    const ids = ops.entitiesForService(Object.keys(this._hass?.states || {}), action);
    return ids
      .map((id) => {
        const name = this._hass.states[id]?.attributes?.friendly_name;
        return `<option value="${esc(id)}">${name ? esc(name) : ""}</option>`;
      })
      .join("");
  }

  _renderEntityList(action) {
    const el = this.shadowRoot.getElementById("dd-entities");
    if (el) el.innerHTML = this._entityOptions(action);
  }

  _moveHtml(key) {
    const s = this._s;
    const paths = ops.folderPaths(s.layout);
    const targets = Object.keys(s.layout.folders).filter((id) => id !== this._cur && ops.canMoveTo(key, id));
    if (!targets.length) return "";
    targets.sort((a, b) => paths.get(a).localeCompare(paths.get(b)));
    return `<div class="field"><label for="f-move">Move to folder</label>
      <div class="row"><select class="input grow" id="f-move" data-field="move-target">${targets
        .map((id) => `<option value="${esc(id)}">${esc(paths.get(id))}</option>`)
        .join("")}</select><button class="btn" data-act="move">Move</button></div></div>`;
  }

  _tryHtml(key) {
    if (!["action", "doofer", "window"].includes(key.type)) return "";
    const dirty = this._dirty();
    return `<div class="field"><div class="row"><button class="btn" data-act="try" ${dirty || this._s.tryResult === "running" ? "disabled" : ""}>Try it</button>
      <span class="muted small">${dirty ? "Save first; Try it runs the saved key." : "Runs the saved key now."}</span></div>
      <div id="try-result">${this._tryResultHtml()}</div></div>`;
  }

  _tryResultHtml() {
    const t = this._s.tryResult;
    if (!t) return "";
    if (t === "running") return `<p class="muted">Running…</p>`;
    const ok = t.status === "ok";
    return `<p class="status ${ok ? "ok" : "bad"}">${ok ? "It ran." : `It failed${t.error ? `: ${esc(t.error)}` : "."}`}</p>${
      t.output ? `<pre class="output">${esc(t.output)}</pre>` : ""
    }`;
  }

  _renderTry() {
    const key = this._selectedKey();
    const wrap = this.shadowRoot.getElementById("try-result")?.parentElement;
    if (wrap && key) wrap.outerHTML = this._tryHtml(key);
  }
}

const STYLE = `
:host {
  display: block;
  min-height: 100vh;
  background: var(--primary-background-color, #fafafa);
  color: var(--primary-text-color, #212121);
  font-family: var(--paper-font-body1_-_font-family, var(--ha-font-family-body, Roboto, system-ui, sans-serif));
  font-size: 14px;
  --dd-tile: ${ops.TILE};
  --dd-radius: 12px;
}
* { box-sizing: border-box; }
h1 { font-size: 20px; font-weight: 400; margin: 0; }
h2 { font-size: 16px; font-weight: 500; margin: 0 0 4px; }
p { margin: 8px 0; }
.bar {
  position: sticky; top: 0; z-index: 2;
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  height: var(--header-height, 56px); padding: 0 12px 0 16px;
  background: var(--app-header-background-color, var(--primary-color, #03a9f4));
  color: var(--app-header-text-color, var(--text-primary-color, #fff));
}
.bar-left, .bar-right { display: flex; align-items: center; gap: 8px; min-width: 0; }
.save-state { font-size: 13px; opacity: .9; white-space: nowrap; }
.btn.save { background: var(--text-primary-color, #fff); color: var(--primary-color, #03a9f4); border-color: transparent; font-weight: 500; }
.btn.save:disabled { background: transparent; color: inherit; border-color: currentColor; opacity: .5; }
.content { padding: 16px; max-width: 1200px; margin: 0 auto; }
.card {
  background: var(--card-background-color, #fff);
  border: 1px solid var(--divider-color, #e0e0e0);
  border-radius: var(--ha-card-border-radius, 12px);
  padding: 16px;
}
.muted { color: var(--secondary-text-color, #727272); }
.small { font-size: 12px; }
.grow { flex: 1; min-width: 0; }
.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.row.end { justify-content: flex-end; }
.btn, .icon-btn, .tab, .crumb, .choice, .link, .swatch, .icon-choice { font: inherit; cursor: pointer; }
.btn {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 6px 14px; min-height: 36px; border-radius: 8px;
  border: 1px solid var(--divider-color, #ccc); background: transparent; color: inherit;
}
.btn:hover:not(:disabled) { background: rgba(127,127,127,.12); }
.btn:disabled, .choice:disabled { opacity: .45; cursor: default; }
.btn.primary { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); border-color: transparent; }
.btn.danger { color: var(--error-color, #db4437); border-color: var(--error-color, #db4437); }
.btn.danger-text { color: var(--error-color, #db4437); border-color: transparent; }
.dialog .btn.danger { background: var(--error-color, #db4437); color: #fff; }
.icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; border: 0; border-radius: 50%; background: transparent; color: inherit; font-size: 22px; line-height: 1; }
.icon-btn.small { width: 32px; height: 32px; font-size: 20px; }
.icon-btn:hover { background: rgba(127,127,127,.15); }
.link { border: 0; background: none; color: var(--primary-color, #03a9f4); padding: 0 4px; text-decoration: underline; }
:focus-visible { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: 2px; }
.input {
  width: 100%; padding: 8px 10px; min-height: 38px; font: inherit;
  color: var(--primary-text-color, #212121);
  background: var(--secondary-background-color, var(--primary-background-color, #f5f5f5));
  border: 1px solid var(--divider-color, #ccc); border-radius: 8px;
}
.input:focus { outline: none; border-color: var(--primary-color, #03a9f4); }
textarea.input { resize: vertical; }
.mono { font-family: var(--code-font-family, ui-monospace, Consolas, monospace); font-size: 13px; }
select.input { width: auto; max-width: 100%; }
.field select.input { width: 100%; }
.row select.input.grow { width: auto; }
.field { margin: 14px 0; }
.field > label, .flabel { display: block; font-weight: 500; margin-bottom: 6px; }
.field-error { color: var(--error-color, #db4437); font-size: 12px; min-height: 0; margin-top: 4px; }
.field-error:empty { display: none; }
.deckbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 12px; margin-bottom: 12px; }
.deckbar .input.grow { width: auto; }
.deck-name { font-size: 16px; font-weight: 500; }
.deck-select { font-size: 15px; font-weight: 500; }
.dot { width: 10px; height: 10px; border-radius: 50%; background: var(--disabled-text-color, #9e9e9e); flex: none; }
.dot.on { background: var(--success-color, #43a047); }
.notice { display: flex; align-items: center; gap: 8px; padding: 8px 8px 8px 14px; margin-bottom: 12px; border-radius: 8px; border: 1px solid var(--divider-color, #ccc); background: var(--card-background-color, #fff); }
.notice.error { border-color: var(--error-color, #db4437); color: var(--error-color, #db4437); }
.notice.ok { border-color: var(--success-color, #43a047); }
.main { display: grid; grid-template-columns: minmax(0, 1fr) minmax(300px, 380px); gap: 16px; align-items: start; }
.main.single { grid-template-columns: minmax(0, 1fr); }
.main.single .editor-col { display: none; }
:host([narrow]) .main { grid-template-columns: minmax(0, 1fr); }
@media (max-width: 870px) { .main { grid-template-columns: minmax(0, 1fr); } .content { padding: 12px; } }
.editor-col { position: sticky; top: calc(var(--header-height, 56px) + 16px); max-height: calc(100vh - var(--header-height, 56px) - 32px); overflow: auto; border-radius: var(--ha-card-border-radius, 12px); }
:host([narrow]) .editor-col { position: static; max-height: none; overflow: visible; }
@media (max-width: 870px) { .editor-col { position: static; max-height: none; overflow: visible; } }
.empty-state { text-align: center; padding: 40px 16px; }
.big-icon { margin-bottom: 8px; }
.nav { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.crumbs { display: flex; align-items: center; flex-wrap: wrap; gap: 2px; }
.crumb { border: 1px dashed transparent; background: none; color: var(--primary-color, #03a9f4); padding: 4px 6px; border-radius: 6px; }
.crumb.current { color: var(--primary-text-color, #212121); font-weight: 500; cursor: default; }
.crumb.over, .tab.over { border-color: var(--primary-color, #03a9f4); background: rgba(127,127,127,.12); }
.sep { color: var(--secondary-text-color, #727272); }
.tabs { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
.tab { padding: 4px 12px; min-height: 32px; border-radius: 16px; border: 1px solid var(--divider-color, #ccc); background: transparent; color: inherit; }
.tab.on { background: var(--primary-color, #03a9f4); border-color: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
.tab.add { border-style: dashed; color: var(--secondary-text-color, #727272); }
.device {
  width: 100%; max-width: calc(var(--cols) * 104px + 40px); margin: 0 auto;
  background: #0d1318; border-radius: 22px; padding: 18px;
  box-shadow: 0 6px 18px rgba(0,0,0,.25), inset 0 0 0 1px rgba(255,255,255,.05);
}
.grid { display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); gap: 10px; }
.key {
  position: relative; aspect-ratio: 1; border-radius: var(--dd-radius);
  background: var(--dd-tile); color: #e6edf3;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  padding: 6px; cursor: pointer; user-select: none; overflow: hidden;
  border: 2px solid transparent; transition: border-color .1s, transform .1s;
}
.key:hover { border-color: rgba(255,255,255,.18); }
.key.selected { border-color: var(--primary-color, #03a9f4); box-shadow: 0 0 0 2px var(--primary-color, #03a9f4); }
.key.bad { border-color: var(--error-color, #db4437); border-style: dashed; }
.key.empty { background: transparent; border: 2px dashed rgba(255,255,255,.18); }
.key.empty.selected { border-color: var(--primary-color, #03a9f4); }
.key.none { background: transparent; border: 0; cursor: default; }
.key.dragging { opacity: .4; }
.key.over { border-color: var(--primary-color, #03a9f4); transform: scale(1.04); }
.plus { font-size: 26px; color: rgba(255,255,255,.3); }
.key.empty:hover .plus { color: rgba(255,255,255,.6); }
.glyph { display: flex; height: 50%; align-items: center; justify-content: center; }
.glyph svg { width: auto; height: 100%; max-height: 40px; }
.label { font-size: 11px; line-height: 1.2; max-width: 100%; text-align: center; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; word-break: break-word; }
.key.disabled .glyph, .key.disabled .label { opacity: .5; }
.warn { position: absolute; top: 4px; right: 6px; width: 16px; height: 16px; border-radius: 50%; background: #f5cf5e; color: #1f2d3a; font: 700 11px/16px sans-serif; text-align: center; }
.strip { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
.touch { width: 28px; height: 28px; flex: none; border-radius: 50%; border: 2px solid rgba(255,255,255,.22); background: #161f27; }
.infobar { flex: 1; min-width: 0; display: flex; justify-content: space-between; gap: 8px; padding: 6px 10px; border-radius: 6px; background: #05090c; color: #9fb0bf; font: 12px/1.3 ui-monospace, Consolas, monospace; }
.ib-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hint { font-size: 12px; text-align: center; margin: 10px 0 12px; }
.fill, .problems { margin-top: 12px; }
.problems { border-color: var(--error-color, #db4437); }
.problems ul { margin: 8px 0 0; padding-left: 18px; }
.problems li { margin: 4px 0; }
.editor h2 { margin-bottom: 2px; }
.ed-head { display: flex; align-items: center; gap: 12px; }
.key.preview { width: 84px; flex: none; cursor: default; }
.key.preview:hover { border-color: transparent; }
.key.preview .label { font-size: 12px; }
.choices { display: grid; gap: 8px; margin-top: 12px; }
.choice { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; text-align: left; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--divider-color, #ccc); background: transparent; color: inherit; }
.choice:hover:not(:disabled) { border-color: var(--primary-color, #03a9f4); }
.swatches { display: flex; flex-wrap: wrap; gap: 8px; }
.swatch { width: 30px; height: 30px; border-radius: 50%; border: 2px solid var(--divider-color, #ccc); background: var(--c); padding: 0; }
.swatch.none { background: linear-gradient(135deg, transparent 45%, var(--error-color, #db4437) 45%, var(--error-color, #db4437) 55%, transparent 55%), var(--dd-tile); }
.swatch.on { box-shadow: 0 0 0 2px var(--card-background-color, #fff), 0 0 0 4px var(--primary-text-color, #212121); }
.icons { display: grid; grid-template-columns: repeat(auto-fill, minmax(40px, 1fr)); gap: 6px; margin-top: 8px; max-height: 200px; overflow: auto; padding: 2px; }
.icon-choice { height: 40px; border-radius: 8px; border: 2px solid transparent; background: var(--dd-tile); color: #e6edf3; display: flex; align-items: center; justify-content: center; padding: 0; }
.icon-choice.on { border-color: var(--primary-color, #03a9f4); }
.icon-choice:hover { border-color: rgba(127,127,127,.5); }
.status { font-size: 13px; margin: 6px 0 0; }
.status.ok { color: var(--success-color, #43a047); }
.status.warn { color: var(--warning-color, #ffa600); }
.status.bad { color: var(--error-color, #db4437); }
.output { max-height: 160px; overflow: auto; padding: 8px; border-radius: 6px; background: var(--secondary-background-color, var(--primary-background-color, #f5f5f5)); font-size: 12px; white-space: pre-wrap; }
.overlay { position: fixed; inset: 0; z-index: 10; background: rgba(0,0,0,.45); display: flex; align-items: center; justify-content: center; padding: 16px; }
.dialog { max-width: 420px; width: 100%; box-shadow: 0 10px 30px rgba(0,0,0,.3); }
`;

if (!customElements.get("doofer-deck-panel")) customElements.define("doofer-deck-panel", DooferDeckPanel);
