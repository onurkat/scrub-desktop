import { parseCSV } from "./dictionary.js";
import { textHash, restoreDetailed, isExactOutput, possibleLabel } from "./restore.js";

export function looksLikeCSV(text) {
  return /^\uFEFF?[\w.-]+(?:,[\w.-]+)+\r?\n[^\n]*,/.test(text);
}

export function csvShape(text, required = false) {
  if (!required && !looksLikeCSV(text)) return null;
  const rows = parseCSV(text.replace(/^\uFEFF/, ""));
  const columns = rows[0]?.length;
  if (!columns) throw new Error("CSV is empty.");
  const bad = rows.findIndex((row) => row.length !== columns);
  if (bad >= 0)
    throw new Error(
      "CSV row " +
        (bad + 1) +
        " has " +
        rows[bad].length +
        " columns. Expected " +
        columns +
        ". Check quotes and commas.",
    );
  return { rows: rows.length, columns, header: textHash(JSON.stringify(rows[0])) };
}

export function checkShape(text, expected, checkHeader = true) {
  const actual = csvShape(text, true);
  if (actual.columns !== expected.columns || actual.rows !== expected.rows)
    throw new Error(
      "CSV structure changed. Expected " +
        expected.rows +
        " rows × " +
        expected.columns +
        " columns. Found " +
        actual.rows +
        " × " +
        actual.columns +
        ".",
    );
  if (checkHeader && actual.header !== expected.header)
    throw new Error("CSV header changed. Keep the first row exactly as supplied.");
  return actual;
}

// CSV files can start with data. Lock the first row as shared, even if the
// scan replaced a value there, and verify its original hash on exact restore.
export function finalizeCSV(result) {
  const original = csvShape(result.inputText, true);
  const shape = checkShape(result.output, original, false);
  const firstRowMasked = original.header !== shape.header;
  result.report.csv = { ...shape, firstRowMasked };
  result.mapping.csv = firstRowMasked ? { ...shape, originalHeader: original.header } : shape;
  result.mapping.outputHash = textHash(result.output);
  return result;
}

function quoteCell(value) {
  return /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

export function restoreCSV(text, mapping) {
  const shape = mapping.csv || csvShape(text, true);
  checkShape(text, shape);
  const restored = restoreDetailed(text, mapping);
  if (restored.unknown.length) return { output: text, unknown: restored.unknown };
  const exact = isExactOutput(mapping, text);
  if (!exact) {
    // Restore individual cells so a canonical name containing a comma cannot add a column.
    const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
    const rows = parseCSV(text.slice(bom.length));
    const replace = (token) => mapping.placeholders[token]?.value ?? token;
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    restored.output =
      bom +
      rows
        .map((row) => row.map((cell) => quoteCell(cell.replace(possibleLabel, replace))).join(","))
        .join(newline) +
      (/\n$/.test(text) ? newline : "");
  }
  const expected = shape.originalHeader ? { ...shape, header: shape.originalHeader } : shape;
  checkShape(restored.output, expected, !!mapping.csv && (exact || !shape.originalHeader));
  return restored;
}
