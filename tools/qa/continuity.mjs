import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { bridge, browser } from "./browser.mjs";
import { serve } from "./server.mjs";
import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";

const server = await serve();
const b = await browser();
const errors = [];
const p = await b.newPage({ viewport: { width: 800, height: 720 } });
const at = (name) => p.locator("#" + name);
const click = (name) => at(name).click();
const fill = (name, value) => at(name).fill(value);
const text = (name) => at(name).textContent();
const clipboard = () => p.evaluate(() => qa.clipboard);
const mappings = () => p.evaluate(() => qa.store);
const saved = () => p.evaluate(() => qa.saved.bytes);
const decode = (bytes) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(bytes));
async function session(persistent = false) {
  await p.goto(server.url);
  await p.waitForFunction(() => qa.action);
  if (persistent) {
    await click("tab-settings");
    await p.locator("summary[data-i18n=storage]").click();
    await click("keep-mappings");
    await click("tab-scrub");
  }
  assert.equal(await p.evaluate(() => qa.settings.keepMappings), persistent);
}
async function mask(source) {
  await fill("input", source);
  await click("run");
  await click("copy");
  return clipboard();
}
async function choose(name, bytes, kind = "document") {
  await p.evaluate((file) => { qa.file = file; }, { name, bytes: Array.from(bytes) });
  await click("choose-" + kind);
}
async function saveAndRestore(name, input, check) {
  await choose(name, input);
  await click("document-scrub");
  await click("copy");
  await p.waitForFunction(() => document.getElementById("document-confirm").open ||
    !document.getElementById("mapping-save").hidden);
  if (await at("document-confirm").isVisible()) await click("document-save-anyway");
  await at("mapping-save").waitFor();
  const masked = await saved();
  await click("mapping-save");
  const mapping = await saved();
  await check(masked, JSON.parse(decode(mapping)));
  await choose("mapping.json", mapping, "mapping");
  await choose(name, masked);
  await click("document-restore");
  await click("document-save");
  return saved();
}

try {
  p.setDefaultTimeout(5000);
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("request", (r) => { if (!r.url().startsWith(server.url)) errors.push(r.url()); });
  await bridge(p);
  await p.addInitScript(() => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = async (name, args) => {
      if (name === "save_settings" && qa.shortcutConflict) throw "shortcutConflict";
      if (name === "save_settings" && qa.autostartError) throw "autostartError";
      if (qa.reject === name) throw "storageError";
      return invoke(name, args);
    };
  });
  for (const persistent of [false, true]) {
    await session(persistent);
    assert(await at("run").isDisabled());
    await mask("seed@example.org");
    const original = "alice@example.org bob@example.org";
    const first = await mask(original);
    await p.locator(".match button").first().click();
    await click("copy");
    await click("warning-yes");
    await p.waitForFunction(() => qa.clipboard.startsWith("alice@example"));
    assert.equal(await clipboard(), "alice@example.org " + first.split(" ")[1]);
    await click("tab-restore");
    await fill("answer", first);
    await click("restore-run");
    assert.equal(await text("restored"), original);
    await fill("answer", first + " [EMAIL_X]");
    await click("restore-run");
    assert.equal(await text("restored"), "");
    assert(await at("verify-reply").isHidden());
    assert(await at("copy-restored").isDisabled());
    await click("tab-scrub");
    const before = await mappings();
    const previous = await clipboard();
    await p.evaluate(() => { qa.writeError = true; });
    await mask("temporary@example.org");
    assert.equal(await clipboard(), previous);
    assert.deepEqual(await mappings(), before);
    assert.match(await text("status"), /Mappings are unchanged/);
    await p.evaluate(() => { qa.writeError = false; });
    await click("copy");
    assert.match(await clipboard(), /EMAIL_4_/);
    console.log("PASS Recopy, malformed labels, failed write and retry. Persistent =", persistent);
  }

  await session();
  await mask("private@example.org");
  await click("tab-documents");
  await choose("sample.txt", strToU8("public@example.org"));
  await click("document-scrub");
  await click("copy");
  await at("mapping-save").waitFor();
  await click("tab-settings");
  await at("language").selectOption("tr");
  await click("tab-documents");
  await click("mapping-save");
  const exported = JSON.parse(decode(await saved()));
  assert.deepEqual(Object.values(exported.placeholders).map(e => e.value), ["public@example.org"]);
  await p.locator(".match button").first().click();
  assert(await at("mapping-save").isHidden());
  console.log("PASS Document-only export survives language change and invalidates on edit.");

  await session();
  await click("tab-dictionary");
  assert(await at("export-csv").isHidden());
  assert(await at("dictionary-search").isHidden());
  for (const name of ["Northstar", "NORTHSTAR"]) {
    await fill("term", name);
    await p.locator("#dictionary-form button[type=submit]").click();
  }
  assert.match(await text("status"), /Northstar/);
  assert.equal(await p.evaluate(() => qa.settings.dictionary.length), 1);
  await click("export-csv");
  await p.evaluate(() => { qa.file = qa.saved; });
  await click("import-csv");
  assert(await at("import-dialog").isVisible());
  await click("import-no");
  await p.evaluate(() => { qa.file = { ...qa.saved, bytes: Array.from(new TextEncoder().encode("term,category,aliases\nNorthstar,ORG,\nNORTHSTAR,ORG,")) }; });
  await click("import-csv");
  await p.waitForFunction(() => document.getElementById("status").textContent.includes("#2 = #3"));
  assert.equal(await p.evaluate(() => qa.settings.dictionary.length), 1);
  await click("tab-scrub");
  await fill("input", "draft@example.org");
  await click("run");
  await p.locator(".match button").first().click();
  for (const empty of [true, false]) {
    await p.evaluate((empty) => { qa.clipboard = ""; qa.clipboardError = !empty; }, empty);
    await click("from-clipboard");
    await p.waitForFunction(() => document.getElementById("status").textContent.includes("Copy some text"));
    assert.equal(await at("input").inputValue(), "draft@example.org");
    assert.equal(await text("output"), "draft@example.org");
    assert.equal(await p.evaluate(() => qa.hidden), false);
    await click("tab-restore");
    await fill("answer", "Draft reply");
    await click("restore-clipboard");
    assert.equal(await at("answer").inputValue(), "Draft reply");
    await click("tab-scrub");
  }
  await click("tab-settings");
  await p.evaluate(() => { qa.autostartError = true; });
  await click("autostart");
  assert.equal(await at("autostart").isChecked(), false);
  assert.equal(await p.evaluate(() => qa.settings.autostart), false);
  assert.match(await text("status"), /start at login.*system settings/i);
  await p.evaluate(() => { qa.autostartError = false; });
  console.log("PASS Rejected start at login keeps its previous value and explains what to check.");
  const shortcut = await at("scrub-shortcut").inputValue();
  await p.evaluate(() => { qa.shortcutConflict = true; });
  await at("scrub-shortcut").press("Control+Alt+R");
  await click("save-shortcuts");
  assert.match(await text("status"), /shortcut is unavailable/);
  await click("tab-scrub");
  await click("tab-settings");
  assert.equal(await at("scrub-shortcut").inputValue(), shortcut);
  console.log("PASS Duplicate dictionary, CSV import, empty clipboard, rejected shortcut.");

  await session();
  await mask("one@example.org");
  const firstId = (await mappings()).current;
  await click("new-conversation");
  const second = await mask("two@example.org");
  const secondId = (await mappings()).current;
  assert.notEqual(firstId, secondId);
  await click("tab-restore");
  await fill("answer", second);
  await click("restore-run");
  await p.evaluate(() => { qa.reject = "set_mappings"; });
  await at("recent").selectOption(firstId);
  assert.match(await text("status"), /Could not save local data/);
  assert.equal(await at("recent").inputValue(), secondId);
  assert.equal(await text("restored"), "");
  assert(await at("copy-restored").isHidden());
  await p.evaluate(() => { qa.reject = "save_settings"; });
  await click("tab-settings");
  await p.locator("summary[data-i18n=detectionOptions]").click();
  await fill("name-exceptions", "Test Example");
  await at("name-exceptions").press("Tab");
  assert.equal(await at("name-exceptions").inputValue(), "");
  await at("language").selectOption("tr");
  assert.equal(await at("language").inputValue(), "en");
  assert.match(await text("status"), /Could not save local data/);
  console.log("PASS Rejected conversation, exception and language changes leave the saved choices visible.");

  await session();
  await mask("unrelated@example.org");
  await click("tab-dictionary");
  await fill("term", "Northstar, Labs");
  await at("category").selectOption("ORG");
  await fill("aliases", "NSLX");
  await p.locator("#dictionary-form button[type=submit]").click();
  await click("tab-documents");
  for (const [name, value] of [
    ["sheet.csv", "\uFEFFid,phone,formula\r\n1,+44 7700 900123,=2+2\r\n"],
    ["headerless.csv", "one@example.org,two@example.org"],
    ["aliases.csv", "id,customer\n1,NSLX\n2,\"Northstar, Labs\"\n"],
    ["plain.txt", "\uFEFFone@example.org,two@example.org"],
    ["sample.md", "**one@example.org** and one@example.org"],
  ]) {
    const restored = await saveAndRestore(name, strToU8(value), async (masked, mapping) => {
      assert.doesNotMatch(decode(masked), /@example|900123/);
      assert.doesNotMatch(JSON.stringify(mapping), /unrelated/);
      if (name === "sheet.csv") {
        assert.match(decode(masked), /\[PHONE_1_/);
        assert.match(await text("review-warning"), /formulas/);
      }
      if (name === "aliases.csv") {
        assert.equal(Object.keys(mapping.placeholders).length, 1);
        assert.equal(mapping.variants[0].value, "NSLX");
        assert.doesNotMatch(decode(masked), /NSLX|Northstar/);
      }
    });
    assert.equal(decode(restored), value);
  }
  const source = unzipSync(await readFile("test/fixtures/contract.docx"));
  const links = "word/_rels/document.xml.rels";
  source[links] = strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId80" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="mailto:care@example.org" TargetMode="External"/></Relationships>');
  const restored = await saveAndRestore("sample.docx", zipSync(source), async (masked, mapping) => {
    assert.doesNotMatch(strFromU8(unzipSync(new Uint8Array(masked))[links]), /care@example/);
    assert.doesNotMatch(JSON.stringify(mapping), /unrelated/);
  });
  assert.match(strFromU8(unzipSync(new Uint8Array(restored))[links]), /care@example/);
  console.log("PASS CSV, alias variants, BOM, TXT, Markdown and DOCX link round trips.");
  assert.deepEqual(errors, []);
} finally {
  await b.close();
  server.close();
}
