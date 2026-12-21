import { homedir } from "node:os";
import { join, dirname } from "node:path";
import {
  mkdir,
  link,
  lstat,
  readFile,
  open,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
export function dataDir() {
  return (
    process.env.SCRUB_DATA_DIR ||
    join(
      process.platform === "win32"
        ? process.env.APPDATA || join(homedir(), "AppData", "Roaming")
        : process.platform === "darwin"
          ? join(homedir(), "Library", "Application Support")
          : process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
      "com.onurkat.scrub-desktop",
    )
  );
}
export async function readUtf8(file) {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file));
}
export async function sharedDictionary() {
  try {
    const settings = JSON.parse(
      await readUtf8(join(dataDir(), "settings.json")),
    );
    if (!settings || typeof settings !== "object" || Array.isArray(settings))
      throw Error("Invalid settings");
    if (
      settings.dictionary !== undefined &&
      !Array.isArray(settings.dictionary)
    )
      throw Error("Invalid dictionary");
    return settings.dictionary ?? [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
export async function atomicPrivate(file, data) {
  await writePrivateFiles([[file, data]]);
}
// Stage every write before replacing any file. Keep previous versions until
// the last rename succeeds, so a failed export cannot discard a working map.
export async function writePrivateFiles(files) {
  const staged = [];
  let complete = false;
  try {
    for (const [file, data] of files) {
      const existing = await lstat(file).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing && !existing.isFile()) throw Error("Expected a regular file");
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = file + "." + randomUUID() + ".tmp";
      const item = { file, temp };
      const handle = await open(temp, "wx", 0o600);
      staged.push(item);
      try {
        await handle.writeFile(data);
        if (process.platform !== "win32") await handle.chmod(0o600);
      } finally {
        await handle.close();
      }
      if (existing && staged.length < files.length) {
        await link(file, temp + ".previous");
        item.previous = temp + ".previous";
      }
    }
    for (const item of staged) {
      await rename(item.temp, item.file);
      item.written = true;
    }
    complete = true;
  } finally {
    for (const item of staged.reverse()) {
      if (!item.written) await rm(item.temp, { force: true });
      if (!complete && item.written) {
        if (item.previous) await rename(item.previous, item.file);
        else await rm(item.file, { force: true });
      } else if (item.previous) await rm(item.previous, { force: true });
    }
  }
}
export async function loadStore() {
  try {
    const s = JSON.parse(
      await readUtf8(join(dataDir(), "mappings.json")),
    );
    if (s.version !== 1 || !Array.isArray(s.recent))
      throw Error("Invalid mapping store");
    return s;
  } catch (e) {
    if (e.code === "ENOENT") return { version: 1, current: null, recent: [] };
    throw Error("Cannot read mapping store");
  }
}
// The desktop can roll back a pending mapping before it releases this lock.
async function withMappingLock(action) {
  const dir = dataDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, "mappings.lock");
  let held = false;
  for (let i = 0; i < 30; i++) {
    try {
      await mkdir(lock);
      held = true;
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  if (!held) throw Error("Mapping store is busy");
  try {
    return await action(await loadStore(), dir);
  } finally {
    await rmdir(lock);
  }
}
export async function lastMapping() {
  return withMappingLock(
    (s) => s.recent.find((r) => r.id === s.current)?.mapping || s.recent[0]?.mapping,
  );
}
export async function saveMapping(mapping, files = []) {
  return withMappingLock(async (s, dir) => {
    const id = randomUUID();
    // Two clients may have continued the same mapping before this lock.
    if (mapping.scope) {
      for (const row of s.recent) {
        if (row.mapping?.scope !== mapping.scope) continue;
        for (const [key, entry] of Object.entries(row.mapping.placeholders)) {
          const next = mapping.placeholders[key];
          if (!next || next.value !== entry.value || next.category !== entry.category)
            throw Error("Conflicting conversation labels");
        }
      }
    }
    s.current = id;
    s.recent = [
      { id, time: new Date().toISOString(), mapping },
      ...s.recent,
    ].slice(0, 10);
    await writePrivateFiles([...files, [join(dir, "mappings.json"), JSON.stringify(s) + "\n"]]);
  });
}
