import { test } from "node:test";
import assert from "node:assert/strict";
import { createMap, fromJSON } from "../map.js";

test("an unpainted cell can be read without error", () => {
  const map = createMap(4, 3);
  assert.doesNotThrow(() => map.get(1, 1));
});

test("paint then get returns the painted tile for several tiles and positions", () => {
  const map = createMap(5, 4);
  const painted = [
    [0, 0, "grass"],
    [4, 0, "water"],
    [2, 1, "wall"],
    [1, 3, "sand"],
    [4, 3, "spawn"],
  ];
  for (const [x, y, tile] of painted) map.paint(x, y, tile);
  for (const [x, y, tile] of painted) assert.equal(map.get(x, y), tile);
});

test("undo reverts the last paint", () => {
  const map = createMap(3, 3);
  map.paint(0, 0, "wall");
  map.undo();
  assert.notEqual(map.get(0, 0), "wall");
});

test("redo reapplies an undone paint", () => {
  const map = createMap(3, 3);
  map.paint(2, 2, "water");
  map.undo();
  map.redo();
  assert.equal(map.get(2, 2), "water");
});

test("multiple undos step back in order", () => {
  const map = createMap(3, 3);
  map.paint(0, 0, "water");
  map.paint(1, 0, "sand");
  map.undo();
  assert.equal(map.get(0, 0), "water");
  assert.notEqual(map.get(1, 0), "sand");
  map.undo();
  assert.notEqual(map.get(0, 0), "water");
});

test("a new paint after undo clears the redo history", () => {
  const map = createMap(3, 3);
  map.paint(0, 0, "wall");
  map.undo();
  map.paint(1, 1, "sand");
  map.redo();
  assert.notEqual(map.get(0, 0), "wall");
  assert.equal(map.get(1, 1), "sand");
});

test("toJSON and fromJSON round trip keeps every cell", () => {
  const map = createMap(4, 3);
  const tiles = ["grass", "water", "wall", "sand", "spawn"];
  let i = 0;
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 4; x++) {
      map.paint(x, y, tiles[i++ % tiles.length]);
    }
  }
  const json = map.toJSON();
  let copy;
  try {
    copy = fromJSON(json);
  } catch (err) {
    if (typeof json !== "object") throw err;
    copy = fromJSON(JSON.stringify(json));
  }
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 4; x++) {
      assert.equal(copy.get(x, y), map.get(x, y), `cell ${x},${y}`);
    }
  }
});
