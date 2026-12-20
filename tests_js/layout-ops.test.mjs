// Tests of the editor's pure layout operations. Run: node --test tests_js/
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

import * as ops from "../custom_components/doofer_deck/frontend/layout-ops.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const frontend = path.join(here, "..", "custom_components", "doofer_deck", "frontend");
const PC = "0123456789abcdef";

function layout(rootKeys = {}, folders = {}) {
  return { root: "root", folders: { root: { name: "Home", keys: rootKeys }, ...folders } };
}

const frozen = (v) => {
  // Deep-freeze, so an op that changes its input throws.
  Object.values(v).forEach((x) => x && typeof x === "object" && frozen(x));
  return Object.freeze(v);
};

describe("pages", () => {
  test("slot n is on page n // keys", () => {
    assert.equal(ops.pageOf(0, 8), 0);
    assert.equal(ops.pageOf(7, 8), 0);
    assert.equal(ops.pageOf(8, 8), 1);
    assert.equal(ops.pageOf("17", 8), 2);
  });

  test("page slots, cut at 63", () => {
    assert.deepEqual(ops.pageSlots(1, 8), [8, 9, 10, 11, 12, 13, 14, 15]);
    assert.deepEqual(ops.pageSlots(4, 15), [60, 61, 62, 63]);
    assert.equal(ops.maxPages(8), 8);
    assert.equal(ops.maxPages(15), 5);
  });

  test("page count follows the last used slot, plus added pages, within the deck", () => {
    assert.equal(ops.pageCount({ name: "x", keys: {} }, 8), 1);
    assert.equal(ops.pageCount({ name: "x" }, 8), 1);
    assert.equal(ops.pageCount({ name: "x", keys: { 0: {}, 7: {} } }, 8), 1);
    assert.equal(ops.pageCount({ name: "x", keys: { 8: {} } }, 8), 2);
    assert.equal(ops.pageCount({ name: "x", keys: { 20: {} } }, 8), 3);
    // atLeast: pages added with "+ page" count only beyond what keys need.
    assert.equal(ops.pageCount({ name: "x", keys: { 0: {} } }, 8, 3), 3);
    assert.equal(ops.pageCount({ name: "x", keys: { 8: {} } }, 8, 2), 2);
    assert.equal(ops.pageCount({ name: "x", keys: { 63: {} } }, 8, 5), 8);
    assert.equal(ops.pageCount({ name: "x", keys: {} }, 8, 99), 8);
  });

  test("used slots sort as numbers", () => {
    assert.deepEqual(ops.usedSlots({ keys: { 10: {}, 2: {}, 0: {} } }), [0, 2, 10]);
  });
});

describe("keys", () => {
  test("first free slot, in a range", () => {
    const f = { name: "x", keys: { 0: {}, 1: {}, 3: {} } };
    assert.equal(ops.firstFreeSlot(f), 2);
    assert.equal(ops.firstFreeSlot(f, 3), 4);
    assert.equal(ops.firstFreeSlot(f, 0, 2), -1);
    const full = { name: "x", keys: Object.fromEntries(Array.from({ length: 64 }, (_, i) => [i, {}])) };
    assert.equal(ops.firstFreeSlot(full), -1);
    assert.equal(ops.firstFreeSlot({ name: "x" }), 0);
  });

  test("move to an empty slot", () => {
    const l = frozen(layout({ 0: { type: "back" } }));
    const out = ops.moveKey(l, "root", 0, 5);
    assert.deepEqual(out.folders.root.keys, { 5: { type: "back" } });
    assert.deepEqual(l.folders.root.keys, { 0: { type: "back" } });
  });

  test("move onto a taken slot swaps", () => {
    const a = { type: "back", label: "A" };
    const b = { type: "back", label: "B" };
    const out = ops.moveKey(frozen(layout({ 0: a, 3: b })), "root", "0", "3");
    assert.deepEqual(out.folders.root.keys, { 0: b, 3: a });
  });

  test("move to itself or from nothing changes nothing; out of range throws", () => {
    const l = layout({ 0: { type: "back" } });
    assert.equal(ops.moveKey(l, "root", 0, 0), l);
    assert.equal(ops.moveKey(l, "root", 2, 4), l);
    assert.throws(() => ops.moveKey(l, "root", 0, 64), /0 to 63/);
  });

  test("move to another folder's first free slot", () => {
    const l = frozen(
      layout(
        { 0: { type: "folder", folder: "games", label: "Games" }, 1: { type: "back", label: "x" } },
        { games: { name: "Games", keys: { 0: { type: "back" } } } },
      ),
    );
    const { layout: out, slot } = ops.moveKeyToFolder(l, "root", 1, "games");
    assert.equal(slot, 1);
    assert.deepEqual(out.folders.games.keys[1], { type: "back", label: "x" });
    assert.equal(out.folders.root.keys[1], undefined);
  });

  test("move to a page of the same folder", () => {
    const l = layout({ 0: { type: "back" }, 8: { type: "back", label: "x" } });
    const { layout: out, slot } = ops.moveKeyToFolder(l, "root", 0, "root", 8, 16);
    assert.equal(slot, 9);
    assert.deepEqual(Object.keys(out.folders.root.keys).sort(), ["8", "9"]);
  });

  test("a folder key can't go into the folder it opens; full folders refuse", () => {
    const full = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [i, { type: "back" }]));
    const l = layout({ 0: { type: "folder", folder: "games" }, 1: { type: "back" } }, { games: { name: "Games", keys: full } });
    assert.throws(() => ops.moveKeyToFolder(l, "root", 0, "games"), /can't hold/);
    assert.throws(() => ops.moveKeyToFolder(l, "root", 1, "games"), /Games is full/);
    assert.throws(() => ops.moveKeyToFolder(l, "root", 5, "games"), /no key/);
    assert.throws(() => ops.moveKeyToFolder(l, "root", 1, "nope"), /not there/);
    assert.equal(ops.canMoveTo({ type: "back" }, "games"), true);
  });

  test("new keys by type", () => {
    assert.deepEqual(ops.newKey("doofer"), { type: "doofer", computer: "", action: "" });
    assert.deepEqual(ops.newKey("action"), { type: "action", actions: [{ action: "" }] });
    assert.deepEqual(ops.newKey("back"), { type: "back" });
    assert.deepEqual(ops.newKey("window"), { type: "window", computer: "", position: 1 });
    assert.deepEqual(ops.newKey("window", { computer: PC, position: 3 }), { type: "window", computer: PC, position: 3 });
    assert.throws(() => ops.newKey("folder"));
  });

  test("normalize drops empty look fields, empty params and foreign fields", () => {
    assert.deepEqual(ops.normalizeKey({ type: "back", label: "", color: "", icon: "", folder: "x" }), { type: "back" });
    assert.deepEqual(ops.normalizeKey({ type: "doofer", computer: PC, action: "a", params: {}, actions: [] }), {
      type: "doofer",
      computer: PC,
      action: "a",
    });
    assert.deepEqual(ops.normalizeKey({ type: "back", label: "Up", color: "red" }), { type: "back", label: "Up", color: "red" });
  });

  test("set and update keys", () => {
    const l = frozen(layout());
    const a = ops.setKey(l, "root", 2, { type: "back", label: "" });
    assert.deepEqual(a.folders.root.keys, { 2: { type: "back" } });
    const b = ops.updateKey(a, "root", 2, { label: "Up", color: "blue" });
    assert.deepEqual(b.folders.root.keys[2], { type: "back", label: "Up", color: "blue" });
    const c = ops.updateKey(b, "root", 2, { color: undefined, label: "" });
    assert.deepEqual(c.folders.root.keys[2], { type: "back" });
    assert.throws(() => ops.updateKey(l, "root", 9, {}));
    assert.throws(() => ops.setKey(l, "nope", 0, { type: "back" }));
    assert.deepEqual(ops.getKey(b, "root", "2"), b.folders.root.keys[2]);
  });

  test("delete a plain key", () => {
    const out = ops.deleteKey(frozen(layout({ 0: { type: "back" } })), "root", 0);
    assert.deepEqual(out.folders.root.keys, {});
  });

  test("delete a folder key takes the folder and its nested folders along", () => {
    const l = layout(
      { 0: { type: "folder", folder: "a" } },
      {
        a: { name: "A", keys: { 0: { type: "back" }, 1: { type: "folder", folder: "b" } } },
        b: { name: "B", keys: { 0: { type: "back" } } },
      },
    );
    const out = ops.deleteKey(frozen(l), "root", 0);
    assert.deepEqual(Object.keys(out.folders), ["root"]);
  });

  test("delete a folder key keeps the folder while another key opens it", () => {
    const l = layout(
      { 0: { type: "folder", folder: "a" }, 1: { type: "folder", folder: "a" } },
      { a: { name: "A", keys: {} } },
    );
    const out = ops.deleteKey(l, "root", 0);
    assert.ok(out.folders.a);
    assert.deepEqual(out.folders.root.keys, { 1: { type: "folder", folder: "a" } });
  });
});

describe("folders", () => {
  test("slugs", () => {
    assert.equal(ops.slugify("Games & Fun!"), "games_fun");
    assert.equal(ops.slugify("  Café  Déjà "), "cafe_deja");
    assert.equal(ops.slugify("Кино"), "");
    assert.equal(ops.slugify("x".repeat(40)).length, 32);
    assert.equal(ops.slugify("a".repeat(31) + " b"), "a".repeat(31));
  });

  test("new folder ids are unique and valid", () => {
    const l = layout({}, { games: { name: "G", keys: {} }, games_2: { name: "G", keys: {} } });
    assert.equal(ops.newFolderId(l, "Games"), "games_3");
    assert.equal(ops.newFolderId(l, "Кино"), "folder");
    assert.equal(ops.newFolderId(l, "Home"), "home");
    assert.equal(ops.newFolderId(layout(), "root"), "root_2");
    const long = "y".repeat(32);
    const l2 = layout({}, { [long]: { name: "Y", keys: {} } });
    const id = ops.newFolderId(l2, long);
    assert.equal(id, "y".repeat(30) + "_2");
    assert.match(id, ops.FOLDER_RE);
  });

  test("add a folder: the folder with a back key, and a key opening it", () => {
    const l = frozen(layout());
    const { layout: out, folderId } = ops.addFolder(l, "root", 3, " Games ");
    assert.equal(folderId, "games");
    assert.deepEqual(out.folders.games, { name: "Games", keys: { 0: { type: "back" } } });
    assert.deepEqual(out.folders.root.keys[3], { type: "folder", folder: "games", label: "Games" });
    assert.deepEqual(ops.validateLayout(out), []);
  });

  test("add a folder refuses a blank or long name, a taken slot, too many folders", () => {
    const l = layout({ 0: { type: "back" } });
    assert.throws(() => ops.addFolder(l, "root", 1, "  "), /name/);
    assert.throws(() => ops.addFolder(l, "root", 1, "x".repeat(33)), /at most 32/);
    assert.throws(() => ops.addFolder(l, "root", 0, "A"), /taken/);
    assert.throws(() => ops.addFolder(l, "nope", 1, "A"), /not there/);
    const many = layout({}, Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`f${i}`, { name: "F", keys: {} }])));
    assert.throws(() => ops.addFolder(many, "root", 0, "One more"), /at most 64/);
  });

  test("rename a folder renames keys that showed its name", () => {
    const l = layout(
      { 0: { type: "folder", folder: "g", label: "Games" }, 1: { type: "folder", folder: "g", label: "Play" } },
      { g: { name: "Games", keys: {} } },
    );
    const out = ops.renameFolder(frozen(l), "g", "Fun");
    assert.equal(out.folders.g.name, "Fun");
    assert.equal(out.folders.root.keys[0].label, "Fun");
    assert.equal(out.folders.root.keys[1].label, "Play");
    assert.throws(() => ops.renameFolder(l, "nope", "x"));
  });

  test("refs, reachability, emptiness", () => {
    const l = layout(
      { 0: { type: "folder", folder: "a" } },
      { a: { name: "A", keys: { 0: { type: "back" }, 2: { type: "folder", folder: "b" } } }, b: { name: "B", keys: {} }, lost: { name: "L", keys: {} } },
    );
    assert.deepEqual(ops.folderRefs(l, "b"), [{ folder: "a", slot: 2 }]);
    assert.deepEqual([...ops.reachable(l)].sort(), ["a", "b", "root"]);
    assert.equal(ops.isFolderEmpty(l, "b"), true);
    assert.equal(ops.isFolderEmpty(l, "a"), false);
    assert.equal(ops.isFolderEmpty(layout({}, { c: { name: "C", keys: { 0: { type: "back" } } } }), "c"), true);
  });

  test("delete a folder removes its keys and the folders only it led to", () => {
    const l = layout(
      { 0: { type: "folder", folder: "a" }, 1: { type: "folder", folder: "shared" } },
      {
        a: { name: "A", keys: { 0: { type: "back" }, 1: { type: "folder", folder: "b" }, 2: { type: "folder", folder: "shared" } } },
        b: { name: "B", keys: { 1: { type: "folder", folder: "c" } } },
        c: { name: "C", keys: { 0: { type: "folder", folder: "b" } } }, // a loop b <-> c
        shared: { name: "S", keys: {} },
        lost: { name: "Lost", keys: {} },
      },
    );
    const out = ops.deleteFolder(frozen(l), "a");
    assert.deepEqual(Object.keys(out.folders).sort(), ["lost", "root", "shared"]);
    assert.deepEqual(out.folders.root.keys, { 1: { type: "folder", folder: "shared" } });
    assert.deepEqual(ops.validateLayout(out), []);
  });

  test("delete a folder that two keys open removes both keys", () => {
    const l = layout({ 0: { type: "folder", folder: "a" }, 5: { type: "folder", folder: "a" } }, { a: { name: "A", keys: {} } });
    const out = ops.deleteFolder(l, "a");
    assert.deepEqual(out.folders, { root: { name: "Home", keys: {} } });
  });

  test("the root folder can't be deleted; a missing folder is a no-op", () => {
    const l = layout();
    assert.throws(() => ops.deleteFolder(l, "root"), /root/);
    assert.equal(ops.deleteFolder(l, "nope"), l);
  });

  test("an empty name mid-typing leaves key labels alone", () => {
    const l = layout({ 0: { type: "folder", folder: "g", label: "Games" } }, { g: { name: "Games", keys: {} } });
    const out = ops.renameFolder(l, "g", "");
    assert.equal(out.folders.g.name, "");
    assert.equal(out.folders.root.keys[0].label, "Games");
  });

  test("path to a folder", () => {
    const l = layout(
      { 0: { type: "folder", folder: "a" } },
      { a: { name: "A", keys: { 3: { type: "folder", folder: "b" } } }, b: { name: "B", keys: {} }, lost: { name: "L", keys: {} } },
    );
    assert.deepEqual(ops.pathTo(l, "b"), ["root", "a", "b"]);
    assert.deepEqual(ops.pathTo(l, "root"), ["root"]);
    assert.deepEqual(ops.pathTo(l, "lost"), ["root", "lost"]);
    assert.deepEqual(ops.pathTo(l, "nope"), ["root"]);
  });

  test("folder paths", () => {
    const l = layout(
      { 0: { type: "folder", folder: "a" } },
      { a: { name: "Games", keys: { 3: { type: "folder", folder: "b" } } }, b: { name: "Old", keys: {} }, lost: { name: "Lost", keys: {} } },
    );
    const p = ops.folderPaths(l);
    assert.equal(p.get("root"), "Home");
    assert.equal(p.get("a"), "Home › Games");
    assert.equal(p.get("b"), "Home › Games › Old");
    assert.equal(p.get("lost"), "Lost");
  });
});

describe("validate (mirrors layout.py)", () => {
  const messages = (l) => ops.validateLayout(l).map((e) => e.message);

  test("a good layout has no problems", () => {
    const l = layout(
      {
        0: { type: "doofer", computer: PC, action: "volume", params: { level: 30 }, color: "blue", icon: "volume-2", label: "Vol" },
        1: { type: "action", actions: [{ action: "light.toggle", target: { entity_id: "light.desk" } }] },
        2: { type: "folder", folder: "games" },
        3: { type: "back", color: "" },
      },
      { games: { name: "Games" } },
    );
    assert.deepEqual(ops.validateLayout(l), []);
    assert.deepEqual(ops.validateLayout(ops.emptyLayout()), []);
    assert.deepEqual(ops.validateLayout({ folders: { root: { name: "Home" } } }), []); // root defaults to "root"
  });

  test("layout-level problems", () => {
    assert.match(messages(null)[0], /not an object/);
    assert.match(messages({ root: "root", folders: {} })[0], /no folders/);
    assert.match(messages({ root: "Root", folders: { Root: { name: "x" } } }).join(), /root folder id/);
    assert.match(messages({ root: "home", folders: { root: { name: "x" } } }).join(), /"home" is missing/);
    assert.match(messages({ ...layout(), extra: 1 }).join(), /Unknown field "extra"/);
    const many = layout({}, Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`f${i}`, { name: "F" }])));
    assert.match(messages(many).join(), /at most 64 folders/);
  });

  test("folder problems", () => {
    assert.match(messages(layout({}, { "Bad-Id": { name: "x" } })).join(), /Folder id "Bad-Id"/);
    assert.match(messages(layout({}, { a: { name: "" } })).join(), /Give the folder a name/);
    assert.match(messages(layout({}, { a: { name: "x".repeat(33) } })).join(), /at most 32/);
    assert.match(messages(layout({}, { a: { name: "x", keys: [] } })).join(), /keys are not an object/);
    assert.match(messages(layout({}, { a: { name: "x", color: "red" } })).join(), /Unknown field "color"/);
  });

  test("slots must be 0-63 written plainly", () => {
    for (const slot of ["64", "-1", "01", "x", "1.5"]) {
      assert.match(messages(layout({ [slot]: { type: "back" } })).join(), /must be 0 to 63/, slot);
    }
    assert.deepEqual(messages(layout({ 63: { type: "back" } })), []);
  });

  test("key problems carry their folder and slot", () => {
    const errs = ops.validateLayout(layout({ 4: { type: "nope" } }));
    assert.deepEqual(errs, [{ folder: "root", slot: 4, message: "A key's type must be action, doofer, folder, back or window." }]);
  });

  test("look fields", () => {
    assert.match(messages(layout({ 0: { type: "back", label: "x".repeat(33) } })).join(), /label is at most 32/);
    assert.match(messages(layout({ 0: { type: "back", color: "cyan" } })).join(), /Unknown colour "cyan"/);
    assert.match(messages(layout({ 0: { type: "back", icon: "x".repeat(65) } })).join(), /icon/);
    assert.match(messages(layout({ 0: { type: "back", folder: "a" } })).join(), /Unknown field "folder" on a back key/);
  });

  test("doofer keys", () => {
    assert.match(messages(layout({ 0: ops.newKey("doofer") })).join(), /Pick a Doofer action/);
    assert.match(messages(layout({ 0: { type: "doofer", computer: "XYZ", action: "a" } })).join(), /PC id/);
    assert.match(messages(layout({ 0: { type: "doofer", computer: PC, action: "Bad Name" } })).join(), /action name/);
    assert.match(messages(layout({ 0: { type: "doofer", computer: PC, action: "a", params: { x: [1] } } })).join(), /number or text/);
    assert.match(messages(layout({ 0: { type: "doofer", computer: PC, action: "a", params: [] } })).join(), /name: value/);
    assert.deepEqual(messages(layout({ 0: { type: "doofer", computer: PC, action: "a", params: { x: 1.5, y: "z" } } })), []);
  });

  test("action keys", () => {
    assert.match(messages(layout({ 0: { type: "action" } })).join(), /Add an action/);
    assert.match(messages(layout({ 0: { type: "action", actions: [] } })).join(), /Add an action/);
    assert.match(messages(layout({ 0: ops.newKey("action") })).join(), /Choose what to run/);
    assert.match(messages(layout({ 0: { type: "action", actions: [{ action: "toggle" }] } })).join(), /like light.toggle/);
    assert.match(messages(layout({ 0: { type: "action", actions: [1] } })).join(), /must be an object/);
    // A single object is a sequence of one, as in HA.
    assert.deepEqual(messages(layout({ 0: { type: "action", actions: { action: "scene.turn_on" } } })), []);
    // Other script steps and templates pass the light check; HA checks them on save.
    assert.deepEqual(messages(layout({ 0: { type: "action", actions: [{ delay: 1 }, { service: "{{ x }}" }] } })), []);
  });

  test("folder keys", () => {
    assert.match(messages(layout({ 0: { type: "folder" } })).join(), /opens no folder/);
    assert.match(messages(layout({ 0: { type: "folder", folder: "gone" } })).join(), /"gone", which is not there/);
    assert.match(messages(layout({ 0: { type: "folder", folder: "root" } })).join(), /use a Back key/);
  });
});

describe("simple action editor", () => {
  test("reads one action with an entity and data", () => {
    assert.deepEqual(ops.simpleAction([{ action: "light.turn_on", target: { entity_id: "light.desk" }, data: { brightness: 9 } }]), {
      action: "light.turn_on",
      entity: "light.desk",
      data: { brightness: 9 },
    });
    assert.deepEqual(ops.simpleAction({ service: "scene.turn_on", target: { entity_id: ["scene.x"] } }), { action: "scene.turn_on", entity: "scene.x", data: {} });
    assert.deepEqual(ops.simpleAction([{ action: "" }]), { action: "", entity: "", data: {} });
  });

  test("anything else needs the advanced editor", () => {
    assert.equal(ops.simpleAction([]), null);
    assert.equal(ops.simpleAction([{ action: "a.b" }, { action: "c.d" }]), null);
    assert.equal(ops.simpleAction([{ delay: 1 }]), null);
    assert.equal(ops.simpleAction([{ action: "a.b", target: { area_id: "x" } }]), null);
    assert.equal(ops.simpleAction([{ action: "a.b", target: { entity_id: ["x.a", "x.b"] } }]), null);
    assert.equal(ops.simpleAction([{ action: "a.b", data: "x" }]), null);
    assert.equal(ops.simpleAction([{ action: "a.b", alias: "x" }]), null);
    assert.equal(ops.simpleAction("x"), null);
  });

  test("builds the list back", () => {
    assert.deepEqual(ops.buildSimpleAction({ action: " light.toggle ", entity: "light.desk", data: {} }), [
      { action: "light.toggle", target: { entity_id: "light.desk" } },
    ]);
    assert.deepEqual(ops.buildSimpleAction({ action: "notify.x", entity: "", data: { message: "hi" } }), [{ action: "notify.x", data: { message: "hi" } }]);
    const round = [{ action: "light.turn_on", target: { entity_id: "light.desk" }, data: { brightness: 9 } }];
    assert.deepEqual(ops.buildSimpleAction(ops.simpleAction(round)), round);
  });

  test("JSON parsing", () => {
    assert.deepEqual(ops.parseJsonObject(""), { value: {} });
    assert.deepEqual(ops.parseJsonObject('{"a": 1}'), { value: { a: 1 } });
    assert.match(ops.parseJsonObject("[1]").error, /JSON object/);
    assert.match(ops.parseJsonObject("{").error, /Not valid JSON/);
    assert.deepEqual(ops.parseActions('{"delay": 1}'), { value: [{ delay: 1 }] });
    assert.deepEqual(ops.parseActions("[]"), { value: [] });
    assert.match(ops.parseActions("3").error, /list/);
    assert.match(ops.parseActions("nope").error, /Not valid JSON/);
  });

  test("entities for a service: its domain's, else all", () => {
    const ids = ["switch.fan", "light.b", "light.a", "script.x"];
    assert.deepEqual(ops.entitiesForService(ids, "light.toggle"), ["light.a", "light.b"]);
    assert.deepEqual(ops.entitiesForService(ids, "homeassistant.toggle"), ["light.a", "light.b", "script.x", "switch.fan"]);
    assert.deepEqual(ops.entitiesForService(ids, ""), ["light.a", "light.b", "script.x", "switch.fan"]);
  });
});

describe("Doofer", () => {
  const states = {
    "binary_sensor.office_pc_online": { state: "on", attributes: { doofer_computer: PC } },
    "binary_sensor.other": { state: "on", attributes: {} },
    "button.office_pc_volume": {
      state: "unknown",
      attributes: { doofer_computer: PC, key: "volume", action_name: "Set Volume", computer_name: "Office", kind: "volume", state: "approved", needs_values: true, params: { level: "int" }, look: { position: 2, color: "blue" } },
    },
    "button.office_pc_shut_down": {
      state: "unknown",
      attributes: { doofer_computer: PC, key: "shut_down", action_name: "Shut down", computer_name: "Office", kind: "power", power: true, state: "pending", look: { position: 1 } },
    },
    "button.doorbell": { state: "unknown", attributes: {} },
    "light.desk": { state: "on", attributes: {} },
  };

  test("actions and PCs from HA's states, in Doofer's order", () => {
    const d = ops.dooferFromStates(states);
    assert.deepEqual(d.online, { [PC]: true });
    assert.deepEqual(
      d.actions.map((a) => a.key),
      ["shut_down", "volume"],
    );
    const vol = d.actions[1];
    assert.equal(vol.name, "Set Volume");
    assert.equal(vol.computerName, "Office");
    assert.equal(vol.needsValues, true);
    assert.deepEqual(vol.params, [{ name: "level", type: "int" }]);
    assert.equal(d.actions[0].power, true);
    assert.deepEqual(ops.dooferFromStates(undefined), { actions: [], online: {}, switchers: {} });
  });

  test("params in any shape", () => {
    assert.deepEqual(ops.normalizeParams(["level"]), [{ name: "level", type: "string" }]);
    assert.deepEqual(ops.normalizeParams({ level: { type: "integer" }, f: "number" }), [
      { name: "level", type: "int" },
      { name: "f", type: "float" },
    ]);
    assert.deepEqual(ops.normalizeParams([{ name: "x", type: "float" }, 7]), [{ name: "x", type: "float" }]);
    assert.deepEqual(ops.normalizeParams(null), []);
  });

  test("params text", () => {
    assert.deepEqual(ops.parseParamsText("level=30\n name = Bob \n=x\nbad\nf=-1.5"), { level: 30, name: "Bob", f: -1.5 });
    assert.equal(ops.paramsText({ level: 30, name: "Bob" }), "level=30\nname=Bob");
    assert.equal(ops.coerceValue("12a"), "12a");
  });

  test("picking an action takes its look and drops old params", () => {
    const d = ops.dooferFromStates(states);
    const vol = d.actions[1];
    const k = ops.applyDooferAction({ type: "doofer", computer: PC, action: "shut_down", params: { a: 1 }, label: "" }, vol);
    assert.deepEqual(k, { type: "doofer", computer: PC, action: "volume", color: "blue" });
    const same = ops.applyDooferAction({ type: "doofer", computer: PC, action: "volume", params: { level: 3 }, color: "red" }, vol);
    assert.deepEqual(same, { type: "doofer", computer: PC, action: "volume", params: { level: 3 }, color: "red" });
  });

  test("how keys look on the deck", () => {
    const d = ops.dooferFromStates(states);
    const folder = ops.keyLook({ type: "folder", folder: "g", label: "Games" }, d);
    assert.equal(folder.icon, "folder");
    assert.equal(folder.color, ops.NO_COLOR);
    const back = ops.keyLook({ type: "back" }, d);
    assert.deepEqual([back.label, back.icon], ["Back", "arrow-left"]);
    const power = ops.keyLook({ type: "doofer", computer: PC, action: "shut_down" }, d);
    assert.equal(power.label, "Shut down");
    assert.equal(power.colorName, "gold");
    assert.equal(power.color, ops.COLORS.gold);
    assert.equal(power.disabled, "Waiting for approval on the PC");
    assert.equal(ops.keyLook({ type: "doofer", computer: PC, action: "shut_down", color: "red" }, d).colorName, "red");
    assert.equal(ops.keyLook({ type: "doofer", computer: PC, action: "volume" }, d).disabled, "Needs a value");
    assert.equal(ops.keyLook({ type: "doofer", computer: PC, action: "volume", params: { level: 3 } }, d).disabled, null);
    const missing = ops.keyLook({ type: "doofer", computer: PC, action: "gone" }, d);
    assert.deepEqual([missing.label, missing.disabled], ["gone", "Missing action"]);
    const offline = ops.dooferFromStates({ ...states, "binary_sensor.office_pc_online": { state: "off", attributes: { doofer_computer: PC } } });
    assert.equal(ops.keyLook({ type: "doofer", computer: PC, action: "volume", params: { level: 3 } }, offline).disabled, "PC is offline");
    assert.equal(ops.keyLook({ type: "action", actions: [], label: "Lamp", color: "teal", icon: "lightbulb" }).color, ops.COLORS.teal);
  });
});

describe("window keys", () => {
  const windows = [
    { id: "1001", title: "notes.txt - Editor", app: "notepad", icon: "/api/doofer/icons/x/1" },
    { id: "2002", title: "News", app: "brave", icon: null },
  ];
  const states = (state = "approved", list = windows, online = "on") => ({
    "binary_sensor.office_pc_online": { state: online, attributes: { doofer_computer: PC } },
    "sensor.office_pc_windows": {
      state: String(list.length),
      attributes: { doofer_computer: PC, doofer_windows: true, key: "windows", state, computer_name: "Office", windows: list },
    },
    "button.office_pc_windows": {
      state: "unknown",
      attributes: { doofer_computer: PC, key: "windows", action_name: "Windows", kind: "windows", state, needs_values: true },
    },
  });

  test("switchers from HA's states; their button is no action of its own", () => {
    const d = ops.dooferFromStates(states());
    assert.deepEqual(d.actions, []);
    assert.equal(d.switchers[PC].computerName, "Office");
    assert.deepEqual(d.switchers[PC].windows.map((w) => w.id), ["1001", "2002"]);
  });

  test("how window keys look", () => {
    const key = { type: "window", computer: PC, position: 1 };
    const look = ops.keyLook(key, ops.dooferFromStates(states()));
    assert.deepEqual([look.label, look.icon, look.disabled], ["Window 1", "app-window", null]);
    assert.deepEqual(look.window, { id: "1001", title: "notes.txt - Editor", app: "notepad" });
    assert.equal(ops.keyLook({ ...key, position: 3 }, ops.dooferFromStates(states())).disabled, "No window there now");
    assert.equal(ops.keyLook(key, ops.dooferFromStates(states("pending", []))).disabled, "Waiting for approval on the PC");
    assert.equal(ops.keyLook(key, ops.dooferFromStates(states("approved", windows, "off"))).disabled, "PC is offline");
    assert.equal(ops.keyLook(key, ops.dooferFromStates({})).disabled, "No window switcher");
    assert.equal(ops.keyLook({ ...key, computer: "" }, null).disabled, "Pick a PC");
  });

  test("window keys validate", () => {
    const messages = (k) => ops.validateLayout(layout({ 4: k })).map((e) => e.message);
    assert.deepEqual(messages({ type: "window", computer: PC, position: 8, label: "Main", color: "red" }), []);
    assert.match(messages({ type: "window", computer: "", position: 1 }).join(), /Pick a PC/);
    assert.match(messages({ type: "window", computer: PC, position: 9 }).join(), /1 to 8/);
    assert.match(messages({ type: "window", computer: PC, position: 1, action: "x" }).join(), /Unknown field "action"/);
  });

  test("a row of windows", () => {
    // A Neo: 8 keys, 4 columns. Slot 6 is in page one's bottom row (4..7); 5 is taken.
    const start = frozen(layout({ 5: { type: "back" } }));
    const { layout: out, added } = ops.windowRow(start, "root", 6, 8, 4, PC);
    assert.equal(added, 3);
    assert.deepEqual(out.folders.root.keys["4"], { type: "window", computer: PC, position: 1 });
    assert.deepEqual(out.folders.root.keys["5"], { type: "back" });
    assert.deepEqual(out.folders.root.keys["7"], { type: "window", computer: PC, position: 4 });
    assert.equal(out.folders.root.keys["3"], undefined);
    // Page two's top row.
    assert.deepEqual(Object.keys(ops.windowRow(start, "root", 9, 8, 4, PC).layout.folders.root.keys).sort(), ["10", "11", "5", "8", "9"]);
    assert.throws(() => ops.windowRow(out, "root", 4, 8, 4, PC), /row is full/);
    assert.throws(() => ops.windowRow(start, "root", 4, 8, 4, ""), /Pick a PC/);
    assert.equal(ops.windowPosition(6, 8, 4), 3);
    assert.equal(ops.windowPosition(13, 8, 4), 2);
    assert.deepEqual(ops.validateLayout(out), []);
  });
});

describe("the panel", () => {
  test("parses as JavaScript (node --check)", () => {
    execFileSync(process.execPath, ["--check", path.join(frontend, "doofer-deck-panel.js")], { stdio: "pipe" });
  });

  test("the palette has the ten colours of const.py", () => {
    assert.deepEqual(ops.COLOR_NAMES, ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gold", "gray"]);
  });
});
