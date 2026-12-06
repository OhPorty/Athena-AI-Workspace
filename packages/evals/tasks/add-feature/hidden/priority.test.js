import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../store.js";
import { format, formatAll } from "../format.js";

test("default priority is normal", () => {
  const s = createStore();
  assert.equal(s.add("a").priority, "normal");
});

test("invalid priority throws", () => {
  const s = createStore();
  assert.throws(() => s.add("a", "urgent"));
});

test("list sorts high, normal, low and keeps insertion order", () => {
  const s = createStore();
  s.add("l1", "low");
  s.add("n1");
  s.add("h1", "high");
  s.add("n2", "normal");
  s.add("h2", "high");
  assert.deepEqual(s.list().map((t) => t.text), ["h1", "h2", "n1", "n2", "l1"]);
});

test("format marks high priority", () => {
  const s = createStore();
  s.add("x", "high");
  s.add("y");
  assert.equal(formatAll(s.list()), "! [ ] x\n[ ] y");
});

test("old behavior still works", () => {
  const s = createStore();
  const t = s.add("milk");
  s.complete(t.id);
  assert.equal(format(s.list()[0]), "[x] milk");
  assert.throws(() => s.add("  "));
});
