import { test } from "node:test";
import assert from "node:assert/strict";
import { createMap } from "../map.js";
import { canEnter, step } from "../play.js";

test("canEnter is false for water and wall", () => {
  const map = createMap(3, 3);
  map.paint(0, 0, "water");
  map.paint(1, 0, "wall");
  assert.equal(canEnter(map, 0, 0), false);
  assert.equal(canEnter(map, 1, 0), false);
});

test("canEnter is true for grass and sand", () => {
  const map = createMap(3, 3);
  map.paint(0, 0, "grass");
  map.paint(1, 0, "sand");
  assert.equal(canEnter(map, 0, 0), true);
  assert.equal(canEnter(map, 1, 0), true);
});

test("canEnter is false outside the map bounds", () => {
  const map = createMap(3, 3);
  assert.equal(canEnter(map, -1, 0), false);
  assert.equal(canEnter(map, 0, -1), false);
  assert.equal(canEnter(map, 3, 0), false);
  assert.equal(canEnter(map, 0, 3), false);
});

test("step moves one cell in each direction onto grass", () => {
  const map = createMap(5, 5);
  for (const [x, y] of [[2, 2], [2, 1], [2, 3], [1, 2], [3, 2]]) {
    map.paint(x, y, "grass");
  }
  assert.deepEqual(step(map, { x: 2, y: 2 }, "up"), { x: 2, y: 1 });
  assert.deepEqual(step(map, { x: 2, y: 2 }, "down"), { x: 2, y: 3 });
  assert.deepEqual(step(map, { x: 2, y: 2 }, "left"), { x: 1, y: 2 });
  assert.deepEqual(step(map, { x: 2, y: 2 }, "right"), { x: 3, y: 2 });
});

test("step stays put when blocked by a wall or water", () => {
  const map = createMap(5, 5);
  map.paint(2, 2, "grass");
  map.paint(3, 2, "wall");
  map.paint(2, 1, "water");
  assert.deepEqual(step(map, { x: 2, y: 2 }, "right"), { x: 2, y: 2 });
  assert.deepEqual(step(map, { x: 2, y: 2 }, "up"), { x: 2, y: 2 });
});

test("step stays put at the map edge", () => {
  const map = createMap(3, 3);
  map.paint(0, 0, "grass");
  assert.deepEqual(step(map, { x: 0, y: 0 }, "left"), { x: 0, y: 0 });
  assert.deepEqual(step(map, { x: 0, y: 0 }, "up"), { x: 0, y: 0 });
});

test("step returns a {x, y} position object", () => {
  const map = createMap(3, 3);
  map.paint(1, 0, "grass");
  const next = step(map, { x: 0, y: 0 }, "right");
  assert.equal(typeof next, "object");
  assert.equal(next.x, 1);
  assert.equal(next.y, 0);
});
