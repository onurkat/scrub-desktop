import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubText } from "../engine/scrub.js";
import {
  emptyStore,
  commitMapping,
  currentMapping,
  bestRestore,
  validateStore,
} from "../ui/js/conversations.js";
const time = "2026-01-01T00:00:00Z";
test("continued conversation retains placeholders; a fresh one starts at one", () => {
  const first = scrubText("a@example.com");
  let store = commitMapping(emptyStore(), first.mapping, "one", time);
  const second = scrubText("b@example.com a@example.com", {
    mapping: currentMapping(store),
  });
  assert.equal(second.output, "[EMAIL_2] [EMAIL_1]");
  store = commitMapping(store, second.mapping, "unused", time);
  assert.equal(store.recent.length, 1);
  assert.equal(
    bestRestore("[EMAIL_2] [EMAIL_1] [EMAIL_2]", store).output,
    "b@example.com a@example.com b@example.com",
  );
  store = { ...store, current: null };
  assert.equal(
    scrubText("b@example.com", { mapping: currentMapping(store) }).output,
    "[EMAIL_1]",
  );
});
test("restore never substitutes another client's mapping for a partial or empty selection", () => {
  const one = scrubText("a@example.com b@example.com");
  let store = commitMapping(emptyStore(), one.mapping, "one", time);
  store = commitMapping(
    { ...store, current: null },
    scrubText("c@example.com").mapping,
    "two",
    time,
  );
  assert.equal(bestRestore("[EMAIL_1]", store).output, "c@example.com");
  assert.equal(
    bestRestore("[EMAIL_2] [EMAIL_1]", store).output,
    "[EMAIL_2] [EMAIL_1]",
  );
  assert.deepEqual(bestRestore("[EMAIL_2] [EMAIL_99]", store).unknown, [
    "[EMAIL_2]", "[EMAIL_99]",
  ]);
  assert.equal(bestRestore("plain text", store).hasTokens, false);
  assert.equal(bestRestore("[EMAIL_1]", { ...store, current: null }).output, "[EMAIL_1]");
  store.recent[0].name = "Test";
  assert.equal(commitMapping(store, currentMapping(store), "unused", time).recent[0].name, "Test");
});
test("an answer only restores from its own conversation, even with the recipients reversed", () => {
  const a = scrubText("a@example.com b@example.com", { scoped: true, scope: "ABC123" });
  const b = scrubText("b@example.com a@example.com", { scoped: true, scope: "DEF456" });
  let store = commitMapping(emptyStore(), a.mapping, "a", time);
  store = commitMapping({ ...store, current: null }, b.mapping, "b", time);
  assert.equal(bestRestore(b.output, store).output, "b@example.com a@example.com");
  for (const text of [
    a.output,
    "[EMAIL_1_DEF456] [EMAIL_2_ABC123]",
    "[EMAIL_1_DEF456] EMAIL_2_DEF456",
    "[EMAIL_1_DEF456] EMAIL_2",
    "[EMAIL_1_DEF456] [EMAIL_2_DEF456",
    "[EMAIL_1_DEF456] [EMAIL_2]",
  ]) {
    const result = bestRestore(text, store);
    assert.ok(result.unknown.length);
    assert.equal(result.count, 0);
    assert.equal(result.output, text);
  }
  assert.equal(bestRestore(a.output, { ...store, current: "a" }).output, "a@example.com b@example.com");
});
test("a conflicting branch cannot silently change a label even with the same code", () => {
  const a = scrubText("a@example.com b@example.com", { scoped: true, scope: "ABC123" });
  const b = scrubText("a@example.com c@example.com", { scoped: true, scope: "ABC123" });
  let store = commitMapping(emptyStore(), a.mapping, "a", time);
  store = commitMapping({ ...store, current: null }, b.mapping, "b", time);
  assert.equal(bestRestore("[EMAIL_1_ABC123]", store).output, "a@example.com");
  assert.deepEqual(bestRestore(a.output, store).unknown, ["[EMAIL_2_ABC123]"]);
  assert.equal(bestRestore(a.output, store).output, a.output);
});
test("bounded history and malformed store validation", () => {
  let store = emptyStore();
  for (let i = 0; i < 12; i++)
    store = commitMapping(
      { ...store, current: null },
      scrubText(`a${i}@example.com`).mapping,
      String(i),
      time,
    );
  assert.equal(store.recent.length, 10);
  assert.equal(store.current, "11");
  assert.throws(() => validateStore({ ...store, current: "missing" }));
  assert.throws(() =>
    validateStore({ ...store, recent: [store.recent[0], store.recent[0]] }),
  );
});

test("editing a copied preview cannot drop or reassign a label", () => {
  const options = { scoped: true, scope: "ABC123" };
  const seed = scrubText("seed@example.org", options);
  const original = "alice@example.org bob@example.org";
  const copy = scrubText(original, { mapping: seed.mapping });
  const store = commitMapping(emptyStore(), copy.mapping, "active", time);
  const keep = [copy.matches[0]];
  const stale = scrubText(original, { mapping: seed.mapping, keep });
  for (const mapping of [seed.mapping, stale.mapping]) {
    assert.throws(() => commitMapping(store, mapping, "ignored", time), /mappingConflict/);
  }
  const corrected = scrubText(original, { mapping: currentMapping(store), keep });
  assert.equal(corrected.output, "alice@example.org [EMAIL_3_ABC123]");
  const updated = commitMapping(store, corrected.mapping, "ignored", time);
  assert.equal(bestRestore(copy.output, updated).output, original);
});

test("a missing or nonnumeric label index blocks the whole reply", () => {
  const source = scrubText("alice@example.org", { scoped: true, scope: "ABC123" });
  const store = commitMapping(emptyStore(), source.mapping, "active", time);
  for (const token of ["[EMAIL_X]", "[EMAIL_X_ABC123]", "[EMAIL__ABC123]", "[EMAIL_2_]"]) {
    const text = source.output + " " + token;
    const result = bestRestore(text, store);
    assert.ok(result.unknown.length, token);
    assert.equal(result.count, 0);
    assert.equal(result.output, text);
  }
});
