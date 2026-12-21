import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { scrubText } from "../engine/scrub.js";
import { atomicPrivate, readUtf8, sharedDictionary } from "./store.js";

const targets = {
  "claude-code": { dir: ".claude", event: "UserPromptSubmit" },
  gemini: { dir: ".gemini", event: "BeforeAgent" },
};
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const command = (target) => `scrub hook run ${target}`;
const ours = (h, target) =>
  object(h) && h.type === "command" && h.command === command(target);
const handler = (target) => ({
  type: "command",
  command: command(target),
  ...(target === "claude-code" ? { onFailure: "block" } : {}),
});

// Preserve unknown settings and every unrelated handler, including handlers in
// the same group. Never replace malformed settings with an empty configuration.
export function mergeHooks(settings, target, install) {
  if (!object(settings) || !Object.hasOwn(targets, target))
    throw Error("Invalid settings");
  const next = structuredClone(settings);
  if (next.hooks !== undefined && !object(next.hooks))
    throw Error("Invalid hooks");
  const event = targets[target].event;
  const groups = next.hooks?.[event] === undefined ? [] : next.hooks[event];
  if (
    !Array.isArray(groups) ||
    groups.some((g) => !object(g) || !Array.isArray(g.hooks))
  )
    throw Error("Invalid hook groups");
  if (install && groups.some((g) => g.hooks.some((h) => ours(h, target)))) {
    if (target === "claude-code")
      for (const group of groups)
        for (const h of group.hooks) if (ours(h, target)) {
          h.onFailure = "block";
          delete h.async;
        }
    return next;
  }
  if (!install && !groups.some((g) => g.hooks.some((h) => ours(h, target))))
    return next;
  const updated = install
    ? [...groups, { hooks: [handler(target)] }]
    : groups.flatMap((g) => {
        const hooks = g.hooks.filter((h) => !ours(h, target));
        return hooks.length || !g.hooks.length ? [{ ...g, hooks }] : [];
      });
  next.hooks ??= {};
  if (updated.length) next.hooks[event] = updated;
  else delete next.hooks[event];
  if (!Object.keys(next.hooks).length) delete next.hooks;
  return next;
}

// Check only the known instruction files for this Claude Code submission.
// Do not follow imports or inspect the user's transcript.
async function checkInstructions(cwd, dictionary) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) throw Error();
  const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const personal = join(config, "CLAUDE.md");
  let remaining = 2 * 1024 * 1024;
  async function inspect(file) {
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (err) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > remaining) throw Error();
      const bytes = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size) throw Error();
      remaining -= offset;
      const text = new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(0, offset));
      const { report } = scrubText(text, {dictionary});
      if (report.review.length || Object.values(report.counts).some(n => n > 0)) throw Error();
      return true;
    } finally {
      await handle.close();
    }
  }
  await inspect(personal);
  const dirs = [];
  let found = false;
  for (let dir = await realpath(cwd); dir !== dirname(dir); dir = dirname(dir)) {
    dirs.push(dir);
    for (const name of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"]) {
      const file = join(dir, name);
      if (file !== personal && await inspect(file)) found = true;
    }
  }
  if (!found) {
    for (const dir of dirs) {
      await inspect(join(dir, "AGENTS.md"));
      await inspect(join(dir, ".claude", "AGENTS.md"));
    }
  }
}

async function run(target) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw Error("Input limit");
      chunks.push(chunk);
    }
    const input = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (!object(input) || typeof input.prompt !== "string")
      throw Error("Invalid input");
    if (/^#noscrub(?:\s|$)/u.test(input.prompt)) return 0;
    if (
      input.attachments !== undefined &&
      (!Array.isArray(input.attachments) || input.attachments.length)
    ) {
      process.stderr.write(
        "Scrub cannot inspect attached files. Remove them and submit reviewed text.\n",
      );
      return 2;
    }
    const dictionary = await sharedDictionary();
    // Use the engine's default detectors even if desktop switches are disabled.
    // No mappings, prompt text or engine reports are persisted or printed.
    const { report } = scrubText(input.prompt, { dictionary });
    if (report.review.length) {
      process.stderr.write(
        "Scrub blocked this prompt. Review unresolved sensitive text locally.\n",
      );
      return 2;
    }
    const counts = Object.entries(report.counts).filter(([, n]) => n > 0);
    if (!counts.length) {
      if (target === "claude-code" && input.cwd !== undefined) {
        try {
          await checkInstructions(input.cwd, dictionary);
        } catch {
          process.stderr.write("Scrub blocked this prompt. Claude instructions contain sensitive text or could not be checked. Review the instruction files locally.\n");
          return 2;
        }
      }
      return 0;
    }
    process.stderr.write(
      `Scrub blocked this prompt: ${counts.map(([category, n]) => `${category}: ${n}`).join(", ")}.\nScrub the text with Ctrl+Alt+S or scrub, then submit it again; or prefix the prompt with #noscrub to send anyway.\n`,
    );
    return 2;
  } catch {
    process.stderr.write(
      "Scrub could not check this prompt. Check the hook input and shared dictionary, then retry.\n",
    );
    return 2;
  }
}

async function readSettings(file) {
  try {
    const settings = JSON.parse(await readUtf8(file));
    if (!object(settings)) throw Error("Invalid settings");
    return settings;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

// Gemini combines both disabled lists. In a trusted project the workspace
// switch takes precedence, while a named hook uses its name as the identifier.
function geminiOptions(user, project) {
  const disabled = new Set();
  let enabled = true;
  for (const config of [user.hooksConfig, project.hooksConfig]) {
    if (config === undefined) continue;
    if (!object(config)) throw Error("Invalid hook settings");
    if (config.enabled !== undefined) {
      if (typeof config.enabled !== "boolean")
        throw Error("Invalid hook switch");
      enabled = config.enabled;
    }
    if (config.disabled === undefined) continue;
    if (!Array.isArray(config.disabled)) throw Error("Invalid disabled hooks");
    for (const name of config.disabled) {
      if (typeof name !== "string") throw Error("Invalid hook name");
      disabled.add(name);
    }
  }
  return { enabled, disabled };
}

function checkHook(settings, target, gemini) {
  const groups = settings.hooks?.[targets[target].event];
  const handlers = Array.isArray(groups)
    ? groups.flatMap((g) =>
        Array.isArray(g?.hooks) ? g.hooks.filter((h) => ours(h, target)) : [],
      )
    : [];
  const disabled =
    target === "gemini"
      ? !gemini.enabled ||
        (handlers.length > 0 &&
          handlers.every((h) => gemini.disabled.has(h.name || h.command)))
      : settings.disableAllHooks === true;
  if (disabled) {
    process.stderr.write(
      "The Scrub hook is disabled. Check user and project hook settings.\n",
    );
    return 2;
  }
  if (
    !handlers.length ||
    (target === "claude-code" &&
      !handlers.some((h) => h.onFailure === "block" && !h.async))
  ) {
    process.stderr.write(
      "Scrub hook missing or out of date. Install it again in this scope.\n",
    );
    return 2;
  }
  const probe = (prompt) =>
    spawnSync("scrub", ["hook", "run", target], {
      input: JSON.stringify({ prompt }),
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 4096,
    });
  const clean = probe(""),
    blocked = probe("scrub-check@example.com");
  if (
    clean.status !== 0 ||
    clean.stdout ||
    clean.stderr ||
    blocked.status !== 2 ||
    blocked.stdout ||
    !blocked.stderr?.includes("EMAIL: 1") ||
    blocked.stderr.includes("scrub-check@example.com")
  ) {
    process.stderr.write(
      "Scrub hook test failed. Check your PATH and local dictionary.\n",
    );
    return 2;
  }
  process.stdout.write(
    "Settings and local email check passed. Verify hook trust and activation in the host CLI.\n",
  );
  return 0;
}

export async function hookMain(args) {
  const [action, target, ...flags] = args;
  if (
    !Object.hasOwn(targets, target) ||
    !["install", "uninstall", "check", "run"].includes(action) ||
    flags.length > 1 ||
    (flags.length && !["--project", "--user"].includes(flags[0])) ||
    (action === "run" && flags.length)
  ) {
    process.stderr.write(
      "Usage: scrub hook install|uninstall|check claude-code|gemini [--project|--user]\n       scrub hook run claude-code|gemini\n",
    );
    return 2;
  }
  if (action === "run") return run(target);
  try {
    const userScope = flags[0] === "--user";
    const fileAt = (dir) => join(dir, targets[target].dir, "settings.json");
    const file = fileAt(userScope ? homedir() : process.cwd());
    const settings = await readSettings(file);
    if (action === "check" && target === "gemini") {
      const otherFile = fileAt(userScope ? process.cwd() : homedir());
      const other = file === otherFile ? {} : await readSettings(otherFile);
      const options = userScope
        ? geminiOptions(settings, other)
        : geminiOptions(other, settings);
      return checkHook(settings, target, options);
    }
    if (action === "check") return checkHook(settings, target);
    const next = mergeHooks(settings, target, action === "install");
    const changed = JSON.stringify(next) !== JSON.stringify(settings);
    const existing = settings.hooks?.[targets[target].event]?.some((group) =>
      group.hooks.some((h) => ours(h, target)),
    );
    // Installers use this distinction to avoid removing a pre-existing hook.
    let result = "removed";
    if (action === "install") {
      result = existing ? "already installed" : "installed";
      if (existing && changed) result += ", updated";
    }
    if (changed)
      await atomicPrivate(file, JSON.stringify(next, null, 2) + "\n");
    process.stdout.write(
      `Scrub hook ${result} (${userScope ? "user" : "project"}).\n`,
    );
    return 0;
  } catch {
    process.stderr.write(
      action === "check"
        ? "Cannot verify hook settings. Check the JSON and file permissions.\n"
        : "Cannot update hook settings. Check valid JSON and file permissions; existing settings were not replaced.\n",
    );
    return 2;
  }
}
