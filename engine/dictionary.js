import { categories, detect } from "./detect.js";
export const fold = (s) =>
  s.normalize("NFC").replace(/[İı]/g, "i").toLowerCase();
const word = (c) => !!c && /[\p{L}\p{N}_\p{M}]/u.test(c);
export function normalizeDictionary(entries = []) {
  if (!Array.isArray(entries) || entries.length > 10000)
    throw new Error("Dictionary must contain at most 10,000 entries.");
  return entries.map((e) => {
    if (!e || typeof e.term !== "string" || !e.term.trim())
      throw new Error("Every dictionary term must be nonempty text.");
    const term = e.term.trim().normalize("NFC");
    if (term.length > 500)
      throw new Error("Dictionary terms must be 500 characters or fewer.");
    if (e.aliases && !Array.isArray(e.aliases))
      throw new Error("Aliases must be an array.");
    return {
      term,
      category: categories.includes(e.category) ? e.category : "TERM",
      aliases: (e.aliases || [])
        .map((a) => {
          if (typeof a !== "string" || a.length > 500)
            throw new Error("Invalid alias.");
          return a.trim().normalize("NFC");
        })
        .filter(Boolean),
    };
  });
}
function dictionaryIndex(entries) {
  const dict = normalizeDictionary(entries),
    root = { next: new Map(), out: [] };
  // A trie scans up to the longest (bounded) dictionary term at each character, without regex interpolation.
  for (const e of dict)
    for (const term of [e.term, ...e.aliases]) {
      let n = root;
      for (const c of fold(term).replace(/\s+/g, " ")) {
        if (!n.next.has(c)) n.next.set(c, { next: new Map(), out: [] });
        n = n.next.get(c);
      }
      n.out.push({
        e,
        term,
        // Mixed case inside a word (iPhone, McDonald) is significant; Title Case across words is not.
        sensitive: term.split(/\s+/).some((w) => /\p{Ll}\p{Lu}/u.test(w)),
      });
    }
  return { dict, root };
}
export function dictionaryMatches(text, entries = []) {
  return scanDictionary(text, dictionaryIndex(entries));
}
function scanDictionary(text, { dict, root }) {
  if (!dict.length) return [];
  const matches = [],
    chars = [...text],
    offsets = [];
  let offset = 0;
  for (const c of chars) {
    offsets.push(offset);
    offset += c.length;
  }
  offsets.push(offset);
  for (let i = 0; i < chars.length; i++) {
    if (word(chars[i - 1])) continue;
    let n = root;
    for (let j = i; j < chars.length && j < i + 600; j++) {
      const fc = fold(chars[j]);
      if (/\s/.test(fc)) {
        // Any whitespace run (double space, line break in justified DOCX text) matches one dictionary space.
        if (j > i && /\s/.test(fold(chars[j - 1]))) continue;
        n = n.next.get(" ");
      } else n = n.next.get(fc);
      if (!n) break;
      if (!n.out.length) continue;
      const end = offsets[j + 1];
      let boundary = !word(chars[j + 1]);
      if (!boundary) {
        const suffix = text.slice(end, end + 3);
        boundary = /^(?:s|es)(?![\p{L}\p{N}_])/u.test(suffix);
      }
      if (!boundary) continue;
      const value = text.slice(offsets[i], end);
      for (const x of n.out)
        if (!x.sensitive || value.replace(/\s+/g, " ") === x.term.replace(/\s+/g, " "))
          matches.push({
            start: offsets[i],
            end,
            value,
            category: x.e.category,
            rank: 20,
            key: x.e.term,
          });
    }
  }
  // A host dictionary entry anonymizes the complete URL, not only its host.
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    try {
      const host = new URL(m[0]).hostname;
      const e = dict.find((e) =>
        [e.term, ...e.aliases].some((t) => fold(t) === fold(host)),
      );
      if (e)
        matches.push({
          start: m.index,
          end: m.index + m[0].length,
          value: m[0],
          category: "URL",
          rank: 6,
        });
    } catch {
      /* Malformed URLs are not interpreted as hosts. */
    }
  }
  return matches;
}
// A single replacement can span adjacent runs, but cannot remove a structural
// tab or paragraph break. Give the parts independent, reversible labels.
export function splitDocxMatches(text, candidates) {
  return candidates.flatMap(m => {
    const raw = text.slice(m.start, m.end);
    if (!/[\t\r\n]/.test(raw)) return [m];
    const parts = [];
    for (const piece of raw.matchAll(/[^\t\r\n]+/g)) {
      if (!piece[0].trim()) continue;
      const start = m.start + piece.index;
      parts.push({...m, key: undefined, start, end:start + piece[0].length, value:piece[0]});
    }
    return parts;
  });
}
export function parseCSV(text, onCell) {
  const rows = [],
    row = [];
  let value = "",
    quoted = false, closed = false, from = 0;
  function cell(to) {
    if (onCell) onCell(value, from + Number(closed), to - Number(closed), rows.length, row.length);
    row.push(value);
    closed = false;
    value = "";
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (c === '"') { quoted = false; closed = true; }
      else value += c;
    } else if (closed && !/[,\r\n]/.test(c)) {
      throw new Error("Row " + (rows.length + 1) + ": unexpected text after quote.");
    } else if (c === '"') {
      if (value) throw new Error("Row " + (rows.length + 1) + ": unexpected quote in CSV.");
      quoted = true;
    } else if (c === ",") {
      cell(i);
      from = i + 1;
    } else if (c === "\r" || c === "\n") {
      cell(i);
      if (c === "\r" && text[i + 1] === "\n") i++;
      from = i + 1;
      rows.push([...row]);
      row.length = 0;
    } else value += c;
  }
  if (quoted) throw new Error("Row " + (rows.length + 1) + ": unclosed CSV quote.");
  if (value || row.length || closed) {
    cell(text.length);
    rows.push(row);
  }
  return rows;
}

export function credentialField(name) {
  return /(?:^|[_. -])(?:pass(?:word|phrase|wd)|pwd|parola|[şs]ifre|client_secret|api_key|access_token|refresh_token)$/.test(fold(name.trim()));
}

// Scan decoded cells, then project their spans onto the original CSV. Keeping
// the encoded offsets preserves quotes, delimiters and line endings on export.
export function csvMatches(text, policy = {}) {
  const matches = [], review = [], dictionary = [], csvFormulas = [];
  const index = dictionaryIndex(policy.dictionary || []);
  const bom = Number(text.startsWith("\uFEFF"));
  const manual = new Set(policy.manual || []);
  const credentialColumns = new Set();
  parseCSV(text.slice(bom), (value, from, to, row, column) => {
    const base = bom + from;
    const positions = [];
    if (value.length !== to - from) {
      let offset = base;
      for (let i = 0; i < value.length; i++) {
        positions.push(offset);
        offset += value[i] === '"' ? 2 : 1;
      }
      positions.push(offset);
    }
    const raw = i => positions[i] ?? base + i;
    for (const m of manual) {
      if (m.start >= base && m.end <= bom + to &&
          (!positions.length || (positions.includes(m.start) && positions.includes(m.end))))
        manual.delete(m);
    }
    if (!value) return;
    if (!row && policy.detectors?.secret !== false &&
        credentialField(value))
      credentialColumns.add(column);
    if (row && credentialColumns.has(column)) {
      // The entire decoded cell belongs to this field, including whitespace.
      matches.push({start:base, end:bom + to, category:"SECRET", rank:0, value});
    }
    const found = detect(value, policy.detectors);
    const project = m => ({...m, start:raw(m.start), end:raw(m.end)});
    for (const match of found.matches) matches.push(project(match));
    for (const match of scanDictionary(value, index)) dictionary.push(project(match));
    for (const flag of found.review) {
      const offset = raw(flag.offset);
      review.push({...flag, offset, text:text.slice(offset, raw(flag.offset + flag.text.length))});
    }
    const trimmed = value.trimStart();
    if (/^[=+@-]/.test(trimmed) && !/^[+-]\d+(?:[.,]\d+)?$/.test(trimmed) &&
        !/^\+[\d ()]+$/.test(trimmed))
      csvFormulas.push({offset:base, text:text.slice(base, bom + to), reason:"Check this spreadsheet formula."});
  });
  if (manual.size) throw new Error("Select text inside a single CSV cell, without the enclosing quotes.");
  return { matches, review, dictionary, csvFormulas, csvFormulaCount: csvFormulas.length };
}

// Double a real leading apostrophe when it could be mistaken for a formula guard.
const protect = s => /^'*[=+\-@\t\r]/.test(s) ? "'" + s : s;
const unprotect = s => s.replace(/^'(?='*[=+\-@\t\r])/, "");

export function importDictionary(text) {
  const rows = parseCSV(text.replace(/^\uFEFF/, ""));
  if (rows[0]?.length !== 3 || rows.shift().join(",").toLowerCase() !== "term,category,aliases")
    throw new Error("CSV header must be term,category,aliases.");
  const incoming = [], seen = new Map();
  rows.forEach((r, i) => {
    if (!r.some(Boolean)) return;
    const error = message => new Error("Row " + (i + 2) + ": " + message);
    if (r.length !== 3) throw error("Dictionary CSV needs three columns.");
    const term = unprotect(r[0]).trim();
    const category = r[1].trim();
    if (!categories.includes(category)) throw error("Use an uppercase category from " + categories.join(", ") + ".");
    if (!term || term.length > 500) throw error("Enter a term with 1 to 500 characters.");
    const key = fold(term);
    if (seen.has(key)) {
      const duplicate = error("Duplicate term. First seen in row " + seen.get(key) + ".");
      duplicate.duplicateRows = [seen.get(key), i + 2];
      throw duplicate;
    }
    seen.set(key, i + 2);
    const aliases = r[2].split("|").map(unprotect);
    if (aliases.some(a => a.length > 500)) throw error("Alias exceeds 500 characters.");
    incoming.push({ term, category, aliases });
  });
  if (!incoming.length) throw new Error("No dictionary terms found.");
  return normalizeDictionary(incoming);
}
export function planDictionary(current, incoming, mode = "merge") {
  if (!["merge","replace"].includes(mode)) throw new Error("Choose merge or replace.");
  const before = new Map(normalizeDictionary(current).map(e => [fold(e.term), e]));
  const after = mode === "merge" ? new Map(before) : new Map();
  let added = 0, changed = 0, removed = 0;
  for (const entry of normalizeDictionary(incoming)) {
    const key = fold(entry.term);
    if (!before.has(key)) added++;
    else if (JSON.stringify(before.get(key)) !== JSON.stringify(entry)) changed++;
    after.set(key, entry);
  }
  for (const key of before.keys()) if (!after.has(key)) removed++;
  return {entries: normalizeDictionary([...after.values()]), added, changed, removed};
}
export function exportDictionary(entries) {
  // Cells that start like a spreadsheet formula get a leading apostrophe (CSV injection guard).
  const esc = s => '"' + s.replace(/"/g, '""') + '"';
  return (
    "term,category,aliases\r\n" +
    normalizeDictionary(entries)
      .map((e) => [protect(e.term), e.category, e.aliases.map(protect).join("|")].map(esc).join(","))
      .join("\r\n")
  );
}
