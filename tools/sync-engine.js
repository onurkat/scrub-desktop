import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(process.env.SCRUB_SOURCE || resolve(root, "../scrub"));
const names = ["namelists", "person", "detect", "dictionary", "scrub", "restore", "report", "docx", "csv"];
const files = {};
const modules = await Promise.all(
  names.map(async (name) => {
    const file = name + ".js";
    return [file, await readFile(resolve(source, "src", file))];
  }),
);
const sources = await readFile(resolve(source, "data/names/SOURCES.json"));
const commit = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
await mkdir(resolve(root, "engine"), { recursive: true });
for (const [file, bytes] of modules) {
  await writeFile(resolve(root, "engine", file), bytes);
  files[file] = createHash("sha256").update(bytes).digest("hex");
}
await writeFile(resolve(root, "engine/NAMES-SOURCES.json"), sources);
await writeFile(
  resolve(root, "engine/SOURCE.json"),
  JSON.stringify(
    { repository: "https://github.com/onurkat/scrub", commit, files },
    null,
    2,
  ) + "\n",
);
console.log("Synced engine modules from " + commit);
