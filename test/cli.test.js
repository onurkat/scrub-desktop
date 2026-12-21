import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtemp,
  readFile,
  stat,
  mkdir,
  writeFile,
  readdir,
  rmdir,
  symlink,
} from "node:fs/promises";
import { resolve } from "node:path";
await mkdir(".artifacts", { recursive: true });
const run = (args = [], input = "", env = {}) =>
  spawnSync(process.execPath, ["cli/scrub.js", ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
test("stdin/stdout, counts-only report and fail-on-detect", () => {
  const r = run(["--report", "--fail-on-detect"], "Contact jane@example.com");
  assert.equal(r.status, 3);
  assert.equal(r.stdout, "Contact [EMAIL_1]");
  assert.deepEqual(JSON.parse(r.stderr), { EMAIL: 1 });
  assert.equal(run([], "ordinary clean text").stdout, "ordinary clean text");
});
test("masking text twice preserves labels without a DOCX warning", () => {
  const r = run([], "[EMAIL_1] and contact@example.com");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "[EMAIL_1] and [EMAIL_2]");
  assert.equal(r.stderr, "");
  assert.equal(run([], r.stdout).stdout, r.stdout);
});
test("incomplete private blocks produce no output, mapping or partial file", async () => {
  const dir = await mkdtemp(".artifacts/partial-");
  const args = [
    "--out",
    dir + "/out.txt",
    "--mapping",
    dir + "/map.json",
    "--save-anyway",
  ];
  const r = run(args, "-----BEGIN PRIVATE KEY----- sensitive-canary");
  assert.equal(r.status, 3);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr.includes("sensitive-canary"), false);
  assert.deepEqual(await readdir(dir), []);
});
test("the CLI uses desktop aliases by default and honors explicit policy", async () => {
  const dir = resolve(await mkdtemp(".artifacts/cli-alias-")),
    env = { SCRUB_DATA_DIR: dir };
  await writeFile(
    dir + "/settings.json",
    JSON.stringify({
      dictionary: [{ term: "Canary", category: "ORG", aliases: ["LARK-42"] }],
      detectors: { email: false },
    }),
  );
  assert.equal(
    run([], "LARK-42 example@example.com", env).stdout,
    "[ORG_1] [EMAIL_1]",
  );
  await writeFile(dir + "/policy.json", "{}");
  assert.equal(
    run(["--policy", dir + "/policy.json"], "LARK-42", env).stdout,
    "LARK-42",
  );
  await writeFile(dir + "/settings.json", "{");
  assert.equal(run([], "LARK-42", env).status, 2);
});
test("mapping, continuation, reordered/repeated restore and unknown placeholders", async () => {
  const dir = await mkdtemp(".artifacts/cli-"),
    m = dir + "/map.json";
  const first = run(["--mapping", m], "a@example.com");
  assert.equal(first.status, 0);
  const one = first.stdout;
  assert.match(one, /^\[EMAIL_1_[A-Z0-9]{6}\]$/);
  const next = run(
    ["--continue", m, "--mapping", dir + "/next.json"],
    "b@example.com and a@example.com",
  );
  const two = next.stdout.split(" ")[0];
  assert.match(two, /^\[EMAIL_\d{12}_[A-Z0-9]{6}\]$/);
  assert.equal(two.slice(-7),one.slice(-7));
  assert.equal(next.stdout, two + " and " + one);
  const r = run(
    ["restore", "--mapping", dir + "/next.json"],
    [two, one, two].join(" "),
  );
  assert.equal(
    r.stdout,
    "b@example.com a@example.com b@example.com",
  );
  assert.equal(r.stderr, "");
  const other = run(["--mapping", dir + "/other.json"], "other@example.com").stdout;
  for (const label of [other, "[PERSON_9]", two.slice(1,-1), "[EMAIL_1]"]) {
    const invalid = run(["restore", "--mapping", m], one + " " + label);
    assert.equal(invalid.status, 3);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /Unmatched labels/);
  }
  if (process.platform !== "win32")
    assert.equal((await stat(m)).mode & 0o777, 0o600);
  assert.equal(run(["--continue", m, "--fail-on-detect"], "clean").status, 0);
});
test("private shared store is opt-in and interoperable", async () => {
  const dir = resolve(await mkdtemp(".artifacts/store-")),
    env = { SCRUB_DATA_DIR: dir };
  assert.equal(run([], "jane@example.com", env).status, 0);
  assert.deepEqual(await readdir(dir), []);
  const kept = run(["--keep"], "jane@example.com", env);
  assert.equal(kept.status, 0);
  assert.match(kept.stdout, /^\[EMAIL_1_[A-Z0-9]{6}\]$/);
  const s = JSON.parse(await readFile(dir + "/mappings.json", "utf8"));
  assert.equal(s.version, 1);
  assert.equal(
    s.recent[0].mapping.placeholders[kept.stdout].value,
    "jane@example.com",
  );
  assert.equal(
    run(["restore", "--last"], "Reply " + kept.stdout, env).stdout,
    "Reply jane@example.com",
  );
  assert.equal(run(["--keep"], "new@example.com", env).stdout, kept.stdout.replace("_1_", "_2_"));
  if (process.platform !== "win32")
    assert.equal((await stat(dir + "/mappings.json")).mode & 0o777, 0o600);
});
test("restore waits for an in-progress desktop write and reads only the final mapping", async () => {
  const dir = resolve(await mkdtemp(".artifacts/cli-wait-"));
  const env = { SCRUB_DATA_DIR: dir };
  const label = run(["--keep"], "stable@example.org", env).stdout;
  const path = dir + "/mappings.json";
  const saved = await readFile(path, "utf8");
  const lock = dir + "/mappings.lock";
  await mkdir(lock);
  await writeFile(path, saved.replace("stable@example.org", "temporary@example.org"));
  const child = spawn(process.execPath, ["cli/scrub.js", "restore", "--last"], {
    env: { ...process.env, ...env },
    timeout: 5000,
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  const done = new Promise((resolve, reject) =>
    child.once("error", reject).once("close", resolve),
  );
  child.stdin.end(label);
  await new Promise((resolve) => setTimeout(resolve, 350));
  await writeFile(path, saved);
  await rmdir(lock);
  assert.equal(await done, 0);
  assert.equal(out, "stable@example.org");
});
test("restore leaves a persistent lock and its contents alone", async () => {
  const dir = resolve(await mkdtemp(".artifacts/cli-locked-"));
  const env = { SCRUB_DATA_DIR: dir };
  const label = run(["--keep"], "temporary@example.org", env).stdout;
  const lock = dir + "/mappings.lock";
  await mkdir(lock);
  const result = run(["restore", "--last"], label, env);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert(!result.stderr.includes("temporary@example.org"));
  assert.deepEqual(await readdir(lock), []);
});
test("stale continuations cannot bind the same shared label to two people", async () => {
  const dir = resolve(await mkdtemp(".artifacts/store-"));
  const env = { SCRUB_DATA_DIR: dir }, file = dir + "/base.json";
  assert.equal(run(["--mapping", file], "a@example.org", env).status, 0);
  const args = ["--continue", file, "--keep"];
  const first = run(args, "b@example.org", env);
  assert.equal(first.status, 0);
  const stale = run(args, "c@example.org", env);
  assert.equal(stale.status, 2);
  assert.equal(stale.stdout, "");
  assert.equal(run(["restore", "--last"], first.stdout, env).stdout, "b@example.org");
});
test("legacy mappings need an explicit selection", async () => {
  const dir = resolve(await mkdtemp(".artifacts/store-"));
  const env = { SCRUB_DATA_DIR: dir }, file = dir + "/old.json";
  const mapping = {version: 1, placeholders: {"[EMAIL_1]": {category: "EMAIL", value: "a@example.org"}}};
  await writeFile(file, JSON.stringify(mapping));
  await writeFile(dir + "/mappings.json", JSON.stringify({version: 1, current:"a",recent:[{id:"a",mapping}]}));
  assert.equal(run(["restore", "--last"], "[EMAIL_1]", env).status, 3);
  const explicit = run(["restore", "--mapping", file], "[EMAIL_1]", env);
  assert.equal(explicit.stdout, "a@example.org");
  assert.match(explicit.stderr, /Older mapping/);
  assert.match(run(["--keep"], "b@example.org", env).stdout, /^\[EMAIL_1_[A-Z0-9]{6}\]$/);
});
test("usage/input errors never echo originals and do not overwrite inputs", async () => {
  const dir = await mkdtemp(".artifacts/errors-"),
    input = dir + "/input.txt";
  await writeFile(input, "private-canary@example.com");
  assert.equal(run([input, "--out", input]).status, 1);
  assert.equal(await readFile(input, "utf8"), "private-canary@example.com");
  assert.equal(run(["restore"]).status, 1);
  assert.equal(run(["missing-file"]).status, 2);
  const r = run(["--policy", input]);
  assert.equal(r.status, 2);
  assert(!r.stderr.includes("private-canary"));
  assert.equal(run(["--unknown"]).status, 1);
});
test("outputs cannot replace shared state, including through a linked directory", async () => {
  const dir = resolve(await mkdtemp(".artifacts/cli-paths-"));
  const store = dir + "/data";
  const env = { SCRUB_DATA_DIR: store };
  const original = run(["--keep"], "a@example.org", env);
  assert.equal(original.status, 0);
  const before = await readFile(store + "/mappings.json");
  await writeFile(store + "/settings.json", "{}");
  await symlink(store, dir + "/linked", "junction");
  for (const args of [
    ["--keep", "--out", store + "/mappings.json"],
    ["--mapping", store + "/settings.json"],
    ["--out", store + "/mappings.lock"],
    ["--out", dir + "/linked/mappings.lock/hidden.txt"],
    ["--keep", store + "/mappings.json"],
    ["restore", "--last", "--out", dir + "/linked/settings.json"],
    ["--out", store + "/new/out", "--mapping", dir + "/linked/new/out"],
    ["--out", store + "/new", "--mapping", store + "/new/map"],
  ]) {
    const r = run(args, "b@example.org", env);
    assert.equal(r.status, 1, args.join(" "));
    assert.equal(r.stdout, "");
  }
  assert.deepEqual(await readFile(store + "/mappings.json"), before);
  assert.equal(await readFile(store + "/settings.json", "utf8"), "{}");
  assert.deepEqual((await readdir(store)).sort(), ["mappings.json", "settings.json"]);
  assert.equal(run(["restore", "--last"], original.stdout, env).stdout, "a@example.org");
});
test("failed file writes preserve the prior output and both mappings", async () => {
  const dir = resolve(await mkdtemp(".artifacts/cli-write-"));
  const env = { SCRUB_DATA_DIR: dir };
  const store = dir + "/mappings.json";
  const map = dir + "/map.json";
  const out = dir + "/masked.txt";
  const invalid = dir + "/directory";
  await mkdir(invalid);
  const args = ["--keep", "--mapping", map, "--out", out];
  const snapshot = () => Promise.all([store, map, out].map((file) => readFile(file)));
  assert.equal(run(args, "old@example.org", env).status, 0);
  const before = await snapshot();
  const files = (await readdir(dir)).sort();
  for (const options of [
    ["--mapping", map, "--out", invalid],
    ["--keep", "--out", invalid],
    ["--keep", "--mapping", map, "--out", invalid],
    ["--keep", "--mapping", invalid, "--out", out],
    ["--keep", "--mapping", dir + "/" + "x".repeat(240), "--out", out],
  ]) {
    const r = run(options, "new@example.org", env);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await readdir(dir)).sort(), files);
  }
  const next = run([...args, "--fail-on-detect"], "new@example.org", env);
  assert.equal(next.status, 3);
  for (const selection of [["--last"], ["--mapping", map]]) {
    const restored = run(["restore", out, ...selection], "", env);
    assert.equal(restored.stdout, "new@example.org");
  }
  assert.deepEqual((await readdir(dir)).sort(), files);
});
test("output aliases cannot replace the original or another output on Mac and Windows", async () => {
  if (!["darwin", "win32"].includes(process.platform)) return;
  const dir = resolve(await mkdtemp(".artifacts/cli-case-"));
  const env = { SCRUB_DATA_DIR: dir };
  const file = dir + "/original.txt";
  await writeFile(file, "test@example.org");
  assert.equal(run([file, "--out", dir + "/ORIGINAL.txt"], "", env).status, 1);
  assert.equal(await readFile(file, "utf8"), "test@example.org");
  const args = ["--mapping", dir + "/new.json", "--out", dir + "/NEW.json"];
  assert.equal(run(args, "test@example.org", env).status, 1);
  assert.deepEqual(await readdir(dir), ["original.txt"]);
});
test("invalid UTF-8 in a rule or mapping cannot silently change data", async () => {
  const dir = resolve(await mkdtemp(".artifacts/cli-utf8-"));
  const env = { SCRUB_DATA_DIR: dir };
  const bad = (file, data) => writeFile(dir + "/" + file, Buffer.from(data, "latin1"));
  const mapping = {version: 1, placeholders: {"[TERM_1]": {category: "TERM", value: "Café"}}};
  const policy = JSON.stringify({ dictionary: [{term: "Café", category: "TERM"}] });
  await bad("dict.csv", "term,category,aliases\nCafé,TERM,\n");
  await bad("policy.json", policy);
  await bad("map.json", JSON.stringify(mapping));
  await bad("mappings.json", JSON.stringify({version: 1, current: "x", recent: [{id: "x", mapping}]}));
  for (const args of [
    ["--dictionary", dir + "/dict.csv"],
    ["--policy", dir + "/policy.json"],
    ["--continue", dir + "/map.json"],
    ["restore", "--mapping", dir + "/map.json"],
    ["restore", "--last"],
    ["--keep"],
    [],
  ]) {
    if (!args.length) await bad("settings.json", policy);
    const r = run(args, "Café [TERM_1]", env);
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(r.stdout, "");
    assert(!r.stderr.includes("Caf"));
  }
  await writeFile(dir + "/settings.json", "\uFEFF" + policy);
  assert.equal(run([], "Café", env).stdout, "[TERM_1]");
});
test("DOCX requires output and round-trips through a named mapping", async () => {
  const dir = await mkdtemp(".artifacts/docx-"),
    out = dir + "/scrubbed.docx",
    map = dir + "/map.json";
  assert.equal(run(["test/fixtures/contract.docx"]).status, 1);
  assert.equal(
    run([
      "test/fixtures/contract.docx",
      "--out",
      out,
      "--mapping",
      map,
      "--save-anyway",
    ]).status,
    0,
  );
  assert.equal(
    run(["restore", out, "--mapping", map, "--out", dir + "/restored.docx"])
      .status,
    0,
  );
  const { unzipSync, strFromU8 } = await import("fflate");
  const original = unzipSync(await readFile("test/fixtures/contract.docx")),
    restored = unzipSync(await readFile(dir + "/restored.docx"));
  const text = (bytes) => strFromU8(bytes).replace(/<[^>]*>/g, "");
  assert.equal(
    text(restored["word/document.xml"]),
    text(original["word/document.xml"]),
  );
  assert(strFromU8(restored["word/document.xml"]).includes("<w:b/><w:i/>"));
});

test("independent mapping files never resolve a new label from a sibling branch", async () => {
  const dir = await mkdtemp(".artifacts/cli-");
  const file = dir + "/first.json";
  const first = run(["--mapping", file], "seed@example.org");
  const left = run(["--continue",file,"--mapping",dir+"/left.json"],"alice@example.org seed@example.org");
  const right = run(["--continue",file,"--mapping",dir+"/right.json"],"bob@example.org seed@example.org");
  assert.equal(left.status,0);
  assert.equal(right.status,0);
  for (const branch of [left,right]) assert.equal(branch.stdout.split(" ")[1],first.stdout);
  assert.notEqual(left.stdout, right.stdout);
  for (const text of [left.stdout, first.stdout+" [EMAIL_X]", first.stdout+" [EMAIL_2_]"]) {
    const result=run(["restore","--mapping",dir+"/right.json"],text);
    assert.equal(result.status,3);
    assert.equal(result.stdout,"");
  }
});

test("CSV checks cell boundaries, preserves encoding and asks before leaving formulas", async () => {
  const dir = await mkdtemp(".artifacts/cli-");
  const raw = "\uFEFFid,phone\r\n1,+44 7700 900123\r\n";
  const src=dir+"/input.csv", out=dir+"/masked.csv", map=dir+"/map.json";
  await writeFile(src,raw);
  const result=run([src,"--out",out,"--mapping",map]);
  assert.equal(result.status,0,result.stderr);
  assert.match(await readFile(out,"utf8"),/1,\[PHONE_1_/);
  assert.equal(run(["restore",out,"--mapping",map]).stdout,raw);
  await writeFile(src,"id,calc\n1,=2+2\n");
  assert.equal(run([src]).status,3);
  assert.equal(run([src,"--save-anyway"]).stdout,"id,calc\n1,=2+2\n");
});
