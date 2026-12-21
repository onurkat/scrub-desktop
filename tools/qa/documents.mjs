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
