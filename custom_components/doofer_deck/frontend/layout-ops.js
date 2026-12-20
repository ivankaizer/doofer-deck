// Pure operations on a Doofer Deck layout (no DOM). The panel imports these;
// tests_js/layout-ops.test.mjs covers them.
//
// A layout is stored exactly as custom_components/doofer_deck/layout.py
// expects it:
//   {root: "root", folders: {id: {name, keys: {"0": KEY, ...}}}}
// Slots are string keys "0".."63"; slot n is on page n // keysPerPage.
//
// Every operation that changes a layout returns a new layout and leaves its
// input alone, so the panel can compare against the saved copy.

export const ROOT = "root";
export const MAX_SLOTS = 64;
export const MAX_FOLDERS = 64;
export const MAX_LABEL = 32;
export const MAX_ICON = 64;
export const FOLDER_RE = /^[a-z0-9_]{1,32}$/;
export const COMPUTER_RE = /^[0-9a-f]{16}$/;
export const DOOFER_ACTION_RE = /^[a-z0-9_]{1,64}$/;
export const KEY_TYPES = ["action", "doofer", "folder", "back", "window"];
// A window key shows the window at a place of a PC's Alt-Tab list (Doofer's
// window switcher lists the first 8).
export const MAX_WINDOW_POSITION = 8;

// The deck's palette, in const.py's order.
export const COLORS = {
  red: "#ff8a8e",
  orange: "#ffa860",
  yellow: "#f5cf5e",
  green: "#5fd39b",
  teal: "#4fd1d9",
  blue: "#8fbbf5",
  purple: "#c4a1f5",
  pink: "#f58fc9",
  gold: "#e8c876",
  gray: "#8b98a5",
};
export const COLOR_NAMES = Object.keys(COLORS);
// Accent for a key without a colour.
export const NO_COLOR = "#dfe6ee";
export const TILE = "#1f2d3a";

// Fields each key type may hold (layout.py's schemas refuse anything else).
const LOOK_FIELDS = ["label", "color", "icon"];
const KEY_FIELDS = {
  action: ["type", "actions", ...LOOK_FIELDS],
  doofer: ["type", "computer", "action", "params", ...LOOK_FIELDS],
  folder: ["type", "folder", ...LOOK_FIELDS],
  back: ["type", ...LOOK_FIELDS],
  window: ["type", "computer", "position", ...LOOK_FIELDS],
};

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function emptyLayout() {
  return { root: ROOT, folders: { [ROOT]: { name: "Home", keys: {} } } };
}

// --- pages ---

export function pageOf(slot, perPage) {
  return Math.floor(Number(slot) / perPage);
}

/** How many pages a deck with perPage keys can have at most. */
export function maxPages(perPage) {
  return Math.ceil(MAX_SLOTS / perPage);
}

/** The slots shown on a page: [first, ..., last], cut at slot 63. */
export function pageSlots(page, perPage) {
  const out = [];
  for (let s = page * perPage; s < Math.min((page + 1) * perPage, MAX_SLOTS); s++) out.push(s);
  return out;
}

export function usedSlots(folder) {
  return Object.keys(folder?.keys || {})
    .map(Number)
    .sort((a, b) => a - b);
}

/** Pages a folder needs for its keys (at least 1), plus `extra` empty ones
 * the user added, never more than the deck can page through. */
// The pages a folder shows: as many as its keys need, or at least `atLeast`
// (pages added with "+ page" and not filled yet).
export function pageCount(folder, perPage, atLeast = 0) {
  const used = usedSlots(folder);
  const needed = used.length ? pageOf(used[used.length - 1], perPage) + 1 : 1;
  return Math.min(Math.max(needed, atLeast, 1), maxPages(perPage));
}

// --- keys ---

export function getKey(layout, folderId, slot) {
  return layout.folders[folderId]?.keys?.[String(slot)];
}

/** The first empty slot in [from, to), or -1. */
export function firstFreeSlot(folder, from = 0, to = MAX_SLOTS) {
  const keys = folder?.keys || {};
  for (let s = Math.max(0, from); s < Math.min(to, MAX_SLOTS); s++) {
    if (!(String(s) in keys)) return s;
  }
  return -1;
}

/** A key without empty look fields, empty params or fields its type can't hold. */
export function normalizeKey(key) {
  const out = {};
  const allowed = KEY_FIELDS[key.type] || Object.keys(key);
  for (const field of allowed) {
    if (!(field in key)) continue;
    const v = key[field];
    if (LOOK_FIELDS.includes(field) && (v === "" || v == null)) continue;
    if (field === "params" && (v == null || (typeof v === "object" && !Object.keys(v).length))) continue;
    out[field] = clone(v);
  }
  return out;
}

/** A new key of a type, as the editor starts it (folder keys come from addFolder).
 * A window key takes {computer, position} from opts. */
export function newKey(type, opts = {}) {
  switch (type) {
    case "window":
      return { type: "window", computer: opts.computer || "", position: opts.position || 1 };
    case "doofer":
      return { type: "doofer", computer: "", action: "" };
    case "action":
      return { type: "action", actions: [{ action: "" }] };
    case "back":
      return { type: "back" };
    default:
      throw new Error(`Unknown key type ${type}`);
  }
}

export function setKey(layout, folderId, slot, key) {
  const out = clone(layout);
  const folder = out.folders[folderId];
  if (!folder) throw new Error(`No folder ${folderId}`);
  folder.keys = folder.keys || {};
  folder.keys[String(slot)] = normalizeKey(key);
  return out;
}

/** Merge a patch into a key; a field set to undefined or "" is dropped. */
export function updateKey(layout, folderId, slot, patch) {
  const key = getKey(layout, folderId, slot);
  if (!key) throw new Error(`No key ${slot} in ${folderId}`);
  const merged = { ...key, ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete merged[k];
  return setKey(layout, folderId, slot, merged);
}

/** Move a key to another slot of the same folder; swap if the slot is taken. */
export function moveKey(layout, folderId, from, to) {
  from = String(from);
  to = String(to);
  if (from === to) return layout;
  checkSlot(to);
  const out = clone(layout);
  const keys = out.folders[folderId].keys;
  const moving = keys[from];
  if (!moving) return layout;
  const there = keys[to];
  keys[to] = moving;
  if (there) keys[from] = there;
  else delete keys[from];
  return out;
}

/** Whether a key may go into a folder (a folder key can't go into the folder it opens). */
export function canMoveTo(key, toFolderId) {
  return !(key?.type === "folder" && key.folder === toFolderId);
}

/** Move a key into another folder's first free slot. Returns {layout, slot};
 * throws an Error with a user-facing message when it can't. */
export function moveKeyToFolder(layout, fromFolderId, slot, toFolderId, from = 0, to = MAX_SLOTS) {
  const key = getKey(layout, fromFolderId, slot);
  if (!key) throw new Error("There is no key there.");
  if (!layout.folders[toFolderId]) throw new Error("That folder is not there.");
  if (!canMoveTo(key, toFolderId)) throw new Error("A folder can't hold the key that opens it.");
  const free = firstFreeSlot(layout.folders[toFolderId], from, to);
  if (fromFolderId === toFolderId) {
    // Same folder, another range of slots: "move to page".
    if (free < 0) throw new Error("That page is full.");
    return { layout: moveKey(layout, fromFolderId, slot, free), slot: free };
  }
  if (free < 0) throw new Error(`${layout.folders[toFolderId].name} is full.`);
  const out = clone(layout);
  delete out.folders[fromFolderId].keys[String(slot)];
  out.folders[toFolderId].keys = out.folders[toFolderId].keys || {};
  out.folders[toFolderId].keys[String(free)] = clone(key);
  return { layout: out, slot: free };
}

/** Window keys for a whole row of a page: the row holding `slot`, its
 * columns showing windows 1, 2, ... of a PC. Keys already in the row stay.
 * Returns {layout, added}; throws when the row has no free slot. */
export function windowRow(layout, folderId, slot, perPage, cols, computer) {
  const folder = layout.folders[folderId];
  if (!folder) throw new Error("That folder is not there.");
  if (!COMPUTER_RE.test(computer || "")) throw new Error("Pick a PC.");
  const page = pageOf(slot, perPage);
  const first = page * perPage + Math.floor((Number(slot) % perPage) / cols) * cols;
  const out = clone(layout);
  out.folders[folderId].keys = out.folders[folderId].keys || {};
  let added = 0;
  for (let c = 0; c < cols && c < MAX_WINDOW_POSITION; c++) {
    const s = first + c;
    if (s >= MAX_SLOTS || s >= (page + 1) * perPage || String(s) in out.folders[folderId].keys) continue;
    out.folders[folderId].keys[String(s)] = newKey("window", { computer, position: c + 1 });
    added++;
  }
  if (!added) throw new Error("That row is full.");
  return { layout: out, added };
}

/** The place a new window key in a slot shows: its column, from 1. */
export function windowPosition(slot, perPage, cols) {
  return Math.min(((Number(slot) % perPage) % cols) + 1, MAX_WINDOW_POSITION);
}

/** Remove a key. A folder key takes its folder along (and the folders inside
 * it) once nothing else opens it. */
export function deleteKey(layout, folderId, slot) {
  const key = getKey(layout, folderId, slot);
  if (!key) return layout;
  const out = clone(layout);
  delete out.folders[folderId].keys[String(slot)];
  return dropUnreachable(layout, out);
}

// --- folders ---

/** Every key that opens a folder: [{folder, slot}]. */
export function folderRefs(layout, targetId) {
  const out = [];
  for (const [fid, folder] of Object.entries(layout.folders)) {
    for (const [slot, key] of Object.entries(folder.keys || {})) {
      if (key.type === "folder" && key.folder === targetId) out.push({ folder: fid, slot: Number(slot) });
    }
  }
  return out;
}

/** Folder ids reachable from the root through folder keys. */
export function reachable(layout) {
  const seen = new Set();
  const todo = [layout.root || ROOT];
  while (todo.length) {
    const id = todo.pop();
    if (seen.has(id) || !layout.folders[id]) continue;
    seen.add(id);
    for (const key of Object.values(layout.folders[id].keys || {})) {
      if (key.type === "folder") todo.push(key.folder);
    }
  }
  return seen;
}

// Drop the folders that `before` could reach but `after` can't: the nested
// folders a removed key alone led to. Folders that were already unreachable
// stay as they are.
function dropUnreachable(before, after) {
  const was = reachable(before);
  const now = reachable(after);
  const gone = new Set([...was].filter((id) => !now.has(id)));
  if (!gone.size) return after;
  for (const id of gone) delete after.folders[id];
  // Keys elsewhere that opened a dropped folder would no longer validate.
  for (const folder of Object.values(after.folders)) {
    for (const [slot, key] of Object.entries(folder.keys || {})) {
      if (key.type === "folder" && gone.has(key.folder)) delete folder.keys[slot];
    }
  }
  return after;
}

/** A folder holds nothing but back keys. */
export function isFolderEmpty(layout, folderId) {
  return Object.values(layout.folders[folderId]?.keys || {}).every((k) => k.type === "back");
}

/** Delete a folder: every key that opens it, it, and the folders only it led to. */
export function deleteFolder(layout, folderId) {
  if (folderId === (layout.root || ROOT)) throw new Error("The root folder can't be deleted.");
  if (!layout.folders[folderId]) return layout;
  const out = clone(layout);
  for (const { folder, slot } of folderRefs(layout, folderId)) delete out.folders[folder].keys[String(slot)];
  const result = dropUnreachable(layout, out);
  delete result.folders[folderId]; // also when it was unreachable to begin with
  return result;
}

export function slugify(name) {
  return String(name || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32)
    .replace(/_+$/g, "");
}

/** A folder id made from a name, not yet in the layout. */
export function newFolderId(layout, name) {
  const base = slugify(name) || "folder";
  if (!layout.folders[base]) return base;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const id = base.slice(0, 32 - suffix.length).replace(/_+$/g, "") + suffix;
    if (!layout.folders[id]) return id;
  }
}

/** Make a folder named `name` with a back key in its first slot, and a key
 * opening it at parent's slot. Returns {layout, folderId}. */
export function addFolder(layout, parentId, slot, name) {
  name = String(name || "").trim();
  if (!name) throw new Error("Give the folder a name.");
  if (name.length > MAX_LABEL) throw new Error(`A folder name is at most ${MAX_LABEL} characters.`);
  if (Object.keys(layout.folders).length >= MAX_FOLDERS) throw new Error(`A deck holds at most ${MAX_FOLDERS} folders.`);
  if (!layout.folders[parentId]) throw new Error("That folder is not there.");
  if (getKey(layout, parentId, slot)) throw new Error("That slot is taken.");
  checkSlot(slot);
  const folderId = newFolderId(layout, name);
  const out = clone(layout);
  out.folders[folderId] = { name, keys: { 0: { type: "back" } } };
  out.folders[parentId].keys = out.folders[parentId].keys || {};
  out.folders[parentId].keys[String(slot)] = { type: "folder", folder: folderId, label: name };
  return { layout: out, folderId };
}

/** Rename a folder; keys opening it that showed its old name show the new
 * one (an empty name, mid-typing, leaves the keys alone). */
export function renameFolder(layout, folderId, name) {
  const out = clone(layout);
  const folder = out.folders[folderId];
  if (!folder) throw new Error(`No folder ${folderId}`);
  const old = folder.name;
  folder.name = name;
  for (const f of Object.values(out.folders)) {
    for (const key of Object.values(f.keys || {})) {
      if (name && key.type === "folder" && key.folder === folderId && key.label === old) key.label = name.slice(0, MAX_LABEL);
    }
  }
  return out;
}

/** Folder ids from the root to a folder, for the breadcrumb: [root, ..., id].
 * A folder the root can't reach gets [root, id]. */
export function pathTo(layout, folderId) {
  const root = layout.root || ROOT;
  const parent = new Map([[root, null]]);
  const queue = [root];
  while (queue.length) {
    const id = queue.shift();
    if (id === folderId) break;
    for (const slot of usedSlots(layout.folders[id])) {
      const key = layout.folders[id].keys[String(slot)];
      if (key.type === "folder" && layout.folders[key.folder] && !parent.has(key.folder)) {
        parent.set(key.folder, id);
        queue.push(key.folder);
      }
    }
  }
  if (!parent.has(folderId)) return folderId === root || !layout.folders[folderId] ? [root] : [root, folderId];
  const out = [];
  for (let id = folderId; id != null; id = parent.get(id)) out.unshift(id);
  return out;
}

/** Each reachable folder's path of names from the root, e.g. "Home › Games".
 * Unreachable folders get their own name. */
export function folderPaths(layout) {
  const root = layout.root || ROOT;
  const paths = new Map();
  const queue = [[root, [layout.folders[root]?.name || "Home"]]];
  while (queue.length) {
    const [id, names] = queue.shift();
    if (paths.has(id) || !layout.folders[id]) continue;
    paths.set(id, names.join(" › "));
    for (const slot of usedSlots(layout.folders[id])) {
      const key = layout.folders[id].keys[String(slot)];
      if (key.type === "folder" && layout.folders[key.folder] && !paths.has(key.folder)) {
        queue.push([key.folder, [...names, layout.folders[key.folder].name]]);
      }
    }
  }
  for (const [id, f] of Object.entries(layout.folders)) if (!paths.has(id)) paths.set(id, f.name);
  return paths;
}

// --- validation (mirrors layout.py, so problems show before saving) ---

function checkSlot(slot) {
  const n = Number(slot);
  if (!Number.isInteger(n) || n < 0 || n >= MAX_SLOTS) throw new Error(`Slot ${slot} must be 0 to ${MAX_SLOTS - 1}.`);
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Problems with a layout: [{folder, slot, message}] (folder/slot null when
 * the problem is the whole layout or folder). Empty when it would save. */
export function validateLayout(layout) {
  const errors = [];
  const add = (folder, slot, message) => errors.push({ folder, slot, message });
  if (!isObject(layout)) {
    add(null, null, "The layout is not an object.");
    return errors;
  }
  for (const field of Object.keys(layout)) {
    if (field !== "root" && field !== "folders") add(null, null, `Unknown field "${field}" in the layout.`);
  }
  const root = layout.root ?? ROOT;
  if (typeof root !== "string" || !FOLDER_RE.test(root)) add(null, null, `The root folder id "${root}" is not valid.`);
  if (!isObject(layout.folders) || !Object.keys(layout.folders).length) {
    add(null, null, "The layout has no folders.");
    return errors;
  }
  const ids = Object.keys(layout.folders);
  if (ids.length > MAX_FOLDERS) add(null, null, `A deck holds at most ${MAX_FOLDERS} folders, not ${ids.length}.`);
  if (!(root in layout.folders)) add(null, null, `The root folder "${root}" is missing.`);
  for (const fid of ids) {
    const folder = layout.folders[fid];
    if (!FOLDER_RE.test(fid)) add(fid, null, `Folder id "${fid}" must be 1-32 characters of a-z, 0-9 and _.`);
    if (!isObject(folder)) {
      add(fid, null, "The folder is not an object.");
      continue;
    }
    for (const field of Object.keys(folder)) {
      if (field !== "name" && field !== "keys") add(fid, null, `Unknown field "${field}" in the folder.`);
    }
    if (typeof folder.name !== "string" || !folder.name.length) add(fid, null, "Give the folder a name.");
    else if (folder.name.length > MAX_LABEL) add(fid, null, `A folder name is at most ${MAX_LABEL} characters.`);
    if (folder.keys === undefined) continue;
    if (!isObject(folder.keys)) {
      add(fid, null, "The folder's keys are not an object.");
      continue;
    }
    for (const [slot, key] of Object.entries(folder.keys)) {
      const n = Number(slot);
      if (!/^\d+$/.test(slot) || String(n) !== slot || n >= MAX_SLOTS) {
        add(fid, null, `Slot "${slot}" must be 0 to ${MAX_SLOTS - 1}.`);
        continue;
      }
      for (const message of keyProblems(key, layout, root)) add(fid, n, message);
    }
  }
  return errors;
}

/** Problems with one key, in plain words. */
export function keyProblems(key, layout, root = layout?.root ?? ROOT) {
  const out = [];
  if (!isObject(key) || !KEY_TYPES.includes(key.type)) return ["A key's type must be action, doofer, folder, back or window."];
  for (const field of Object.keys(key)) {
    if (!KEY_FIELDS[key.type].includes(field)) out.push(`Unknown field "${field}" on a ${key.type} key.`);
  }
  if ("label" in key && (typeof key.label !== "string" || key.label.length > MAX_LABEL)) {
    out.push(`A label is at most ${MAX_LABEL} characters.`);
  }
  if ("color" in key && key.color !== "" && !COLOR_NAMES.includes(key.color)) out.push(`Unknown colour "${key.color}".`);
  if ("icon" in key && (typeof key.icon !== "string" || key.icon.length > MAX_ICON)) out.push("The icon name is not valid.");
  switch (key.type) {
    case "doofer":
      if (!key.computer && !key.action) out.push("Pick a Doofer action.");
      else {
        if (typeof key.computer !== "string" || !COMPUTER_RE.test(key.computer)) out.push("The PC id is not valid.");
        if (typeof key.action !== "string" || !DOOFER_ACTION_RE.test(key.action)) out.push("The Doofer action name is not valid.");
      }
      if ("params" in key) {
        if (!isObject(key.params)) out.push("The values must be name: value pairs.");
        else if (Object.values(key.params).some((v) => !(typeof v === "string" || (typeof v === "number" && Number.isFinite(v))))) {
          out.push("Each value must be a number or text.");
        }
      }
      break;
    case "action":
      out.push(...actionsProblems(key.actions));
      break;
    case "folder":
      if (typeof key.folder !== "string" || !FOLDER_RE.test(key.folder)) out.push("This key opens no folder.");
      else if (layout && !layout.folders?.[key.folder]) out.push(`It opens folder "${key.folder}", which is not there.`);
      else if (key.folder === root) out.push("It opens the root folder; use a Back key.");
      break;
    case "window":
      if (typeof key.computer !== "string" || !COMPUTER_RE.test(key.computer)) out.push("Pick a PC.");
      if (!Number.isInteger(key.position) || key.position < 1 || key.position > MAX_WINDOW_POSITION) {
        out.push(`A window's place is 1 to ${MAX_WINDOW_POSITION}.`);
      }
      break;
  }
  return out;
}

const SERVICE_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/;

/** A light check of an action sequence; HA checks it fully on save. */
export function actionsProblems(actions) {
  if (isObject(actions)) actions = [actions];
  if (!Array.isArray(actions) || !actions.length) return ["Add an action."];
  const out = [];
  for (const step of actions) {
    if (!isObject(step) || !Object.keys(step).length) {
      out.push("Each action must be an object.");
      continue;
    }
    const service = step.action ?? step.service;
    if ("action" in step || "service" in step) {
      if (typeof service !== "string" || !service.trim()) out.push("Choose what to run.");
      else if (!service.includes("{{") && !SERVICE_RE.test(service)) out.push(`"${service}" is not an action like light.toggle.`);
    }
  }
  return out;
}

// --- the simple one-action editor ---

/** The one action a list holds, if the simple editor can show it:
 * {action, entity, data} (entity: a string, or "" for none). Null otherwise. */
export function simpleAction(actions) {
  if (isObject(actions)) actions = [actions];
  if (!Array.isArray(actions) || actions.length !== 1 || !isObject(actions[0])) return null;
  const step = actions[0];
  const fields = Object.keys(step);
  const name = "action" in step ? "action" : "service" in step ? "service" : null;
  if (!name || fields.some((f) => ![name, "target", "data"].includes(f))) return null;
  if (typeof step[name] !== "string") return null;
  let entity = "";
  if (step.target !== undefined) {
    if (!isObject(step.target) || Object.keys(step.target).some((f) => f !== "entity_id")) return null;
    const e = step.target.entity_id;
    if (Array.isArray(e)) {
      if (e.length > 1 || (e.length === 1 && typeof e[0] !== "string")) return null;
      entity = e[0] || "";
    } else if (e === undefined || typeof e === "string") entity = e || "";
    else return null;
  }
  if (step.data !== undefined && !isObject(step.data)) return null;
  return { action: step[name], entity, data: step.data ? clone(step.data) : {} };
}

/** The action list for the simple editor's fields. */
export function buildSimpleAction({ action = "", entity = "", data = {} }) {
  const step = { action: String(action).trim() };
  if (String(entity).trim()) step.target = { entity_id: String(entity).trim() };
  if (data && Object.keys(data).length) step.data = clone(data);
  return [step];
}

/** Parse JSON text that must be an object ("" is {}). {value} or {error}. */
export function parseJsonObject(text) {
  if (!String(text).trim()) return { value: {} };
  try {
    const value = JSON.parse(text);
    if (!isObject(value)) return { error: "Write a JSON object, like {\"brightness\": 120}." };
    return { value };
  } catch (err) {
    return { error: `Not valid JSON: ${err.message}` };
  }
}

/** Parse the advanced editor's text: a list of actions (an object counts as one). */
export function parseActions(text) {
  try {
    let value = JSON.parse(text);
    if (isObject(value)) value = [value];
    if (!Array.isArray(value)) return { error: "Write a JSON list of actions." };
    return { value };
  } catch (err) {
    return { error: `Not valid JSON: ${err.message}` };
  }
}

/** Entity ids worth offering for a service: its domain's entities, or all of
 * them when the domain has none (homeassistant.toggle, notify.*, ...). */
export function entitiesForService(entityIds, service) {
  const domain = String(service || "").split(".")[0];
  const sorted = [...entityIds].sort();
  if (!domain) return sorted;
  const own = sorted.filter((id) => id.startsWith(`${domain}.`));
  return own.length ? own : sorted;
}

// --- Doofer ---

/** Doofer's actions and PCs as its HA entities publish them:
 * {actions: [{entityId, computer, key, name, computerName, kind, power,
 * state, params, needsValues, look}], online: {computer: bool},
 * switchers: {computer: {entityId, computerName, state, available, windows}}}.
 * A window switcher is not among the actions: its windows are keys of their own. */
export function dooferFromStates(states) {
  const actions = [];
  const online = {};
  const switchers = {};
  for (const [entityId, st] of Object.entries(states || {})) {
    const a = st?.attributes || {};
    if (!a.doofer_computer) continue;
    if (entityId.startsWith("sensor.") && a.doofer_windows) {
      switchers[a.doofer_computer] = {
        entityId,
        computerName: a.computer_name || a.doofer_computer,
        state: a.state || "",
        available: st.state !== "unavailable",
        windows: (Array.isArray(a.windows) ? a.windows : []).filter((w) => isObject(w) && w.id),
      };
    } else if (entityId.startsWith("button.") && a.key && a.kind !== "windows") {
      actions.push({
        entityId,
        computer: a.doofer_computer,
        key: a.key,
        name: a.action_name || a.key,
        computerName: a.computer_name || a.doofer_computer,
        kind: a.kind || "",
        power: Boolean(a.power),
        state: a.state || "",
        params: normalizeParams(a.params),
        needsValues: Boolean(a.needs_values),
        look: isObject(a.look) ? a.look : {},
      });
    } else if (entityId.startsWith("binary_sensor.")) {
      online[a.doofer_computer] = st.state === "on";
    }
  }
  actions.sort(
    (x, y) =>
      x.computerName.localeCompare(y.computerName) ||
      Number(x.look.position ?? 0) - Number(y.look.position ?? 0) ||
      x.key.localeCompare(y.key),
  );
  return { actions, online, switchers };
}

/** Doofer's params description, whatever its shape, as [{name, type}]
 * (type "int", "float" or "string"). Accepts ["level"], {level: "int"},
 * {level: {type: "int"}} and [{name: "level", type: "int"}]. */
export function normalizeParams(params) {
  const kind = (t) => {
    t = String(t || "").toLowerCase();
    if (["int", "integer"].includes(t)) return "int";
    if (["float", "number", "double"].includes(t)) return "float";
    return "string";
  };
  if (Array.isArray(params)) {
    return params
      .map((p) => (typeof p === "string" ? { name: p, type: "string" } : isObject(p) && p.name ? { name: String(p.name), type: kind(p.type) } : null))
      .filter(Boolean);
  }
  if (isObject(params)) {
    return Object.entries(params).map(([name, t]) => ({ name, type: kind(isObject(t) ? t.type : t) }));
  }
  return [];
}

/** Turn "level=30\nname=x" into {level: 30, name: "x"}; numbers become numbers. */
export function parseParamsText(text) {
  const out = {};
  for (const line of String(text || "").split("\n")) {
    const i = line.indexOf("=");
    if (i < 1) continue;
    const name = line.slice(0, i).trim();
    if (name) out[name] = coerceValue(line.slice(i + 1).trim());
  }
  return out;
}

export function paramsText(params) {
  return Object.entries(params || {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

export function coerceValue(text) {
  return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text;
}

/** A doofer key pointing at an action. Its params go (they belong to the old
 * action); it takes Doofer's colour and icon unless it has its own. */
export function applyDooferAction(key, action) {
  const out = { ...key, type: "doofer", computer: action.computer, action: action.key };
  if (key.computer !== action.computer || key.action !== action.key) delete out.params;
  if (!out.color && COLOR_NAMES.includes(action.look?.color)) out.color = action.look.color;
  if (!out.icon && action.look?.icon) out.icon = String(action.look.icon).slice(0, MAX_ICON);
  return normalizeKey(out);
}

// --- what the deck shows (mirrors layout.py's resolve) ---

/** How a key looks on the deck: {label, colorName, color (hex), icon, kind,
 * disabled, power}. `doofer` is dooferFromStates' result (or null). An empty
 * icon on a Doofer key means the board falls back to its kind's icon. */
export function keyLook(key, doofer = null) {
  const look = { label: key.label || "", colorName: key.color || "", icon: key.icon || "", disabled: null, power: false, kind: "" };
  if (key.type === "folder") {
    look.icon = look.icon || "folder";
  } else if (key.type === "back") {
    look.label = look.label || "Back";
    look.icon = look.icon || "arrow-left";
  } else if (key.type === "doofer") {
    const b = doofer?.actions.find((a) => a.computer === key.computer && a.key === key.action);
    if (!key.action) {
      look.disabled = "Pick a Doofer action";
    } else if (!b) {
      look.label = look.label || key.action;
      look.disabled = "Missing action";
    } else {
      look.label = look.label || b.name;
      look.kind = b.kind;
      look.power = b.power;
      if (b.state !== "approved") look.disabled = b.state === "pending" ? "Waiting for approval on the PC" : "Not ready on the PC";
      else if (!doofer.online[key.computer]) look.disabled = "PC is offline";
      else if (b.needsValues && !(key.params && Object.keys(key.params).length)) look.disabled = "Needs a value";
    }
    // Power actions are gold unless the key says otherwise.
    if (!look.colorName && look.power) look.colorName = "gold";
  } else if (key.type === "window") {
    const sw = doofer?.switchers?.[key.computer];
    look.icon = look.icon || "app-window";
    look.label = look.label || `Window ${key.position}`;
    if (!key.computer) look.disabled = "Pick a PC";
    else if (!sw) look.disabled = "No window switcher";
    else if (sw.state !== "approved") look.disabled = sw.state === "pending" ? "Waiting for approval on the PC" : "Not ready on the PC";
    else if (!doofer.online[key.computer] || !sw.available) look.disabled = "PC is offline";
    else {
      const w = sw.windows[key.position - 1];
      // On the deck the key shows the window's title, or nothing when there is no window there.
      if (w) look.window = { id: String(w.id), title: String(w.title || ""), app: String(w.app || "") };
      else look.disabled = "No window there now";
    }
  }
  look.color = COLORS[look.colorName] || NO_COLOR;
  return look;
}
