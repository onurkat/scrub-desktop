import { detect, categories } from "./detect.js";
import { dictionaryMatches, fold, csvMatches, splitDocxMatches } from "./dictionary.js";
import { makeReport } from "./report.js";
import { placeholderPattern, textHash, validateMapping, validateScope } from "./restore.js";
export { restore } from "./restore.js";
// A short visible conversation identifier, never a credential.
function conversationScope() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(6)), n => alphabet[n & 31]).join("");
}
function normalizedView(raw) {
  if (raw.normalize("NFC") === raw) return { text: raw, toRaw: null };
  let text = "",
    toRaw = [];
  for (const m of raw.matchAll(/[^\p{M}]\p{M}*|\p{M}+/gu)) {
    const n = m[0].normalize("NFC");
    for (let i = 0; i < n.length; i++) toRaw.push(m.index);
    text += n;
    toRaw.push(m.index + m[0].length);
    toRaw.pop();
  }
  toRaw.push(raw.length);
  return { text, toRaw };
}
export function scrubText(raw, policy = {}) {
  if (typeof raw !== "string") throw new Error("Input text must be a string.");
  const { text, toRaw } = normalizedView(raw);
  // Existing [CATEGORY_n] tokens (an AI answer being re-scrubbed) are kept as-is and never re-detected.
  const existing = [...text.matchAll(placeholderPattern)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    category: m[0].slice(1, m[0].indexOf("_")),
    n: Number(m[0].slice(1, -1).split("_")[1]),
  }));
  const rawIndex = (i) => (toRaw ? toRaw[i] : i);
  const normalizedIndex = (i) => {
    if (!toRaw) return i;
    let lo = 0,
      hi = toRaw.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (toRaw[mid] < i) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const manual = (policy.manual || []).map((m) => {
    if (
      !Number.isInteger(m.start) ||
      !Number.isInteger(m.end) ||
      m.start < 0 ||
      m.end > raw.length ||
      m.start >= m.end ||
      !categories.includes(m.category)
    )
      throw new Error("Invalid manual replacement range/category.");
    const start = normalizedIndex(m.start),
      end = normalizedIndex(m.end);
    return { ...m, start, end, rank: -1, value: text.slice(start, end) };
  });
  const d = policy.csv ? csvMatches(text, { ...policy, manual }) : detect(text, policy.detectors);
  // A label already present in a sensitive field must not hide an adjacent value
  // from the overlap check. Preserve that label and mask the remaining fragments.
  if (existing.length) d.matches = d.matches.flatMap(m => {
    if (!["ADDRESS", "SECRET"].includes(m.category) || !m.value.includes("[")) return [m];
    if (policy.csv && text.slice(m.start, m.end) !== m.value)
      throw new Error("Review the CSV field containing an existing label.");
    const fragments = [];
    let from = 0;
    function part(to) {
      const raw = m.value.slice(from, to);
      const value = raw.trim();
      if (!value) return;
      const start = m.start + from + raw.indexOf(value);
      fragments.push({ ...m, start, end: start + value.length, value });
    }
    for (const token of m.value.matchAll(placeholderPattern)) {
      part(token.index);
      from = token.index + token[0].length;
    }
    if (!from) return [m];
    part(m.value.length);
    return fragments;
  });
  const detectorSpans = d.matches.filter(m => m.category !== "PERSON").sort((a, b) => a.start - b.start);
  let furthest = 0;
  const ends = detectorSpans.map((m) => (furthest = Math.max(furthest, m.end)));
  const dict = (d.dictionary || dictionaryMatches(text, policy.dictionary || [])).filter((m) => {
    let lo = 0,
      hi = detectorSpans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (detectorSpans[mid].start <= m.start) lo = mid + 1;
      else hi = mid;
    }
    return !lo || ends[lo - 1] < m.end;
  });
  // User-defined categories override inferred names, including shorter dictionary terms.
  const dictionaryOccupied = new Uint8Array(text.length);
  for (const entry of dict) dictionaryOccupied.fill(1, entry.start, entry.end);
  d.matches = d.matches.filter(m => { if(m.category !== "PERSON") return true; for(let i=m.start;i<m.end;i++) if(dictionaryOccupied[i]) return false; return true; });
  const kept = new Set((policy.keep || []).map((m) => m.start + ":" + m.end));
  const candidates = [...d.matches, ...dict, ...manual];
  const all = (policy.docx ? splitDocxMatches(text, candidates) : candidates).filter(
    (m) => !kept.has(rawIndex(m.start) + ":" + rawIndex(m.end)),
  );
  // Longest first, then detector order; occupancy avoids quadratic interval insertion.
  const sorted = all.sort(
      (a, b) =>
        b.end - b.start - (a.end - a.start) ||
        a.rank - b.rank ||
        a.start - b.start,
    ),
    accepted = [];
  const occupied = new Uint8Array(text.length);
  for (const e of existing) occupied.fill(1, e.start, e.end);
  for (const m of sorted) {
    let conflict = false;
    for (let i = m.start; i < m.end; i++)
      if (occupied[i]) {
        conflict = true;
        break;
      }
    if (conflict) continue;
    occupied.fill(1, m.start, m.end);
    accepted.push(m);
  }
  accepted.sort((a, b) => a.start - b.start);

  const mapping = { version: 1, placeholders: {} },
    keys = new Map(),
    numbers = {};
  // Continuation copies only canonical entries. Exact-output variants belong to this run,
  // not an earlier paste; never mutate a caller's conversation mapping.
  if (policy.mapping !== undefined) {
    validateMapping(policy.mapping);
    const dictionaryTerms = new Set((policy.dictionary || []).map((e) => e.category + ":" + fold(e.term.trim())));
    for (const [p, entry] of Object.entries(policy.mapping.placeholders)) {
      const n = Number(p.slice(1, -1).split("_")[1]);
      if (!Number.isSafeInteger(n) || n >= Number.MAX_SAFE_INTEGER)
        throw new Error("Mapping placeholder number is out of range.");
      mapping.placeholders[p] = { value: entry.value, category: entry.category };
      numbers[entry.category] = Math.max(numbers[entry.category] || 0, n);
      let normalized = entry.value.normalize("NFC");
      if (entry.category === "EMAIL") normalized = normalized.toLowerCase();
      if (entry.category === "PHONE") normalized = normalized.replace(/\D/g, "");
      if (entry.category === "IBAN") normalized = normalized.replace(/\s/g, "").toUpperCase();
      if (entry.category === "CARD") normalized = normalized.replace(/[ -]/g, "");
      const key = entry.category + ":" + normalized;
      if (!keys.has(key)) keys.set(key, p);
      const dictionaryKey = entry.category + ":" + fold(entry.value);
      if (dictionaryTerms.has(dictionaryKey) && !keys.has(dictionaryKey)) keys.set(dictionaryKey, p);
    }
  }
  // Never change an existing mapping's label format during a conversation.
  if (policy.mapping?.scope) mapping.scope = policy.mapping.scope;
  else if (policy.scoped && !keys.size)
    mapping.scope = policy.scope === undefined ? conversationScope() : validateScope(policy.scope);
  const suffix = mapping.scope ? "_" + mapping.scope : "";
  // A file can be continued independently on multiple devices. Use a fresh
  // number range for new entries on each detached branch, keeping old labels.
  if (policy.detached && policy.mapping) {
    const [hi, lo] = globalThis.crypto.getRandomValues(new Uint32Array(2));
    const first = 100000000000 + (hi % 200) * 4294967296 + lo;
    for (const category of categories) numbers[category] = first;
  }
  const personKeys = new Map(Object.entries(mapping.placeholders).filter(([,e])=>e.category === "PERSON").map(([p,e])=>[fold(e.value),p]));
  // New placeholders never collide with ones already present in the input.
  const reserved = new Set();
  for (const e of existing) {
    if (policy.detached && policy.mapping) reserved.add(text.slice(e.start, e.end));
    else numbers[e.category] = Math.max(numbers[e.category] || 0, e.n);
  }
  const
    ord = {},
    variants = [],
    parts = [];
  let last = 0;
  for (const m of accepted) {
    const start = toRaw ? toRaw[m.start] : m.start,
      end = toRaw ? toRaw[m.end] : m.end;
    const value = raw.slice(start, end);
    let normalized = m.key || m.value.normalize("NFC");
    if (m.category === "EMAIL") normalized = normalized.toLowerCase();
    if (m.category === "PHONE") normalized = normalized.replace(/\D/g, "");
    if (m.category === "IBAN")
      normalized = normalized.replace(/\s/g, "").toUpperCase();
    if (m.category === "CARD") normalized = normalized.replace(/[ -]/g, "");
    if (m.key) normalized = fold(m.key);
    const key = m.category + ":" + normalized;
    let p = keys.get(key) || (m.reason && m.category === "PERSON" ? personKeys.get(normalized) : undefined);
    if (!p) {
      do {
        const next = (numbers[m.category] || 0) + 1;
        if (!Number.isSafeInteger(next)) throw new Error("Mapping placeholder number is out of range.");
        numbers[m.category] = next;
        p = "[" + m.category + "_" + next + suffix + "]";
      } while (mapping.placeholders[p] || reserved.has(p));
      keys.set(key, p);
      mapping.placeholders[p] = {
        // Dictionary matches record the canonical term, so an alias or a differently cased mention restores
        // to the dictionary entry; the exact surface form of every occurrence is kept in variants.
        value: (m.key || m.value).normalize("NFC"),
        category: m.category,
      };
    }
    const ordinal = ord[p] || 0;
    ord[p] = ordinal + 1;
    if (value !== mapping.placeholders[p].value)
      variants.push({ placeholder: p, ordinal, value });
    parts.push(raw.slice(last, start), p);
    last = end;
    m.placeholder = p;
    m.rawStart = start;
    m.rawEnd = end;
  }
  parts.push(raw.slice(last));
  const output = parts.join("");
  if (variants.length) {
    mapping.variants = variants;
    mapping.outputHash = textHash(output);
  }
  if (existing.length)
    mapping.keptPlaceholders = existing.length;
  // A warning is resolved only when the whole flagged range is masked.
  function needsReview(r) {
    let lo = 0, hi = accepted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (accepted[mid].start <= r.offset) lo = mid + 1;
      else hi = mid;
    }
    const end = r.text.startsWith("-----BEGIN") ? text.length : r.offset + r.text.length;
    return !lo || accepted[lo - 1].end < end;
  }
  const report = makeReport(
      accepted,
      d.review.filter(needsReview).map((r) => ({
        ...r,
        offset: rawIndex(r.offset),
        text: raw.slice(rawIndex(r.offset), rawIndex(r.offset + r.text.length)),
      })),
      raw.length,
      output.length,
      existing.length ? [existing.length + " existing placeholders kept as-is"] : [],
    );
  if (policy.csv) report.csvFormulaCount = d.csvFormulas.filter(needsReview).length;
  return {
    output, mapping, report,
    matches: accepted.map((m) => ({ ...m, start: m.rawStart, end: m.rawEnd })),
    inputText: raw,
  };
}
export async function scrub(input, policy = {}, env = {}) {
  if (input?.kind === "text") return scrubText(input.text, policy);
  if (input?.kind === "docx") {
    const { scrubDocx } = await import("./docx.js");
    return scrubDocx(input.bytes, policy);
  }
  throw new Error("Supported input kinds are text and docx.");
}
