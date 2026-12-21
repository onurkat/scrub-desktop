import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { browser, bridge } from "./browser.mjs";
import { serve } from "./server.mjs";

const server = await serve();
const b = await browser();
const log = [], errors = [], remote = [];
try {
  const page = await b.newPage({ viewport: { width: 800, height: 720 } });
  const loc = (id) => page.locator(id);
  const text = (id) => loc(id).textContent();
  const click = (id) => loc(id).click();
  const screenshot = (name) => page.screenshot({ path: "qa/screens/tr-" + name + ".png" });
  const record = (check) => { console.log("PASS", check); log.push(check); };
  await mkdir("qa/screens", { recursive: true });
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => { if (!r.url().startsWith(server.url)) remote.push(r.url()); });
  await bridge(page);
  await page.addInitScript(() => {
    qa.settings.language = "tr";
    qa.settings.welcomed = false;
  });
  await page.goto(server.url);
  await page.waitForFunction(() => qa.action);
  assert.equal(await text("#status"), "");
  assert.equal(await text("#run"), "Bilgileri maskele");
  await screenshot("welcome");
  const oldSettings = await page.evaluate(() => JSON.stringify(qa.settings));
  await click("#api-intro");
  await screenshot("api");
  assert.equal(await text("#api-status"), "");
  await click("#copy-doctor");
  assert.equal(await page.evaluate(() => qa.clipboard), "scrub doctor");
  for (const [provider, variable, command] of [
    ["openai", "OPENAI_API_KEY", "scrub run openai -- "],
    ["anthropic", "ANTHROPIC_API_KEY", "scrub run anthropic -- "],
    ["gemini", "GEMINI_API_KEY", "scrub run gemini -- "],
    ["claude", "ANTHROPIC_API_KEY", "scrub run claude"],
    ["codex", "OPENAI_API_KEY", "scrub run codex"],
  ]) {
    await loc("#api-client").selectOption(provider);
    assert((await text("#api-requirements")).includes(variable));
    assert.equal(await text("#run-command"), command);
    await click("#api-guide");
    const sel = (["claude", "codex"].includes(provider) ? "client=" : "provider=") + provider;
    assert.equal(await page.evaluate(() => qa.clipboard),
      "https://www.onurkat.com/scrub/guides/redact-ai-api-requests.html?lang=tr&" + sel);
    assert.match(await text("#api-steps li:last-child"), /engellenirse veya hata alırsanız durup/);
    await click("#copy-run");
    assert.equal(await page.evaluate(() => qa.clipboard), command);
    assert.match(await text("#api-status"), /Kopyalandı/);
    if (["codex", "claude"].includes(provider)) await screenshot("api-" + provider);
  }
  assert.equal(await page.evaluate(() => JSON.stringify(qa.settings)), oldSettings);
  assert.equal(await page.evaluate(() => qa.store.recent.length), 0);
  await click("#tab-scrub");
  record("API setup copies only fixed commands and guide URLs for five clients without saving settings.");
  await click("#dismiss-welcome");
  await loc("#input").fill("alex@example.com");
  await click("#run");
  await loc("#input").fill("billing@example.com");
  assert(await loc("#review").isHidden());
  assert(await loc("#copy").isDisabled());
  assert.equal(await text("#output"), "");
  assert.equal(await text("#matches"), "");
  await click("#run");
  await screenshot("scrub");
  await click("#copy");
  const label = await page.evaluate(() => qa.clipboard);
  assert.match(label, /^\[EMAIL_1_[A-Z0-9]{6}\]$/);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(qa.store)), /alex@example/);
  await click("#tab-restore");
  await loc("#answer").fill(label + " [EMAIL_99]");
  await click("#restore-run");
  assert.equal(await text("#restored"), "");
  assert(await loc("#copy-restored").isHidden());
  assert.match(await text("#unknown"), /0 geri yüklendi · 1 eşleşmedi/);
  await screenshot("partial");
  await loc("#answer").fill(label.toLowerCase());
  assert(await loc("#copy-restored").isHidden());
  assert.equal(await text("#restored"), "");
  assert.equal(await text("#unknown"), "");
  await click("#restore-run");
  assert.match(await text("#unknown"), /0 geri yüklendi · 1 eşleşmedi/);
  assert(await loc("#copy-restored").isHidden());
  record("Editing clears stale scrub and restore results. Partial and malformed labels remain explicit.");
  await click("#mapping-details summary");
  await page.waitForFunction(() => document.querySelector("#mapping-preview").textContent.includes("billing@example.com"));
  await loc("#conversation-name").fill("Örnek müşteri");
  await click("#name-save");
  assert.match(await text("#recent"), /Örnek müşteri/);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(qa.menuLabels)), /Örnek müşteri/);
  record("The selected conversation has an optional local name and a private mapping preview.");
  await click("#tab-dictionary");
  await loc("#term").fill("OriginalTerm");
  await click("#dictionary-form button[type=submit]");
  const csv = (line) => page.evaluate((row) => {
    qa.file = {name: "test.csv", bytes: Array.from(new TextEncoder().encode("term,category,aliases\n" + row + "\n"))};
  }, line);
  const terms = () => page.evaluate(() => qa.settings.dictionary.map(e => e.term));
  await csv("NextTerm,UNKNOWN,");
  await click("#import-csv");
  assert.match(await text("#status"), /CSV #2/);
  assert.deepEqual(await terms(), ["OriginalTerm"]);
  await csv("NextTerm,TERM,");
  await click("#import-csv");
  assert.match(await text("#import-counts"), /Silinen 0/);
  await click("input[value=replace]");
  assert.match(await text("#import-counts"), /Silinen 1/);
  await screenshot("dictionary");
  await click("#import-no");
  assert.deepEqual(await terms(), ["OriginalTerm"]);
  await click("#import-csv");
  await click("#import-yes");
  assert.deepEqual((await terms()).sort(), ["NextTerm", "OriginalTerm"]);
  await click("#import-csv");
  await click("input[value=replace]");
  await click("#import-yes");
  assert.deepEqual(await terms(), ["NextTerm"]);
  record("Invalid CSV row, cancel, default merge, explicit replacement and deletion counts.");
  await click("#tab-documents");
  const file = Array.from(await readFile("test/fixtures/contract.docx"));
  await page.evaluate(bytes => {qa.file={name:"contract.docx",bytes};}, file);
  await click("#choose-document");
  await click("#document-scrub");
  await loc("#copy").waitFor({state:"visible"});
  const box = await loc("#copy").boundingBox();
  assert(box.y + box.height <= 720);
  await screenshot("document");
  await click("#copy");
  await loc("#document-confirm").waitFor({ state: "visible" });
  assert.match(await text("#confirm-notices"), /2 öğe incelenemedi/);
  assert.match(await text("#confirm-notices"), /görseller: 2/);
  await screenshot("document-warning");
  await click("#document-cancel");
  assert.equal(await page.evaluate(() => qa.saved), undefined);
  record("Document save stays visible. The confirmation repeats the unchecked count and image count.");
  await click("#tab-settings");
  await screenshot("settings");
  await loc("#language").selectOption("en");
  assert.match(await text("#integration"), /Direct API calls bypass Scrub/);
  assert.match(await text("#integration"), /scrub hook check claude-code --project/);
  await click("#api-settings");
  assert.equal(await text("#doctor-command"), "scrub doctor");
  assert.match(await text("#api-steps li:last-child"), /blocked or fails, stop/);
  assert.equal(await text("#api-status"), "");
  await page.evaluate(async () => {
    qa.settings.skipReview = true;
    qa.clipboard = "contact@example.com\n-----BEGIN PRIVATE KEY-----\nsynthetic fixture";
    await qa.action({payload:"scrub"});
  });
  assert(await loc("#review-warning").isVisible());
  assert.equal(await page.evaluate(() => qa.hidden), false);
  await loc(".match button").last().click();
  assert.match(await text("#output"), /SECRET_/);
  assert.doesNotMatch(await text("#output"), /synthetic fixture/);
  await click("#cancel");
  await page.evaluate(async () => {
    qa.hidden = false;
    qa.settings.detectors.email = false;
    qa.clipboard = "contact@example.com +44 7700 900123";
    await qa.action({payload:"scrub"});
  });
  assert.match(await text("#review-warning"), /Checks turned off · Email/);
  assert.equal(await page.evaluate(() => qa.hidden), false);
  await click("#copy");
  await click("#warning-no");
  assert.equal(await page.evaluate(() => qa.clipboard), "contact@example.com +44 7700 900123");
  record("Warnings override automatic copy, including partial sensitive blocks and disabled checks.");
  assert.deepEqual(errors, []);
  assert.deepEqual(remote, []);
  await writeFile("qa/review-state.json", JSON.stringify({log, errors, remote}, null, 2)+"\n");
} finally {
  await b.close();
  server.close();
}
