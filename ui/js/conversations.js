import {
  placeholderPattern,
  restoreDetailed,
  validateMapping,
} from "../engine/restore.js";

export const emptyStore = () => ({ version: 1, current: null, recent: [] });
export function validateStore(store) {
  if (
    store?.version !== 1 ||
    !Array.isArray(store.recent) ||
    store.recent.length > 10
  )
    throw new Error("mappingError");
  const ids = new Set();
  for (const row of store.recent) {
    if (
      typeof row.id !== "string" ||
      (row.name !== undefined && (typeof row.name !== "string" || row.name.length > 48)) ||
      ids.has(row.id) ||
      !Number.isFinite(Date.parse(row.time))
    )
      throw new Error("mappingError");
    ids.add(row.id);
    validateMapping(row.mapping);
  }
  if (store.current !== null && !ids.has(store.current))
    throw new Error("mappingError");
  return store;
}
export function currentMapping(store) {
  return store.recent.find((row) => row.id === store.current)?.mapping;
}
export function commitMapping(store, mapping, id, time) {
  validateMapping(mapping);
  const nextId = store.current || id;
  const previous = store.recent.find((row) => row.id === nextId);
  const name = previous?.name;
  for (const [token, entry] of Object.entries(previous?.mapping.placeholders ?? {})) {
    const next = mapping.placeholders[token];
    if (!next || next.value !== entry.value || next.category !== entry.category)
      throw new Error("mappingConflict");
  }
  return validateStore({
    version: 1,
    current: nextId,
    recent: [
      { id: nextId, time, mapping, ...(name ? { name } : {}) },
      ...store.recent.filter((row) => row.id !== nextId),
    ].slice(0, 10),
  });
}
export function bestRestore(text, store) {
  const tokens = [...text.matchAll(placeholderPattern)].map(
    (match) => match[0],
  );
  // Matching labels across clients are ambiguous. Never switch conversations silently.
  const mapping = currentMapping(store) || { version: 1, placeholders: {} };
  const result = restoreDetailed(text, mapping);
  if (mapping.scope) {
    const conflicts = new Set(result.unknown);
    for (const row of store.recent) {
      if (row.id === store.current || row.mapping.scope !== mapping.scope) continue;
      for (const token of tokens) {
        const other = row.mapping.placeholders[token];
        if (other && other.value !== mapping.placeholders[token]?.value)
          conflicts.add(token);
      }
    }
    result.unknown = [...conflicts];
  }
  // A partial substitution can expose someone else's details. Keep the input
  // intact until the selected conversation accounts for every label.
  const complete = result.unknown.length === 0;
  return {
    ...result,
    output: complete ? result.output : text,
    count: complete ? tokens.length : 0,
    id: store.current,
    hasTokens: !!(tokens.length || result.unknown.length),
  };
}
