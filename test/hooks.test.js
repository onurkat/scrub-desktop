import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  readdir,
  symlink,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { mergeHooks } from "../cli/hooks.js";
const cli = resolve("cli/scrub.js");
for (const [target, dir, event] of [
  ["claude-code", ".claude", "UserPromptSubmit"],
  ["gemini", ".gemini", "BeforeAgent"],
]) {
  test(`${target}: preserve settings, idempotence and surgical removal`, async () => {
    await mkdir(".artifacts", { recursive: true });
    const root = await mkdtemp(resolve(".artifacts/hook-"));
    try {
      const original = {
        permissions: { allow: ["Read"] },
        hooks: {
          Other: [{ hooks: [{ type: "command", command: "other" }] }],
          [event]: [
            { matcher: "", hooks: [{ type: "command", command: "existing" }] },
          ],
        },
      };
      await mkdir(join(root, dir));
      const file = join(root, dir, "settings.json");
      await writeFile(file, JSON.stringify(original));
      const call = (...args) =>
        spawnSync(process.execPath, [cli, "hook", ...args], {
          cwd: root,
          encoding: "utf8",
        });
      assert.equal(call("install", target).status, 0);
      const first = await readFile(file, "utf8");
      assert.equal(call("install", target, "--project").status, 0);
      assert.equal(await readFile(file, "utf8"), first);
      const installed = JSON.parse(first);
      assert.deepEqual(installed.permissions, original.permissions);
      installed.hooks[event]
        .at(-1)
        .hooks.push({ type: "command", command: "keep-me" });
      await writeFile(file, JSON.stringify(installed));
      assert.equal(call("uninstall", target).status, 0);
      const removed = JSON.parse(await readFile(file, "utf8"));
      assert.deepEqual(removed.hooks[event].at(-1).hooks, [
        { type: "command", command: "keep-me" },
      ]);
      assert.deepEqual(removed.hooks.Other, original.hooks.Other);
      assert.deepEqual(
        mergeHooks(mergeHooks(original, target, true), target, false),
        original,
      );
      await writeFile(file, "{invalid secret-canary");
      const bad = call("install", target);
      assert.equal(bad.status, 2);
      assert.ok(!bad.stderr.includes("secret-canary"));
      assert.equal(await readFile(file, "utf8"), "{invalid secret-canary");
      for (const hooks of [null, [], { [event]: null }, { [event]: [{}] }]) {
        // null event is invalid too; never silently replace settings.
        assert.throws(() => mergeHooks({ hooks }, target, true));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test(`${target}: preserve invalid UTF-8 settings on install and removal`, async () => {
    const root = await mkdtemp(join(tmpdir(), "scrub-hook-encoding-"));
    try {
      await mkdir(join(root, dir));
      const file = join(root, dir, "settings.json");
      const call = (action) =>
        spawnSync(process.execPath, [cli, "hook", action, target, "--project"], {
          cwd: root,
          encoding: "utf8",
        });
      const settings = { profile: "Café-private" };
      const installed = mergeHooks(settings, target, true);
      for (const action of ["install", "uninstall"]) {
        const value = action === "install" ? settings : installed;
        const original = Buffer.from(JSON.stringify(value), "latin1");
        await writeFile(file, original);
        const result = call(action);
        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.ok(!result.stderr.includes("private"));
        assert.deepEqual(await readFile(file), original);
      }
      await writeFile(file, "\uFEFF" + JSON.stringify(settings));
      assert.equal(call("install").status, 0);
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), installed);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test(`${target}: stdin, dictionary, bypass and private errors`, async () => {
    const root = await mkdtemp(resolve(".artifacts/guard-"));
    const call = (input) =>
      spawnSync(process.execPath, [cli, "hook", "run", target], {
        input,
        encoding: "utf8",
        env: { ...process.env, SCRUB_DATA_DIR: root },
      });
    try {
      const clean = call(
        JSON.stringify({ prompt: "Explain a sorting algorithm." }),
      );
      assert.equal(clean.status, 0);
      assert.equal(clean.stdout + clean.stderr, "");
      for (const item of [
        { prompt: "Authorization: Bearer CanaryFixture012345" },
        { prompt: "-----BEGIN PRIVATE KEY----- CanaryFixture" },
        {
          prompt: "Hi",
          attachments: [{ type: "document", path: "CanaryFixture" }],
        },
      ]) {
        const result = call(JSON.stringify(item));
        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr.includes("CanaryFixture"), false);
      }
      for (const prompt of [
        "contact private-canary@example.com",
        "prefix #noscrub private-canary@example.com",
        "#noscrubbed private-canary@example.com",
      ]) {
        const result = call(JSON.stringify({ prompt }));
        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /EMAIL: 1/);
        assert.ok(!result.stderr.includes("private-canary"));
      }
      for (const prompt of [
        "#noscrub private-canary@example.com",
        "#noscrub\nprivate-canary@example.com",
      ]) {
        const result = call(JSON.stringify({ prompt }));
        assert.equal(result.status, 0);
        assert.equal(result.stdout + result.stderr, "");
      }
      await writeFile(
        join(root, "settings.json"),
        JSON.stringify({
          dictionary: [
            {
              term: "ProjectCanary",
              category: "ORG",
              aliases: ["HiddenAlias"],
            },
          ],
          detectors: { email: false },
        }),
      );
      for (const prompt of [
        "ProjectCanary",
        "HiddenAlias",
        "private-canary@example.com",
      ]) {
        const result = call(JSON.stringify({ prompt }));
        assert.equal(result.status, 2);
        assert.ok(!result.stderr.includes(prompt));
      }
      for (const input of ["private-canary", "{}", '{"prompt":42}']) {
        const result = call(input);
        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.ok(!result.stderr.includes("private-canary"));
      }
      await writeFile(join(root, "settings.json"), "{broken-secret");
      assert.equal(call('{"prompt":"ordinary"}').status, 2);
      assert.deepEqual(await readdir(root), ["settings.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("Claude project instructions are checked even when the prompt is clean", async () => {
  const root = await mkdtemp(join(tmpdir(), "scrub-claude-project-"));
  const cwd = join(root, "work");
  const call = (target = "claude-code") =>
    spawnSync(process.execPath, [cli, "hook", "run", target], {
      cwd, encoding: "utf8", input: JSON.stringify({ prompt: "Explain sorting", cwd }),
      env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, "config"), SCRUB_DATA_DIR: root },
    });
  try {
    await mkdir(cwd);
    await mkdir(join(root, "config"));
    await mkdir(join(cwd, ".claude"));
    for (const file of ["work/CLAUDE.md", "work/.claude/CLAUDE.md", "CLAUDE.local.md",
                        "config/CLAUDE.md", "work/AGENTS.md", "work/.claude/AGENTS.md"]) {
      const f = join(root, file);
      await writeFile(f, "Contact private-canary@example.org");
      const blocked = call();
      assert.equal(blocked.status, 2, file);
      assert.equal(blocked.stdout, "");
      assert.match(blocked.stderr, /instructions/);
      assert.ok(!blocked.stderr.includes("private-canary"));
      assert.equal(call("gemini").status, 0);
      await rm(f);
    }
    await writeFile(join(cwd, "CLAUDE.md"), "Run the tests.");
    await writeFile(join(cwd, "AGENTS.md"), "Contact private-canary@example.org");
    assert.equal(call().status, 0);
    await writeFile(join(cwd, "CLAUDE.local.md"), "x".repeat(2 * 1024 * 1024 + 1));
    assert.equal(call().status, 2);
  } finally {
    await rm(root, {recursive:true, force:true});
  }
});

test("reinstall upgrades existing Claude checks and preserves other handlers", () => {
  const old = {
    type: "command",
    command: "scrub hook run claude-code",
    timeout: 60,
  };
  const other = { type: "command", command: "other", onFailure: "continue" };
  const settings = { hooks: { UserPromptSubmit: [{ hooks: [old, other] }] } };
  const upgraded = mergeHooks(settings, "claude-code", true);
  assert.deepEqual(upgraded.hooks.UserPromptSubmit[0].hooks, [
    { ...old, onFailure: "block" },
    other,
  ]);
  assert.equal(old.onFailure, undefined);
  assert.deepEqual(mergeHooks(upgraded, "claude-code", true), upgraded);
  assert.equal(
    mergeHooks({}, "claude-code", true).hooks.UserPromptSubmit[0].hooks[0]
      .onFailure,
    "block",
  );
  assert.equal(
    mergeHooks({}, "gemini", true).hooks.BeforeAgent[0].hooks[0].onFailure,
    undefined,
  );
});
test("hook check detects missing installation, missing binary and an outdated handler", async () => {
  const root = await mkdtemp(resolve(".artifacts/hook-check-"));
  const call = (...args) =>
    spawnSync(process.execPath, [cli, "hook", ...args], {
      cwd: root,
      env: { PATH: root, SCRUB_DATA_DIR: root },
    });
  assert.equal(call("check", "claude-code").status, 2);
  assert.equal(call("install", "claude-code").status, 0);
  assert.equal(call("check", "claude-code").status, 2);
  const file = join(root, ".claude", "settings.json");
  const settings = JSON.parse(await readFile(file, "utf8"));
  delete settings.hooks.UserPromptSubmit[0].hooks[0].onFailure;
  await writeFile(file, JSON.stringify(settings));
  assert.equal(call("check", "claude-code").status, 2);
  const upgrade = call("install", "claude-code");
  assert.equal(upgrade.status, 0);
  assert.match(upgrade.stdout.toString(), /already installed/);
  assert.equal(
    JSON.parse(await readFile(file, "utf8")).hooks.UserPromptSubmit[0].hooks[0]
      .onFailure,
    "block",
  );
});

test("checking a disabled scope reports the problem without re-enabling hooks", async () => {
  const root = await mkdtemp(resolve(".artifacts/disabled-"));
  for (const [target, dir, settings] of [
    ["claude-code", ".claude", { disableAllHooks: true }],
    ["gemini", ".gemini", { hooksConfig: { enabled: false } }],
  ]) {
    const file = join(root, dir, "settings.json");
    await mkdir(join(root, dir));
    await writeFile(file, JSON.stringify(settings));
    const call = (action) =>
      spawnSync(process.execPath, [cli, "hook", action, target], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, HOME: root, USERPROFILE: root },
      });
    assert.equal(call("install").status, 0);
    const installed = await readFile(file, "utf8");
    const check = call("check");
    assert.equal(check.status, 2);
    assert.match(check.stderr, /disabled/);
    assert.equal(await readFile(file, "utf8"), installed);
  }
});

for (const scope of ["--project", "--user"]) {
  test(`Gemini checks disabled commands and names in both scopes (${scope})`, async (t) => {
    const home = await mkdtemp(join(tmpdir(), "scrub-gemini-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const project = join(home, "project");
    const file = (dir) => join(dir, ".gemini", "settings.json");
    for (const dir of [home, project])
      await mkdir(join(dir, ".gemini"), { recursive: true });
    const user = scope === "--user";
    const check = () =>
      spawnSync(process.execPath, [cli, "hook", "check", "gemini", scope], {
        cwd: project,
        encoding: "utf8",
        env: {
          PATH:
            process.platform === "win32" ? home : home + ":" + process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          SCRUB_DATA_DIR: home,
        },
      });
    if (process.platform !== "win32") await symlink(cli, join(home, "scrub"));
    const selected = mergeHooks({}, "gemini", true);
    const handler = selected.hooks.BeforeAgent[0].hooks[0];
    const other = {};
    const projectSettings = user ? other : selected;
    const userSettings = user ? selected : other;
    async function verify(status, message) {
      const entries = [
        [file(home), JSON.stringify(userSettings)],
        [file(project), JSON.stringify(projectSettings)],
      ];
      for (const [path, value] of entries) await writeFile(path, value);
      const result = check();
      assert.equal(result.status, status, result.stderr);
      if (message) assert.match(result.stderr, message);
      assert.ok(!result.stderr.includes("private-name"));
      for (const [path, value] of entries)
        assert.equal(await readFile(path, "utf8"), value);
    }
    selected.hooksConfig = { disabled: [handler.command] };
    await verify(2, /disabled/);
    handler.name = "private-name";
    other.hooksConfig = { disabled: [handler.name] };
    await verify(2, /disabled/);
    selected.hooksConfig = { disabled: [handler.name] };
    other.hooksConfig = { disabled: ["unrelated"] };
    await verify(2, /disabled/);
    userSettings.hooksConfig = { enabled: true };
    projectSettings.hooksConfig = { enabled: false };
    await verify(2, /disabled/);
    other.hooksConfig = { disabled: "private-name" };
    await verify(2, /settings/);
    if (process.platform !== "win32") {
      userSettings.hooksConfig = {
        enabled: false,
        disabled: [handler.command],
      };
      projectSettings.hooksConfig = { enabled: true };
      await verify(0);
      selected.hooks.BeforeAgent[0].hooks.push({ ...handler, name: "active" });
      projectSettings.hooksConfig.disabled = [handler.name];
      await verify(0);
    }
  });
}

test("user scope is isolated from project scope and uninstall is idempotent", async () => {
  const root = await mkdtemp(resolve(".artifacts/hook-home-"));
  try {
    const project = join(root, "project");
    await mkdir(project);
    for (const [target, dir] of [
      ["claude-code", ".claude"],
      ["gemini", ".gemini"],
    ]) {
      const call = (...args) =>
        spawnSync(process.execPath, [cli, "hook", ...args], {
          cwd: project,
          encoding: "utf8",
          env: { ...process.env, HOME: root, USERPROFILE: root },
        });
      assert.equal(call("install", target, "--user").status, 0);
      const file = join(root, dir, "settings.json");
      assert.ok(JSON.parse(await readFile(file, "utf8")).hooks);
      assert.deepEqual(await readdir(project), []);
      assert.equal(call("uninstall", target, "--user").status, 0);
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {});
      assert.equal(call("uninstall", target, "--user").status, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
