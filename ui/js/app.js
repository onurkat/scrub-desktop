import { docxWarnings } from "../vendor/docx-warnings.js";
import { categories, defaults as detectorDefaults } from "../engine/detect.js";
import { scrubText, scrub } from "../engine/scrub.js";
import { restoreDocx } from "../engine/docx.js";
import { finalizeCSV, restoreCSV } from "../engine/csv.js";
import { placeholderPattern, validateMapping } from "../engine/restore.js";
import {
  fold,
  normalizeDictionary,
  planDictionary,
  importDictionary,
  exportDictionary,
} from "../engine/dictionary.js";
import {
  emptyStore,
  validateStore,
  currentMapping,
  commitMapping,
  bestRestore,
} from "./conversations.js";
import {
  t,
  setLanguage,
  translate,
  languages,
  formatShortcut,
} from "./i18n.js";
const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
let settings,
  store,
  review = null,
  savingReview = false,
  clipboardMode = false,
  restored = null,
  incoming = null,
  documentRevision = 0,
  documentFile = null,
  documentResult = null,
  documentMapping = null,
  editIndex = -1,
  aliases = [];
const detectorKeys = {
  person: "detectPerson",
  email: "detectEmail",
  phone: "detectPhone",
  iban: "detectIban",
  card: "detectCard",
  nationalId: "detectNationalId",
  secret: "detectSecret",
  url: "detectUrl",
  address: "detectAddress",
  money: "detectMoney",
  nameHeuristic: "detectNameHeuristic",
};
const categoryKeys = {
  EMAIL: "detectEmail",
  PHONE: "detectPhone",
  IBAN: "detectIban",
  CARD: "detectCard",
  ID: "detectNationalId",
  SECRET: "detectSecret",
  URL: "detectUrl",
  ADDRESS: "detectAddress",
  MONEY: "detectMoney",
  PERSON: "categoryPerson",
  ORG: "categoryOrg",
  TERM: "categoryTerm",
};
function status(key, ...args) {
  $("status").textContent = t(key, ...args);
}
function failure(error) {
  const key = error instanceof Error ? error.message : String(error);
  if (key === "clipboardRollbackError") {
    $("status").textContent = t("copyFailed") + " " + t("storageError");
    return;
  }
  if (key === "clipboardError") return status("copyFailed");
  if (key === "storeBusy") return status("storageError");
  status(
    [
      "shortcutConflict",
      "autostartError",
      "mappingConflict",
      "storageError",
      "fileError",
      "clipboardEmpty",
    ].includes(key)
      ? key
      : "genericError",
  );
}
function on(id, event, fn) {
  $(id).addEventListener(event, async (e) => {
    try {
      await fn(e);
    } catch (error) {
      failure(error);
    }
  });
}
function tab(name) {
  $("status").textContent = "";
  if (name !== "restore" && restored) {
    if (restored.clipboard) $("answer").value = "";
    clearRestore();
  }
  if (name === "api") renderClient();
  for (const button of document.querySelectorAll("[role=tab]")) {
    const selected = button.id === "tab-" + name;
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
    $(button.getAttribute("aria-controls")).hidden = !selected;
  }
}
async function persist(next) {
  store = validateStore(await invoke("set_mappings", { value: next }));
  clearRestore();
  await renderRecent();
}
async function save(value) {
  settings = await invoke("save_settings", { value });
  if (value.scrubShortcut) renderSettings();
  if (value.dictionary || value.detectors) {
    clearReview();
    clearDocument();
  }
  if (value.dictionary) status("dictionaryUpdated", settings.dictionary.length);
  else status("settingsSaved");
  await renderRecent();
}
function policy() {
  return {
    scoped: true,
    scope: review?.scope,
    csv: !!review?.csv,
    docx: !!review?.docx,
    dictionary: settings.dictionary,
    detectors: settings.detectors,
    mapping: review?.base,
    keep: review?.keep || [],
    manual: review?.manual || [],
  };
}
const count = (result) =>
  Object.values(result.report.counts).reduce((a, b) => a + b, 0);
async function notify(key, ...args) {
  status(key, ...args);
  await invoke("notify", { message: t(key, ...args) });
}
function clearRestore() {
  restored = null;
  $("unknown").textContent = $("restored").textContent = "";
  $("unknown").classList.remove("unmatched");
  $("verify-reply").checked = false;
  $("copy-restored").disabled = true;
  $("restored").hidden = $("restore-check").hidden = $("copy-restored").hidden = true;
}
function clearDocument() {
  documentRevision++;
  documentResult = null;
  $("document-warnings").replaceChildren();
  $("document-warnings").hidden = true;
  $("document-preview").textContent = "";
  $("document-preview").hidden = $("document-save").hidden = $("mapping-save").hidden = true;
}
function clearReview(clearInput = false) {
  if (review?.file) clearDocument();
  review = null;
  $("review").hidden = true;
  $("copy").disabled = true;
  $("review-count").textContent = $("review-warning").textContent = "";
  $("review-warning").hidden = true;
  if (clearInput) $("input").value = "";
  syncComposer();
  $("output").textContent = "";
  $("highlights").replaceChildren();
  $("matches").replaceChildren();
  $("status").textContent = "";
}
function syncComposer() {
  $("sample").hidden = !!$("input").value;
  $("run").disabled = !$("input").value.trim();
}
function leaveCompact() {
  clipboardMode = false;
  document.body.classList.remove("clipboard-review");
}
function showMapping() {
  const row = store.recent.find((r) => r.id === store.current);
  $("mapping-details").hidden = !row;
  $("mapping-details").open = false;
  $("conversation-name").value = row?.name || "";
  $("mapping-preview").textContent = "";
}
async function renderRecent() {
  $("recent").replaceChildren(new Option(t("recentChoose"), ""));
  const rows = store.recent.map((row) => ({
    id: row.id,
    label:
      new Intl.DateTimeFormat(document.documentElement.lang, {
        dateStyle: "short",
        timeStyle: "medium",
      }).format(new Date(row.time)) +
      " · " +
      Object.keys(row.mapping.placeholders).length,
  }));
  // Custom names stay in the local selector, outside notifications and the system tray.
  rows.forEach((row, i) => {
    const { name, mapping } = store.recent[i];
    const label = [name, mapping.scope, row.label].filter(Boolean).join(" · ");
    $("recent").add(new Option(label, row.id));
  });
  showMapping();
  $("recent").value = store.current || "";
  await invoke("menu_labels", {
    labels: {
      scrubClipboard:
        t("scrubClipboard") +
        " (" +
        formatShortcut(settings.scrubShortcut) +
        ")",
      restoreClipboard:
        t("restoreClipboard") +
        " (" +
        formatShortcut(settings.restoreShortcut) +
        ")",
      openScrub: t("actionTitle"),
      dictionary: t("tabDictionary"),
      recent: t("recentLabel"),
      settings: t("tabSettings"),
      quit: t("quit"),
    },
    recent: rows,
  });
}
function renderOutput(value) {
  const output = document.createDocumentFragment();
  let offset = 0;
  for (const match of value.matchAll(placeholderPattern)) {
    output.append(value.slice(offset, match.index), el("mark", match[0]));
    offset = match.index + match[0].length;
  }
  output.append(value.slice(offset));
  $("output").replaceChildren(output);
}
function renderReview(changed = false) {
  // Editing a saved document starts a new scope so its old JSON stays valid.
  if (changed && review.saved) {
    review.saved = false;
    review.scope = undefined;
  }
  review.result = scrubText(review.original, policy());
  review.scope = review.result.mapping.scope;
  review.candidates = scrubText(review.original, {
    ...policy(),
    keep: [],
  }).matches;
  renderOutput(review.result.output);
  const applied = new Map(review.result.matches.map((m) => [m.start, m.placeholder]));
  $("review").hidden = false;
  $("copy").disabled = false;
  $("copy").textContent = t(review.file ? "saveDocument" : "copyScrubbed");
  if (review.file) {
    $("mapping-save").hidden = !review.saved;
    if (documentResult) showDocumentWarnings(documentResult);
  }
  $("matches").replaceChildren();
  $("highlights").replaceChildren();
  const groups = new Map();
  for (const match of review.candidates) {
    if (!groups.has(match.category)) groups.set(match.category, []);
    groups.get(match.category).push(match);
  }
  const kept = (m) =>
    review.keep.some((k) => k.start === m.start && k.end === m.end);
  const toggle = (matches, keep) => {
    review.keep = review.keep.filter(
      (k) => !matches.some((m) => m.start === k.start && m.end === k.end),
    );
    if (keep)
      review.keep.push(...matches.map(({ start, end }) => ({ start, end })));
    renderReview(true);
  };
  for (const [category, matches] of groups) {
    const group = el("section", undefined, "match-group");
    group.append(el("h3", t(categoryKeys[category]) + " · " + matches.length));
    const actions = el("div", undefined, "actions");
    for (const [key, keep] of [
      ["keepCategory", true],
      ["replaceAll", false],
    ]) {
      const button = el("button", t(key));
      button.addEventListener("click", () => {
        toggle(matches, keep);
        $("matches").querySelector("button")?.focus();
      });
      actions.append(button);
    }
    group.append(actions);
    const rows = new Map();
    for (const m of matches) {
      const key = m.placeholder || m.value;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push(m);
    }
    for (const occurrences of rows.values()) {
      const m = occurrences[0];
      const row = el("div", undefined, "match");
      row.id = "match-" + m.start;
      const text = el("span");
      const original = el("bdi", m.value);
      if (["PHONE", "IBAN", "CARD", "EMAIL", "URL", "ID"].includes(category)) original.dir = "ltr";
      text.append(original);
      const replacement = applied.get(m.start);
      if (replacement) text.append(" → ", el("mark", replacement));
      else if (kept(m)) text.append(el("br"), el("strong", t("visibleInCopy"), "exposed"));
      const button = el(
        "button",
        t(occurrences.every(kept) ? "replaceItem" : "keepOriginal"),
      );
      button.setAttribute("aria-pressed", String(occurrences.every(kept)));
      button.addEventListener("click", () => {
        toggle(occurrences, !occurrences.every(kept));
        $("match-" + m.start)
          ?.querySelector("button")
          .focus();
      });
      if (m.reason && ['nameTitle','nameGreeting','nameSignoff','nameHeader','nameEmail','namePair','nameAlias'].includes(m.reason)) text.append(el('br'),el('small',t(m.reason)+(m.detail?' '+m.detail:'')));
      row.append(text, button);
      group.append(row);
    }
    $("matches").append(group);
  }
  let offset = 0;
  for (const m of review.candidates) {
    $("highlights").append(
      document.createTextNode(review.original.slice(offset, m.start)),
    );
    const button = el(
      "button",
      review.original.slice(m.start, m.end),
      kept(m) ? "kept" : "highlight",
    );
    if (m.category === "PHONE") button.dir = "ltr";
    button.addEventListener("click", () => {
      const first = review.candidates.find(
        (x) =>
          x.category === m.category &&
          (x.placeholder || x.value) === (m.placeholder || m.value),
      );
      $("match-" + first.start)?.scrollIntoView({ block: "nearest" });
      $("match-" + first.start)
        ?.querySelector("button")
        .focus();
    });
    $("highlights").append(button);
    offset = m.end;
  }
  $("highlights").append(
    document.createTextNode(review.original.slice(offset)),
  );
  for (const suggestion of review.result.report.review) {
    if (
      review.candidates.some(
        (m) =>
          m.start === suggestion.offset &&
          m.end === suggestion.offset + suggestion.text.length,
      )
    )
      continue;
    const row = el("div", undefined, "match");
    const unclosedKey = suggestion.text.startsWith("-----BEGIN ");
    const label = unclosedKey ? t("detectSecret") + " · " + suggestion.text + "…" : suggestion.text;
    row.append(el("span", t("reviewSuggestion", label)));
    const accept = el("button", t("replaceItem"));
    accept.addEventListener("click", () => {
      review.manual = [
        ...(review.manual || []),
        {
          start: suggestion.offset,
          end: unclosedKey ? review.original.length : suggestion.offset + suggestion.text.length,
          category: unclosedKey ? "SECRET" : "PERSON",
        },
      ];
      renderReview(true);
    });
    row.append(accept);
    $("matches").append(row);
  }
  const total = count(review.result) + (review.file ? documentResult?.report?.mailto || 0 : 0);
  $("review-count").textContent = t("replacementsCount", total);
  const warnings = [];
  if (review.conflict) warnings.push(t("mappingConflict"));
  const disabled = Object.keys(detectorKeys).filter(
    (key) => detectorDefaults[key] && settings.detectors[key] === false,
  );
  if (disabled.length) {
    warnings.push(t("disabledChecks") + " · " + disabled.map((key) => t(detectorKeys[key])).join(", "));
  }
  if (review.keep.length) warnings.push(t("visibleInCopy") + " · " + review.keep.length);
  if (review.result.report.csvFormulaCount) warnings.push(t("csvFormulaWarning", review.result.report.csvFormulaCount));
  if (!total) warnings.push(t("unchanged"));
  if (review.result.report.review.length || review.result.mapping.keptPlaceholders) {
    warnings.push(t("scrubIntro"));
  }
  review.warning = warnings.join(" ");
  $("review-warning").textContent = review.warning;
  $("review-warning").hidden = !review.warning;
  if (clipboardMode) $("status").textContent = "";
  else status("replacementsCount", total);
}
function runText(text, file = null, scope) {
  if (!file) clearReview();
  if (!text.trim() && !file) {
    status("originalPlaceholder");
    $("input").focus();
    return;
  }
  $(file ? "documents" : "scrub").append($("review"));
  review = {
    original: text,
    file,
    scope,
    // A document export must not inherit private values from earlier conversations.
    base: file ? undefined : currentMapping(store),
    docx: !!file && /\.docx$/i.test(file.name),
    csv: !!file && /\.csv$/i.test(file.name),
    saved: false,
    keep: [],
    result: null,
    candidates: [],
  };
  renderReview();
}
function showDocumentWarnings(result) {
  const notices = docxWarnings(result.report?.skipped);
  const lines = notices.map(([key, ...args]) => t(key, ...args));
  const details = result.report?.unchecked;
  if (details) {
    const total = Object.values(details).reduce((n, v) => n + v, 0);
    if (total) lines.unshift(t("unchecked", total, details.links, details.properties, details.customXml));
  }
  if (result.unknown?.length) lines.push(t("unknownKept", result.unknown.join(", ")));
  $("document-warnings").replaceChildren(...lines.map((line) => el("li", line)));
  $("document-warnings").hidden = !lines.length;
  return lines;
}
async function confirmAction(dialog, cancel) {
  dialog.returnValue = "";
  const answer = new Promise((resolve) =>
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "save"), { once: true }),
  );
  dialog.showModal();
  cancel.focus();
  return answer;
}
async function approveWarning(text, label) {
  $("warning-text").textContent = text;
  $("warning-yes").textContent = t(label);
  return confirmAction($("warning-confirm"), $("warning-no"));
}
async function approveDocument(result, warning = "") {
  const lines = showDocumentWarnings(result);
  if (!lines.length && !warning) return true;
  $("document-confirm-text").textContent = t("reviewDocument");
  $("confirm-notices").replaceChildren(
    ...[...lines, warning].filter(Boolean).map((line) => el("li", line)),
  );
  return confirmAction($("document-confirm"), $("document-cancel"));
}
async function copyReview() {
  if (savingReview || !review) return;
  savingReview = true;
  const draft = review;
  try {
    await saveReview();
  } catch (error) {
    if ((error?.message ?? error) !== "mappingConflict" || review !== draft) throw error;
    // Keep the original draft, never the conflicting labels or confirmation.
    const boot = await invoke("bootstrap");
    if (review !== draft) return;
    store = { ...validateStore(boot.mappings), current: null };
    clearRestore();
    review.base = review.scope = undefined;
    review.saved = false;
    review.conflict = true;
    renderReview();
    await renderRecent();
    $("review-warning").focus();
  } finally {
    savingReview = false;
  }
}
async function saveReview() {
  if (!review || $("copy").disabled) return;
  const snapshot = review.result;
  const current = () => review?.result === snapshot && (review.file ? review.file === documentFile : $("input").value === review.original);
  if (!current()) {
    clearReview();
    return;
  }
  if (review.file) {
    const file = review.file;
    const result = review.docx
      ? await scrub({ kind: "docx", bytes: file.bytes }, policy())
      : snapshot;
    if (!current()) return;
    if (review.csv) finalizeCSV(result);
    if (!current() || !(await approveDocument(result, review.warning)) || !current()) return;
    if (
      await fileSave(
        file.name.replace(/(\.[^.]+)$/, "-scrubbed$1"),
        result.output,
        commitMapping({ ...store, current: review.saved ? store.current : null }, result.mapping, crypto.randomUUID(), new Date().toISOString()),
      ) && current()
    ) {
      const boot = await invoke("bootstrap");
      if (!current()) return;
      store = validateStore(boot.mappings);
      clearRestore();
      await renderRecent();
      if (!current()) return;
      documentResult = result;
      review.saved = true;
      $("mapping-save").hidden = false;
      status("documentSaved");
    }
    return;
  }
  if (review.warning && !(await approveWarning(review.warning, "copyScrubbed"))) return;
  if (!current()) return;
  const result = snapshot;
  const mappings = commitMapping(store, result.mapping, crypto.randomUUID(), new Date().toISOString());
  try {
    store = validateStore(await invoke("write_clipboard", { text: result.output, mappings }));
  } catch (error) {
    if ((error?.message ?? error) !== "clipboardError") throw error;
    $("status").textContent = t("copyFailed") + " " + t("mappingsUnchanged");
    return;
  }
  if (current()) review.base = currentMapping(store);
  clearRestore();
  await renderRecent();
  if (!current()) return;
  const n = count(result);
  if (clipboardMode) {
    clearReview(true);
    leaveCompact();
    await invoke("hide_window");
    const categories = Object.entries(result.report.counts)
      .map(([key, value]) => t(categoryKeys[key]) + ": " + value)
      .join(", ");
    status("scrubbedNotice", n);
    await invoke("notify", {
      message: t("scrubbedNotice", n) + " " + categories,
    });
  } else status("copiedScrubbed");
}
async function clipboardScrub(shortcut = false) {
  // Wayland needs a focused window. Read before discarding any unsaved work.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const text = await invoke("read_clipboard").catch(() => "");
  if (!text.trim()) {
    if (shortcut) {
      await notify("clipboardEmpty");
      await invoke("hide_window");
    } else status("clipboardEmpty");
    return;
  }
  const boot = await invoke("bootstrap");
  clearReview(true);
  clearRestore();
  settings = boot.settings;
  store = validateStore(boot.mappings);
  await renderRecent();
  clipboardMode = true;
  document.body.classList.add("clipboard-review");
  tab("scrub");
  $("input").value = text;
  runText($("input").value);
  if (settings.skipReview && !review.warning) await copyReview();
  else if (settings.skipReview && review.warning) {
    $("output").focus({ preventScroll: true });
    await invoke("notify", { message: t("scrubIntro") });
  }
  else if (review.warning) $("output").focus({ preventScroll: true });
  else $("copy").focus({ preventScroll: true });
}
async function restoreText(text, clipboard = false) {
  clearRestore();
  $("answer").value = text;
  const result = bestRestore($("answer").value, store);
  $("status").textContent = "";
  if (!result.hasTokens) {
    if (clipboard) await notify("noPlaceholders");
    else status("noPlaceholders");
    return;
  }
  $("unknown").textContent = t("restoreCount", result.count, result.unknown.length);
  if (result.unknown.length) {
    $("unknown").classList.add("unmatched");
    $("unknown").textContent += " · " + result.unknown.join(", ") + ". " + t("restoreHelp");
    $("unknown").focus();
    return;
  }
  restored = { ...result, source: $("answer").value, clipboard };
  $("restored").textContent = result.output;
  $("restored").hidden = $("restore-check").hidden = $("copy-restored").hidden = false;
  $("restored").focus();
  if (clipboard) await invoke("notify", { message: t("restoreCount", result.count, 0) });
}
async function selfTest() {
  let previous,
    success = false;
  try {
    previous = await invoke("read_clipboard");
    const result = scrubText("canary@example.invalid");
    if (result.output !== "[EMAIL_1]") throw new Error();
    await invoke("write_clipboard", { text: result.output });
    success =
      (await invoke("read_clipboard")) === result.output &&
      bestRestore(
        result.output,
        commitMapping(
          emptyStore(),
          result.mapping,
          "test",
          new Date().toISOString(),
        ),
      ).output === "canary@example.invalid";
  } catch {
    success = false;
  } finally {
    if (previous !== undefined) {
      try {
        await invoke("write_clipboard", { text: previous });
        success = success && (await invoke("read_clipboard")) === previous;
      } catch {
        success = false;
      }
    }
    await invoke("finish_self_test", { success, previous: previous ?? null });
  }
}
async function action(name) {
  if (name === "self-test") return selfTest();
  if (name === "scrub") return clipboardScrub(true);
  leaveCompact();
  if (name === "restore") {
    const text = await invoke("read_clipboard").catch(() => "");
    if (!text.trim()) return status("clipboardEmpty");
    clearReview();
    clearRestore();
    tab("restore");
    const boot = await invoke("bootstrap");
    store = validateStore(boot.mappings);
    await renderRecent();
    return restoreText(text, true);
  }
  if (name.startsWith("recent:")) {
    clearReview();
    await persist({ ...store, current: name.slice(7) });
    tab("restore");
    status("mappingSelected");
    return;
  }
  tab(["dictionary", "settings"].includes(name) ? name : "scrub");
}
function renderAliases() {
  $("alias-chips").replaceChildren();
  for (const [index, alias] of aliases.entries()) {
    const chip = el("span", alias, "chip");
    const button = el("button", "×");
    button.type = "button";
    button.setAttribute("aria-label", t("removeAlias", alias));
    button.addEventListener("click", () => {
      aliases.splice(index, 1);
      renderAliases();
      $("aliases").focus();
    });
    chip.append(button);
    $("alias-chips").append(chip);
  }
}
function addAlias() {
  const value = $("aliases").value.trim().replace(/,$/, "");
  if (value && !aliases.includes(value)) aliases.push(value);
  $("aliases").value = "";
  renderAliases();
}
function resetForm() {
  editIndex = -1;
  aliases = [];
  $("dictionary-form").reset();
  $("form-home").after($("dictionary-form"));
  $("edit-cancel").hidden = true;
  renderAliases();
}
function renderDictionary() {
  if (editIndex >= 0) resetForm();
  const empty = !settings.dictionary.length;
  $("dictionary-search").hidden = $("search-label").hidden = $("export-csv").hidden = empty;
  if (empty) $("dictionary-search").value = "";
  const query = $("dictionary-search").value.toLocaleLowerCase();
  $("dictionary-list").replaceChildren();
  if (!settings.dictionary.length)
    $("dictionary-list").append(el("p", t("dictionaryEmpty")));
  for (const [index, entry] of settings.dictionary.entries()) {
    if (
      ![entry.term, ...entry.aliases]
        .join(" ")
        .toLocaleLowerCase()
        .includes(query)
    )
      continue;
    const row = el("article", undefined, "entry");
    row.append(
      el("strong", entry.term),
      el("p", [t(categoryKeys[entry.category]), ...entry.aliases].join(" · ")),
    );
    const edit = el("button", t("edit"));
    edit.addEventListener("click", () => {
      editIndex = index;
      $("term").value = entry.term;
      $("category").value = entry.category;
      aliases = [...entry.aliases];
      row.append($("dictionary-form"));
      $("edit-cancel").hidden = false;
      renderAliases();
      $("term").focus();
    });
    const remove = el("button", t("delete"));
    remove.addEventListener("click", async () => {
      try {
        await save({
          dictionary: settings.dictionary.filter((_, i) => i !== index),
        });
        resetForm();
        renderDictionary();
      } catch (error) {
        failure(error);
      }
    });
    row.append(edit, remove);
    $("dictionary-list").append(row);
  }
}
async function fileSave(name, bytes, mappings = null) {
  return invoke("save_file", {
    name,
    mappings,
    bytes: Array.from(
      typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
    ),
  });
}
function clearFile() {
  if (review?.file) clearReview();
  else clearDocument();
  documentFile = null;
  $("document-scrub").disabled = $("document-restore").disabled = true;
  $("drop-zone").classList.remove("selected");
  $("document-name").textContent = "";
  $("document-hint").hidden = false;
}
function clearDocumentMapping() {
  if (review?.file) clearReview();
  else clearDocument();
  documentMapping = null;
  $("mapping-name").textContent = "";
  $("mapping-name").hidden = $("document-restore").disabled = true;
}
function selectFile(file) {
  if (!/\.(docx|txt|csv|md)$/i.test(file.name) || file.bytes.length > 100 * 1024 * 1024)
    throw new Error("fileError");
  documentFile = { name: file.name, bytes: new Uint8Array(file.bytes) };
  $("drop-zone").classList.add("selected");
  $("document-hint").hidden = true;
  $("document-name").textContent = file.name;
  $("document-scrub").disabled = false;
  $("document-restore").disabled = !documentMapping;
  $("status").textContent = "";
}
async function runDocument(restore = false) {
  if (!documentFile) return;
  clearReview();
  clearDocument();
  const revision = documentRevision;
  const file = documentFile;
  const docx = /\.docx$/i.test(file.name);
  const csv = /\.csv$/i.test(file.name);
  const input = docx
    ? { kind: "docx", bytes: file.bytes }
    : { kind: "text", text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes) };
  if (restore && !documentMapping) throw new Error("fileError");
  const result = !restore
    ? await scrub(input, {
        scoped: true,
        dictionary: settings.dictionary,
        detectors: settings.detectors,
        csv,
      })
    : docx
      ? await restoreDocx(file.bytes, documentMapping)
      : csv
        ? restoreCSV(input.text, documentMapping)
      : bestRestore(
          input.text,
          commitMapping(emptyStore(), documentMapping, "import", new Date().toISOString()),
        );
  if (revision !== documentRevision) return;
  documentResult = result;
  showDocumentWarnings(result);
  if (!restore) {
    runText(result.inputText, file, result.mapping.scope);
    return;
  }
  if (result.unknown?.length) {
    $("document-warnings").focus();
    return;
  }
  $("document-preview").textContent = typeof result.output === "string"
    ? result.output
    : t("saveDocument");
  $("document-preview").hidden = false;
  $("document-save").hidden = false;
}
function renderShortcuts() {
  $("scrub-shortcut").dataset.accelerator = settings.scrubShortcut;
  $("scrub-shortcut").value = formatShortcut(settings.scrubShortcut);
  $("restore-shortcut").dataset.accelerator = settings.restoreShortcut;
  $("restore-shortcut").value = formatShortcut(settings.restoreShortcut);
}
function renderSettings() {
  for (const [id, key] of [
    ["skip-review", "skipReview"],
    ["keep-mappings", "keepMappings"],
    ["autostart", "autostart"],
  ])
    $(id).checked = settings[key];
  renderShortcuts();
  $("name-exceptions").value = (settings.detectors.nameExceptions || []).join("\n");
  $("detectors").replaceChildren();
  $("welcome-help").textContent = t("welcomeClipboard", settings.scrubShortcut, settings.restoreShortcut);
  for (const [key, label] of Object.entries(detectorKeys)) {
    const wrapper = el("label", undefined, "check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = settings.detectors[key] ?? detectorDefaults[key];
    input.addEventListener("change", async () => {
      try {
        await save({
          detectors: { ...settings.detectors, [key]: input.checked },
        });
      } catch (error) {
        input.checked = !input.checked;
        failure(error);
      }
    });
    wrapper.append(input, el("span", t(label)));
    $("detectors").append(wrapper);
  }
  const type = $("category").value;
  $("category").replaceChildren(...categories.map((key) => new Option(t(categoryKeys[key]), key)));
  $("category").value = type || "PERSON";
  $("language").replaceChildren(new Option(t("automaticLanguage"), "auto"));
  for (const code of languages)
    $("language").add(
      new Option(
        new Intl.DisplayNames([code.replace("_", "-")], {
          type: "language",
        }).of(code.replace("_", "-")),
        code,
      ),
    );
  $("language").value = settings.language;
  $("active-language").textContent = new Intl.DisplayNames(
    [document.documentElement.lang], { type: "language" },
  ).of(document.documentElement.lang);
  renderClient();
}

// Only copy a fixed command. Do not interpolate form text or launch a shell.
const clients = new Map([
  ["openai", ["OPENAI_API_KEY", "OpenAI · /v1/responses · /v1/chat/completions"]],
  ["anthropic", ["ANTHROPIC_API_KEY", "Anthropic · /v1/messages"]],
  ["gemini", ["GEMINI_API_KEY", "Gemini Developer API · generateContent"]],
  ["claude", ["ANTHROPIC_API_KEY", "Claude Code · /v1/messages", "Claude Code"]],
  ["codex", ["OPENAI_API_KEY", "Codex CLI · /v1/responses", "Codex CLI"]],
]);
function clientCommand() {
  const client = $("api-client").value;
  if (!clients.has(client)) throw new Error("genericError");
  return "scrub run " + client + (clients.get(client)[2] ? "" : " -- ");
}
function guidePath() {
  const client = $("api-client").value;
  if (!clients.has(client)) throw new Error("genericError");
  const lang = document.documentElement.lang === "tr" ? "tr" : "en";
  const selection = (clients.get(client)[2] ? "client=" : "provider=") + client;
  return "/scrub/guides/redact-ai-api-requests.html?lang=" + lang + "&" + selection;
}
function renderClient() {
  const id = $("api-client").value;
  const [key, route, program] = clients.get(id);
  $("api-requirements").textContent = t(program ? "apiTextClient" : "apiRun", "\u2066" + key + "\u2069", program);
  $("run-command").textContent = clientCommand();
  $("api-route").textContent = route;
  const guide = $("api-guide");
  // Only the loopback preview has a same-origin guide. The native URL allowlist is unchanged.
  if (guide.tagName === "A") {
    guide.setAttribute("href", guidePath());
    guide.textContent = t("apiGuide");
  } else {
    guide.textContent = t("apiCopyGuide");
    guide.title = "https://www.onurkat.com" + guidePath();
  }
  $("copy-run").textContent = t(program ? "apiCopy" : "apiPrefix");
  $("copy-doctor").textContent = t("apiCopy");
  $("api-status").textContent = "";
}
on("api-client", "change", renderClient);
if ($("api-guide").tagName === "BUTTON") {
  on("api-guide", "click", async () => {
    const path = guidePath();
    await invoke("write_clipboard", { text: "https://www.onurkat.com" + path });
    if ($("api").hidden || path !== guidePath()) return;
    renderClient();
    $("api-guide").textContent = t("apiCopied");
    $("api-status").textContent = t("apiCopied") + " · onurkat.com";
  });
}
for (const id of ["api-settings", "api-intro"]) {
  on(id, "click", () => {
    tab("api");
    $("tab-api").focus();
  });
}
on("language-link", "click", () => {
  tab("settings");
  $("language").focus();
});
for (const id of ["copy-run", "copy-doctor"]) {
  on(id, "click", async () => {
    const text = id === "copy-doctor" ? "scrub doctor" : clientCommand();
    $("api-status").textContent = "";
    await invoke("write_clipboard", { text });
    if ($("api").hidden || (id === "copy-run" && text !== clientCommand())) return;
    renderClient();
    $(id).textContent = t("apiCopied");
    $("api-status").textContent = t("apiCopied") + " · " + text;
  });
}
for (const button of document.querySelectorAll("[role=tab]")) {
  button.addEventListener("click", () => {
    tab(button.id.slice(4));

  });
  button.addEventListener("keydown", (e) => {
    const buttons = [...document.querySelectorAll("[role=tab]")];
    let index = buttons.indexOf(button);
    const direction = document.documentElement.dir === "rtl" ? -1 : 1;
    if (e.key === "ArrowRight") index += direction;
    else if (e.key === "ArrowLeft") index -= direction;
    else if (e.key === "Home") index = 0;
    else if (e.key === "End") index = buttons.length - 1;
    else return;
    e.preventDefault();
    const next = buttons[(index + buttons.length) % buttons.length];
    tab(next.id.slice(4));
    next.focus();
  });
}
on("input", "input", () => {
  if (!review?.file) clearReview();
  else syncComposer();
});
on("answer", "input", () => {
  clearRestore();
  $("status").textContent = "";
});
on("run", "click", () => {
  leaveCompact();
  runText($("input").value);
});
on("copy", "click", copyReview);
on("open-full", "click", () => action("open"));
on("from-clipboard", "click", () => clipboardScrub());
on("cancel", "click", async () => {
  clearReview(clipboardMode);
  if (clipboardMode) {
    leaveCompact();
    await invoke("hide_window");
  }
});
on("new-conversation", "click", async () => {
  const previous = review;
  clearReview();
  await persist({ ...store, current: null });
  $("answer").value = "";
  if (previous?.file) await runDocument();
  else if (previous && previous.original === $("input").value) runText(previous.original);
});
on("restore-run", "click", () => restoreText($("answer").value));
on("restore-clipboard", "click", () => action("restore"));
on("verify-reply", "change", () => {
  $("copy-restored").disabled = !restored || !$("verify-reply").checked;
});
on("copy-restored", "click", async () => {
  const result = restored;
  if (!result || result.unknown.length || !$("verify-reply").checked ||
      result.id !== store.current || result.source !== $("answer").value) return;
  await invoke("write_clipboard", { text: result.output });
  if (restored !== result) return;
  if (result.clipboard) {
    $("answer").value = "";
    clearRestore();
    await invoke("hide_window");
  }
  status("copiedRestored");
});
on("recent", "change", async () => {
  clearReview();
  clearRestore();
  try {
    await persist({ ...store, current: $("recent").value || null });
  } catch (error) {
    $("recent").value = store.current || "";
    throw error;
  }
  status("mappingSelected");
});
on("mapping-details", "toggle", () => {
  const current = currentMapping(store);
  $("mapping-preview").textContent = $("mapping-details").open && current
    ? Object.entries(current.placeholders).map(([key, entry]) => key + " → " + entry.value).join("\n")
    : "";
});
on("name-save", "click", async () => {
  if (!store.current) return;
  const name = $("conversation-name").value.trim();
  await persist({
    ...store,
    recent: store.recent.map(row => row.id === store.current ? { ...row, name } : row),
  });
  $("recent").focus();
  status("settingsSaved");
});
on("dictionary-search", "input", renderDictionary);
on("aliases", "keydown", (e) => {
  if (e.key === "Enter" || e.key === ",") {
    e.preventDefault();
    addAlias();
  }
});
on("edit-cancel", "click", resetForm);
on("dictionary-form", "submit", async (e) => {
  e.preventDefault();
  addAlias();
  const entry = normalizeDictionary([
    { term: $("term").value, category: $("category").value, aliases },
  ])[0];
  const next = [...settings.dictionary];
  const duplicate = next.find((item, index) => index !== editIndex && fold(item.term) === fold(entry.term));
  if (duplicate) {
    status("duplicateTerm", duplicate.term);
    $("term").focus();
    return;
  }
  if (editIndex < 0) next.push(entry);
  else next[editIndex] = entry;
  await save({ dictionary: next });
  resetForm();
  renderDictionary();
});
on("import-csv", "click", async () => {
  const file = await invoke("choose_file", { kind: "dictionary" });
  if (!file) return;
  $("status").textContent = "";
  if (file.bytes.length > 5 * 1024 * 1024) {
    status("errCsvSize");
    return;
  }
  try {
    incoming = importDictionary(new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(file.bytes)));
    $("import-dialog").querySelector('[value="merge"]').checked = true;
    previewImport();
    $("import-dialog").showModal();
    $("import-no").focus();
  } catch (error) {
    incoming = null;
    if (error.duplicateRows) {
      $("status").textContent = "CSV · term · #" + error.duplicateRows.join(" = #");
      return;
    }
    const row = /^Row (\d+):/.exec(error.message)?.[1];
    const line = row ? " #" + row : "";
    $("status").textContent = "CSV" + line + " · term,category,aliases · " + categories.join(", ");
  }
});
function previewImport() {
  const mode = $("import-dialog").querySelector("input:checked").value;
  const plan = planDictionary(settings.dictionary, incoming, mode);
  $("import-counts").textContent = t("importCounts", plan.added, plan.changed, plan.removed);
  $("import-yes").disabled = !plan.added && !plan.changed && !plan.removed;
  $("import-preview").textContent = incoming.map(
    (e) => [e.term, e.category, ...e.aliases].join(" · "),
  ).join("\n");
  return plan;
}
on("import-dialog", "change", previewImport);
on("import-dialog", "close", () => {
  incoming = null;
  $("import-preview").textContent = "";
});
on("import-no", "click", () => $("import-dialog").close());
on("import-yes", "click", async () => {
  const plan = previewImport();
  await save({ dictionary: plan.entries });
  $("import-dialog").close();
  resetForm();
  renderDictionary();
});
on("export-csv", "click", () =>
  fileSave("dictionary.csv", exportDictionary(settings.dictionary)),
);
on("choose-document", "click", async () => {
  const file = await invoke("choose_file", { kind: "document" }).catch((error) => {
    clearFile();
    throw error;
  });
  if (!file) return;
  clearFile();
  selectFile(file);
});
on("drop-zone", "dragover", (e) => e.preventDefault());
on("drop-zone", "drop", async (e) => {
  e.preventDefault();
  const file = e.dataTransfer.files[0];
  clearFile();
  if (!file || e.dataTransfer.files.length !== 1 || file.size > 100 * 1024 * 1024)
    throw new Error("fileError");
  const revision = documentRevision;
  const bytes = await file.arrayBuffer().catch(() => null);
  if (revision !== documentRevision) return;
  if (!bytes) throw new Error("fileError");
  selectFile({ name: file.name, bytes });
});
on("choose-mapping", "click", async () => {
  const file = await invoke("choose_file", { kind: "mapping" }).catch((error) => {
    clearDocumentMapping();
    throw error;
  });
  if (!file) return;
  clearDocumentMapping();
  try {
    documentMapping = validateMapping(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(file.bytes))),
    );
  } catch {
    throw new Error("fileError");
  }
  $("document-restore").disabled = !documentFile;
  $("mapping-name").textContent = file.name + " · " + Object.keys(documentMapping.placeholders).length;
  $("mapping-name").hidden = false;
  $("status").textContent = "";
});
on("document-scrub", "click", () => runDocument());
on("document-restore", "click", () => runDocument(true));
on("document-save", "click", async () => {
  const snapshot = documentResult;
  if (!snapshot || snapshot.unknown?.length || $("document-save").hidden) return;
  if (await fileSave(documentFile.name.replace(/(\.[^.]+)$/, "-processed$1"), snapshot.output)
      && snapshot === documentResult) status("documentSaved");
});
on("mapping-save", "click", () => {
  if (documentResult?.mapping && !$("mapping-save").hidden)
    return fileSave("mapping.json", JSON.stringify(documentResult.mapping, null, 2));
});
for (const [id, key] of [
  ["skip-review", "skipReview"],
  ["keep-mappings", "keepMappings"],
  ["autostart", "autostart"],
])
  on(id, "change", async () => {
    try {
      await save({ [key]: $(id).checked });
    } catch (error) {
      $(id).checked = settings[key];
      throw error;
    }
  });
for (const id of ["scrub-shortcut", "restore-shortcut"])
  on(id, "keydown", (e) => {
    if (e.key === "Tab") return;
    e.preventDefault();
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
    if (!(e.ctrlKey || e.altKey || e.metaKey)) return;
    const accelerator = [
      e.ctrlKey ? "Ctrl" : null,
      e.altKey ? "Alt" : null,
      e.shiftKey ? "Shift" : null,
      e.metaKey ? "Super" : null,
      e.code.replace(/^Key|^Digit/, ""),
    ]
      .filter(Boolean)
      .join("+");
    $(id).dataset.accelerator = accelerator;
    $(id).value = formatShortcut(accelerator);
  });
on("save-shortcuts", "click", async () => {
  try {
    await save({
      scrubShortcut: $("scrub-shortcut").dataset.accelerator,
      restoreShortcut: $("restore-shortcut").dataset.accelerator,
    });
  } catch (error) {
    renderShortcuts();
    throw error;
  }
});
on("name-exceptions", "change", async () => {
  const field = $("name-exceptions");
  const nameExceptions = field.value.split("\n").map(s => s.trim()).filter(Boolean);
  try {
    await save({ detectors: { ...settings.detectors, nameExceptions } });
  } catch (error) {
    field.value = (settings.detectors.nameExceptions || []).join("\n");
    throw error;
  }
});
on("language", "change", async () => {
  try {
    await save({ language: $("language").value });
  } catch (error) {
    $("language").value = settings.language;
    throw error;
  }
  setLanguage(settings.language);
  translate();
  renderSettings();
  renderDictionary();
  await renderRecent();
  if (review) renderReview();
  if (documentResult) showDocumentWarnings(documentResult);
  clearRestore();
  status("settingsSaved");
});
on("clear-mappings", "click", () => {
  $("confirmation-text").textContent = t("confirmClear");
  $("confirmation").showModal();
  $("confirm-no").focus();
});
on("confirm-no", "click", () => $("confirmation").close());
on("confirm-yes", "click", async () => {
  await invoke("clear_mappings");
  store = emptyStore();
  clearReview(true);
  clearDocumentMapping();
  clearRestore();
  $("answer").value = "";
  $("restored").textContent = "";
  $("confirmation").close();
  await renderRecent();
  status("allDeleted");
});
on("dismiss-welcome", "click", async () => {
  await save({ welcomed: true });
  $("welcome").hidden = true;
  $("status").textContent = "";
});
on("sample", "click", async () => {
  if ($("input").value) return;
  if (!settings.welcomed) await save({ welcomed: true });
  if ($("input").value) return;
  $("welcome").hidden = true;
  tab("scrub");
  $("input").value = t("sampleText");
  clipboardMode = false;
  document.body.classList.remove("clipboard-review");
  runText($("input").value);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("restore").hidden && restored && !document.querySelector("dialog[open]")) {
    e.preventDefault();
    const { clipboard } = restored;
    clearRestore();
    if (clipboard) {
      $("answer").value = "";
      invoke("hide_window").catch(failure);
    } else $("answer").focus();
    return;
  }
  if (
    e.key === "Escape" &&
    !document.querySelector("dialog[open]") &&
    review && $("review").getClientRects().length
  ) {
    e.preventDefault();
    $("cancel").click();
  }
  if (
    e.key === "Enter" &&
    review &&
    !$("scrub").hidden && !review.file &&
    !document.querySelector("dialog[open]") &&
    ["BODY", "PRE"].includes(e.target.tagName)
  ) {
    e.preventDefault();
    $("copy").click();
  }
});
for (const link of document.querySelectorAll("a[href]"))
  link.addEventListener("click", (event) => {
    event.preventDefault();
    invoke("open_link", { url: link.href }).catch(failure);
  });
try {
  const boot = await invoke("bootstrap");
  settings = boot.settings;
  store = validateStore(boot.mappings);
  setLanguage(settings.language);
  translate();
  renderSettings();
  renderDictionary();
  await renderRecent();
  $("version").textContent = boot.version;
  $("wayland").hidden = !boot.wayland;
  $("welcome").hidden = settings.welcomed;
  if (boot.shortcutError) status("shortcutConflict");
  await window.__TAURI__.event.listen("action", (event) =>
    action(event.payload).catch(failure),
  );
  for (const pending of await invoke("frontend_ready")) await action(pending);
} catch (error) {
  failure(error);
}
