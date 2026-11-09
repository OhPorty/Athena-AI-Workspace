import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "./store.js";
import { format } from "./format.js";

test("add and complete", () => {
  const s = createStore();
  const t = s.add("milk");
  s.complete(t.id);
  assert.equal(format(s.list()[0]), "[x] milk");
});
