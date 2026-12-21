export const placeholderPattern =
  /\[(?:PERSON|ORG|EMAIL|PHONE|IBAN|CARD|ID|SECRET|URL|ADDRESS|MONEY|TERM)_\d+(?:_[A-Z0-9]{6})?\]/g;
// Warn on edited labels without guessing the intended identity.
export const possibleLabel = /\[(?:PERSON|ORG|EMAIL|PHONE|IBAN|CARD|ID|SECRET|URL|ADDRESS|MONEY|TERM)[_-][a-z0-9_-]*\]|\[(?!(?:page|figure|fig|table|section)[_ -]\d+\])[a-z]{2,32}[_ -]\d+(?:[_ -][a-z0-9]{1,32})?\]|(?<![a-z0-9_])\[?(?:PERSON|ORG|EMAIL|PHONE|IBAN|CARD|ID|SECRET|URL|ADDRESS|MONEY|TERM)_\d+(?:_[a-z0-9]{1,32})?(?![a-z0-9_])\]?/gi;

export function validateScope(scope) {
  if (typeof scope !== "string" || !/^[A-Z0-9]{6}$/.test(scope))
    throw new Error("Invalid conversation code.");
  return scope;
}
// 64-bit FNV-1a over UTF-16 code units, hex; identifies the exact scrubbed text without storing it.
export function textHash(text) {
  let h1 = 0x811c9dc5,
    h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
  }
  return text.length.toString(16) + "-" + h1.toString(16) + h2.toString(16);
}
export function isExactOutput(mapping, text) {
  if (mapping.outputHash) return mapping.outputHash === textHash(text);
  return mapping.exactOutput !== undefined && mapping.exactOutput === text;
}
export function validateMapping(mapping) {
  if (
    !mapping ||
    mapping.version !== 1 ||
    !mapping.placeholders ||
    typeof mapping.placeholders !== "object" ||
    Array.isArray(mapping.placeholders)
  )
    throw new Error("Mapping must have version 1 and a placeholders object.");
  if (mapping.scope !== undefined) validateScope(mapping.scope);
  for (const [k, v] of Object.entries(mapping.placeholders)) {
    const token = /^\[(PERSON|ORG|EMAIL|PHONE|IBAN|CARD|ID|SECRET|URL|ADDRESS|MONEY|TERM)_([1-9]\d*)(?:_([A-Z0-9]{6}))?\]$/.exec(k);
    if (
      !token || token[3] !== mapping.scope ||
      !v ||
      typeof v.value !== "string" ||
      v.category !== token[1]
    )
      throw new Error("Invalid mapping entry: " + k);
  }
  if (mapping.variants !== undefined) {
    if (!Array.isArray(mapping.variants)) throw new Error("Mapping variants must be a list.");
    const seen = new Set();
    for (const v of mapping.variants) {
      if (!v || typeof v.placeholder !== "string" ||
          !Object.hasOwn(mapping.placeholders, v.placeholder) ||
          !Number.isSafeInteger(v.ordinal) || v.ordinal < 0 || typeof v.value !== "string")
        throw new Error("Invalid mapping variant.");
      const key = v.placeholder + ":" + v.ordinal;
      if (seen.has(key)) throw new Error("Duplicate mapping variant.");
      seen.add(key);
    }
  }
  return mapping;
}
export function restoreDetailed(text, mapping) {
  validateMapping(mapping);
  const unknown = new Set(),
    ord = {};
  const exact = isExactOutput(mapping, text);
  const variants = new Map(
    (exact ? mapping.variants || [] : []).map((v) => [
      v.placeholder + ":" + v.ordinal,
      v.value,
    ]),
  );
  const output = text.replace(possibleLabel, (p) => {
    const e = mapping.placeholders[p];
    if (!e) {
      unknown.add(p);
      return p;
    }
    const n = ord[p] || 0;
    ord[p] = n + 1;
    return variants.get(p + ":" + n) ?? e.value;
  });
  return { output, unknown: [...unknown] };
}
export function restore(text, mapping) {
  return restoreDetailed(text, mapping).output;
}
