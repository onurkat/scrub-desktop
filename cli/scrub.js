#!/usr/bin/env node
import { loadLocale } from "./locale.js";
import { hookMain } from "./hooks.js";
import { proxyMain } from "./proxy.js";
import { runMain } from "./run.js";
import { doctorMain } from "./doctor.js";
import { docxWarnings } from "./docx-warnings.js";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { scrub } from "../engine/scrub.js";
import { restoreDetailed, validateMapping } from "../engine/restore.js";
import { finalizeCSV, restoreCSV } from "../engine/csv.js";
import { restoreDocx } from "../engine/docx.js";
import { importDictionary } from "../engine/dictionary.js";
import {
  dataDir,
  lastMapping,
  readUtf8,
  saveMapping,
  sharedDictionary,
  writePrivateFiles,
} from "./store.js";
const usage = `Usage: scrub [FILE|-] [--out FILE] [--dictionary CSV] [--policy JSON]
             [--language CODE] [--save-anyway]
             [--mapping FILE] [--continue FILE] [--keep] [--report] [--json] [--fail-on-detect]
       scrub restore [FILE|-] (--mapping FILE | --last) [--out FILE] [--json]
       scrub doctor
       scrub run openai|anthropic|gemini -- PROGRAM [ARGS...]
       scrub run claude
       scrub run codex [--model MODEL]
       scrub proxy openai|anthropic|gemini [--port 8787]
       scrub hook install|uninstall|check claude-code|gemini [--project|--user]
       scrub hook run claude-code|gemini
Text defaults to stdin/stdout. DOCX requires --out. Mapping storage is opt-in.
Exit codes: 0 success, 1 usage, 2 input/storage error, 3 local review required or detected (--fail-on-detect).
Run preserves a nonzero client status. Otherwise 4 means no completed requests or at least one blocked or failed request.`;
class Failure extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}
async function jsonFile(path, label) {
  try {
    return JSON.parse(await readUtf8(path));
  } catch {
    throw new Failure("Cannot read valid " + label + " JSON.");
  }
}
// Resolve existing parents too: two new files can alias through a linked folder.
async function pathKey(path) {
  const parts = [];
  for (;;) {
    try {
      const full = join(await realpath(path), ...parts);
      return process.platform === "darwin" || process.platform === "win32"
        ? full.normalize("NFC").toLowerCase()
        : full;
    } catch (error) {
      if (error.code !== "ENOENT" || path === dirname(path)) throw error;
      parts.unshift(basename(path));
      path = dirname(path);
    }
  }
}
async function checkPaths(inputs, outputs, keep) {
  if (!outputs.length && !keep) return;
  const reserved = ["mappings.json", "settings.json", "mappings.lock"];
  const store = await Promise.all(reserved.map((name) => pathKey(join(dataDir(), name))));
  const blocked = await Promise.all(inputs.map(pathKey));
  if (keep && blocked.includes(store[0]))
    throw new Failure("Cannot overwrite the input with the shared mapping store.", 1);
  blocked.push(...store);
  for (const file of outputs) {
    const out = await pathKey(file);
    if (blocked.some((p) => p === out || out.startsWith(p + sep) || p.startsWith(out + sep)))
      throw new Failure("Use separate files for inputs, outputs and Scrub settings or mappings.", 1);
    blocked.push(out);
  }
}
async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "run" || args[0] === "doctor") {
    const command = args.shift();
    process.exitCode = await (command === "run"
      ? runMain(args)
      : doctorMain(args));
    return;
  }
  if (args[0] === "proxy") {
    process.exitCode = await proxyMain(args.slice(1));
    return;
  }
  if (args[0] === "hook") {
    process.exitCode = await hookMain(args.slice(1));
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return;
  }
  if (args.includes("--version")) {
    console.log("1.2.1");
    return;
  }
  const restoring = args[0] === "restore";
  if (restoring) args.shift();
  const opts = {};
  let input;
  const values = new Set([
    "--out",
    "--dictionary",
    "--policy",
    "--mapping",
    "--continue",
    "--language",
  ]);
  const flags = new Set([
    "--keep",
    "--report",
    "--json",
    "--fail-on-detect",
    "--last",
    "--save-anyway",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (values.has(a)) {
      if (!args[i + 1] || args[i + 1].startsWith("--") || a in opts)
        throw new Failure("Missing or duplicate option value.", 1);
      opts[a] = args[++i];
    } else if (flags.has(a)) {
      opts[a] = true;
    } else if (a === "-" || !a.startsWith("-")) {
      if (input !== undefined)
        throw new Failure("Only one input is allowed.", 1);
      input = a;
    } else throw new Failure("Unknown option. Use --help.", 1);
  }
  if (restoring && !opts["--mapping"] && !opts["--last"])
    throw new Failure("Restore requires --mapping or --last.", 1);
  if (
    restoring &&
    [
      "--dictionary",
      "--policy",
      "--continue",
      "--keep",
      "--fail-on-detect",
    ].some((k) => opts[k])
  )
    throw new Failure("Scrub-only option used with restore.", 1);
  if (!restoring && opts["--last"])
    throw new Failure("--last requires restore.", 1);
  if (restoring && opts["--last"] && opts["--mapping"])
    throw new Failure("Choose --last or --mapping.", 1);
  const csv = /\.csv$/i.test(input || "");
  const docx = /\.docx$/i.test(input || "");
  if (docx && (!opts["--out"] || opts["--json"]))
    throw new Failure("DOCX requires --out and does not support --json.", 1);
  const outputs = [opts["--out"], !restoring && opts["--mapping"]].filter(Boolean);
  const inputs = [
    input && input !== "-" ? input : null,
    opts["--policy"],
    opts["--dictionary"],
    opts["--continue"],
    restoring && opts["--mapping"],
  ].filter(Boolean);
  await checkPaths(inputs, outputs, opts["--keep"]);
  let bytes;
  try {
    if (input && input !== "-") bytes = await readFile(input);
    else {
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      bytes = Buffer.concat(chunks);
    }
  } catch {
    throw new Failure("Cannot read input.");
  }
  let text;
  if (!docx)
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Failure("Input is not valid UTF-8 text.");
    }
  let result;
  if (restoring) {
    const mapping = opts["--last"]
      ? await lastMapping()
      : await jsonFile(opts["--mapping"], "mapping");
    if (!mapping)
      throw new Failure("No saved mapping. Use scrub --keep first.");
    try {
      validateMapping(mapping);
      result = docx
        ? restoreDocx(bytes, mapping)
        : csv ? restoreCSV(text, mapping) : restoreDetailed(text, mapping);
    } catch {
      throw new Failure("Cannot restore: invalid mapping or document.");
    }
    if (result.unknown.length)
      throw new Failure(
        "Unmatched labels. Check the conversation code and brackets. No output was written.",
        3,
      );
    if (!mapping.scope && Object.keys(mapping.placeholders).length) {
      if (opts["--last"])
        throw new Failure(
          "The last mapping has no conversation code. Choose the matching file with --mapping or review it in the desktop app.",
          3,
        );
      process.stderr.write("Older mapping without a conversation code. Verify the recipients before use.\n");
    }
  } else {
    const policy = opts["--policy"]
      ? await jsonFile(opts["--policy"], "policy")
      : {};
    if (!policy || typeof policy !== "object" || Array.isArray(policy))
      throw new Failure("Policy must be a JSON object.");
    if (!opts["--policy"] && !opts["--dictionary"]) {
      try {
        policy.dictionary = await sharedDictionary();
      } catch {
        throw new Failure(
          "Cannot read the shared dictionary. Check Scrub settings.",
        );
      }
    }
    if (opts["--dictionary"])
      try {
        policy.dictionary = importDictionary(
          await readUtf8(opts["--dictionary"]),
        );
      } catch {
        throw new Failure("Cannot read a valid dictionary CSV.");
      }
    if (opts["--continue"])
      policy.mapping = await jsonFile(
        opts["--continue"],
        "continuation mapping",
      );
    else if (opts["--keep"]) {
      const last = await lastMapping();
      if (last?.scope) policy.mapping = last;
    }
    if (opts["--mapping"] || opts["--keep"]) policy.scoped = true;
    policy.detached = !!opts["--continue"];
    policy.csv = csv;
    try {
      result = await scrub(
        docx ? { kind: "docx", bytes } : { kind: "text", text },
        policy,
      );
      if (csv) finalizeCSV(result);
    } catch {
      throw new Failure("Cannot scrub: invalid policy, mapping or document.");
    }
    if (result.report?.review?.length)
      throw new Failure(
        "Unresolved sensitive text requires local review. No output was written.",
        3,
      );
    if (result.report.csvFormulaCount && !opts["--save-anyway"])
      throw new Failure("CSV contains possible spreadsheet formulas. Review the cells before using --save-anyway. No output was written.", 3);
    const warnings = docx ? docxWarnings(result.report?.skipped) : [];
    if (warnings.length) {
      const requested =
        opts["--language"] || process.env.LC_ALL || process.env.LANG || "en";
      const code = requested.split(".")[0].replace("-", "_");
      let locale;
      for (const candidate of [code, code.split("_")[0], "en"]) {
        if (!/^[a-z]{2}(?:_[A-Z]{2})?$/.test(candidate)) continue;
        try {
          locale = await loadLocale(candidate);
          break;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      const translate = (key, ...args) =>
        locale[key].replace(/\$(\d+)/g, (_, n) => String(args[Number(n) - 1]));
      for (const [key, ...args] of warnings)
        process.stderr.write(translate(key, ...args) + "\n");
      if (!opts["--save-anyway"])
        throw new Failure(translate("saveAnyway") + ": --save-anyway", 1);
    }
  }
  const output = opts["--json"]
    ? JSON.stringify({
        output: result.output,
        report: result.report,
        unknown: result.unknown,
      }) + "\n"
    : result.output;
  const files = [];
  if (opts["--out"]) files.push([opts["--out"], output]);
  if (!restoring && opts["--mapping"])
    files.push([opts["--mapping"], JSON.stringify(result.mapping, null, 2) + "\n"]);
  if (opts["--keep"]) {
    try {
      await saveMapping(result.mapping, files);
    } catch {
      throw new Failure("Cannot save this conversation. Check output paths and the current mapping.");
    }
  } else if (files.length) await writePrivateFiles(files);
  if (!opts["--out"]) process.stdout.write(output);
  if (opts["--report"] && result.report)
    process.stderr.write(
      JSON.stringify(result.report.categories || result.report.counts || {}) +
        "\n",
    );
  if (
    opts["--fail-on-detect"] &&
    Object.values(result.report.counts).some((n) => n > 0)
  )
    process.exitCode = 3;
}
main().catch((e) => {
  process.stderr.write(
    (e instanceof Failure
      ? e.message
      : "Cannot access the mapping store or output file.") + "\n",
  );
  process.exitCode = e instanceof Failure ? e.code : 2;
});
