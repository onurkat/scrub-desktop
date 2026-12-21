import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { unzipSync, strFromU8 } from "fflate";
import { browser, bridge } from "./browser.mjs";
import { serve } from "./server.mjs";
const server = await serve(),
  b = await browser();
try {
  const page = await b.newPage();
  await bridge(page);
  await page.addInitScript(() => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = async (name, args) => {
      if (name === "choose_file" && qa.readError) throw "fileError";
      return invoke(name, args);
    };
  });
  await page.goto(server.url);
  await page.waitForFunction(() => qa.action);
  const source = Array.from(await readFile("test/fixtures/contract.docx"));
  await page.evaluate((bytes) => {
    qa.file = { name: "contract.docx", bytes };
  }, source);
  await page.locator("#tab-documents").click();
  await page.locator("#choose-document").click();
  await page.locator("#document-scrub").click();
  await page.waitForFunction(
    () => document.querySelector("#review").parentElement.id === "documents",
  );
  assert.match(
    await page.locator("#document-warnings").textContent(),
    /Images not inspected: 2/,
  );
  await page.locator("#copy").click();
  await page.locator("#document-confirm").waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => qa.saved), undefined);
  assert.match(await page.locator("#confirm-notices").textContent(), /Images not inspected: 2/);
  await page.keyboard.press("Escape");
  await page.locator("#document-confirm").waitFor({ state: "hidden" });
  assert.equal(await page.locator("#review").isVisible(), true);
  await page.locator("#copy").click();
  await page.locator("#document-cancel").click();
  assert.equal(await page.evaluate(() => qa.saved), undefined);
  await page.locator("#copy").click();
  await page.locator("#document-save-anyway").click();
  await page.waitForFunction(() => qa.saved);
  const processed = await page.evaluate(() => qa.saved.bytes);
  assert.notDeepEqual(processed, source);
  await page.locator("#mapping-save").click();
  const mapping = await page.evaluate(() => qa.saved.bytes);
  const exported = JSON.parse(new TextDecoder().decode(new Uint8Array(mapping)));
  assert.equal(exported.version, 1);
  assert.match(exported.scope, /^[A-Z0-9]{6}$/);
  assert.equal(await page.evaluate(() => qa.store.recent[0].mapping.scope), exported.scope);
  await page.evaluate((bytes) => {
    qa.file = { name: "mapping.json", bytes };
  }, mapping);
  await page.locator("#choose-mapping").click();
  await page.evaluate((bytes) => {
    qa.file = { name: "processed.docx", bytes };
  }, processed);
  await page.locator("#choose-document").click();
  await page.locator("#document-restore").click();
  await page.locator("#document-save").waitFor({ state: "visible" });
  await page.locator("#document-save").click();
  const restored = await page.evaluate(() => qa.saved.bytes);
  const text = (bytes) =>
    strFromU8(unzipSync(new Uint8Array(bytes))["word/document.xml"]).replace(
      /<[^>]*>/g,
      "",
    );
  assert.equal(text(restored), text(source));
  const choose = async (kind, file, readError = false) => {
    await page.evaluate(({ file, readError }) => {
      qa.file = file;
      qa.readError = readError;
    }, { file, readError });
    await page.locator("#choose-" + kind).click();
  };
  const encode = value => Array.from(new TextEncoder().encode(value));
  const valid = { name: "valid.json", bytes: encode(JSON.stringify({
    version: 1,
    placeholders: { "[EMAIL_1]": { category: "EMAIL", value: "sample@example.org" } },
  })) };
  const invalid = { name: "invalid.json", bytes: [...valid.bytes] };
  invalid.bytes[invalid.bytes.indexOf("@".charCodeAt(0))] = 0xff;
  await choose("document", { name: "label.txt", bytes: encode("[EMAIL_1]") });
  for (const [kind, file, readError] of [
    ["mapping", invalid, false],
    ["mapping", { name: "broken.json", bytes: encode("{") }, false],
    ["mapping", null, true],
    ["document", null, true],
  ]) {
    await choose("mapping", valid);
    await page.locator("#document-restore").click();
    await choose(kind, null);
    assert.equal(await page.locator("#document-preview").textContent(), "sample@example.org");
    assert(await page.locator("#document-save").isVisible());
    await choose(kind, file, readError);
    assert(await page.locator("#document-restore").isDisabled());
    assert(await page.locator("#document-save").isHidden());
    assert(await page.locator("#mapping-save").isHidden());
    assert.equal(await page.locator("#document-preview").textContent(), "");
    assert.equal(await page.locator("#" + kind + "-name").textContent(), "");
    assert.match(await page.locator("#status").textContent(), /Could not read or save/);
  }
  await choose("document", { name: "processed.docx", bytes: processed });
  console.log("Failed file reads, malformed JSON and invalid UTF-8 clear stale results. Cancel preserves them.");
  const [firstLabel] = Object.keys(exported.placeholders);
  const incomplete = { ...exported, placeholders: { ...exported.placeholders } };
  delete incomplete.placeholders[firstLabel];
  await page.evaluate((mapping) => {
    qa.file = { name: "incomplete.json", bytes: Array.from(new TextEncoder().encode(JSON.stringify(mapping))) };
    delete qa.saved;
  }, incomplete);
  await page.locator("#choose-mapping").click();
  await page.locator("#document-restore").click();
  await page.locator("#document-warnings").waitFor({state:"visible"});
  assert((await page.locator("#document-warnings").textContent()).includes(firstLabel));
  assert(await page.locator("#document-save").isHidden());
  assert(await page.locator("#document-preview").isHidden());
  await page.evaluate((mapping) => {
    qa.file = { name: "altered.txt", bytes: Array.from(new TextEncoder().encode(
      Object.keys(mapping.placeholders)[0] + " EMAIL_2_" + mapping.scope,
    )) };
  }, incomplete);
  await page.locator("#choose-document").click();
  await page.locator("#document-restore").click();
  await page.locator("#document-warnings").waitFor({state:"visible"});
  assert.match(await page.locator("#document-warnings").textContent(), /EMAIL_2_/);
  assert(await page.locator("#document-save").isHidden());
  assert.equal(await page.locator("#document-preview").textContent(), "");
  assert.equal(await page.evaluate(() => qa.saved), undefined);
  console.log("Partial DOCX and malformed text labels stop preview and save.");
  const drop = files => page.locator("#drop-zone").drop({ files });
  const note = { name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("note@example.org") };
  await drop(note);
  await page.locator("#document-scrub").click();
  assert.match(await page.locator("#output").textContent(), /EMAIL_1/);
  await drop([note, { ...note, name: "other.txt" }]);
  assert.match(await page.locator("#status").textContent(), /Could not read or save/);
  assert.equal(await page.locator("#document-name").textContent(), "");
  assert(await page.locator("#review").isHidden());
  assert(await page.locator("#document-scrub").isDisabled());
  assert(await page.locator("#document-restore").isDisabled());
  assert(await page.locator("#copy").isDisabled());
  console.log("Invalid multi-file drop clears the previous draft and save action.");
  await page.locator("#tab-dictionary").click();
  await page.evaluate(() => {
    qa.file = {
      name: "dictionary.csv",
      bytes: Array.from(
        new TextEncoder().encode(
          "term,category,aliases\nNorthstar,ORG,NS|Northern Star\n",
        ),
      ),
    };
  });
  await page.locator("#import-csv").click();
  assert.equal(await page.evaluate(() => qa.settings.dictionary.length), 0);
  await page.locator("#import-no").click();
  assert.equal(await page.evaluate(() => qa.settings.dictionary.length), 0);
  await page.locator("#import-csv").click();
  await page.locator("#import-yes").click();
  await page.waitForFunction(() => qa.settings.dictionary.length === 1);
  await page.locator("#dictionary-list button").first().click();
  await page.locator("#term").fill("Northstar Labs");
  await page.locator("#dictionary-form button[type=submit]").click();
  await page.locator("#export-csv").click();
  const csv = await page.evaluate(() =>
    new TextDecoder().decode(new Uint8Array(qa.saved.bytes)),
  );
  assert.match(csv, /Northstar Labs/);
  assert.match(csv, /NS\|Northern Star/);
  console.log(
    "Document UI saves DOCX and mapping, restores original document text; dictionary CSV import, inline edit and export pass.",
  );
} finally {
  await b.close();
  server.close();
}
