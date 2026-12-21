import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { closeServer } from "../cli/run.js";

const home = await mkdtemp(resolve(tmpdir(), "scrub-run-"));
const clean = {
  HOME: home,
  PATH: process.env.PATH,
  SCRUB_DATA_DIR: home,
  USERPROFILE: home,
};
const secret = "synthetic-key-local-only";
const keys = {
  OPENAI_API_KEY: secret,
  ANTHROPIC_API_KEY: secret + "A",
  GEMINI_API_KEY: secret + "G",
  SCRUB_PROXY_TOKEN: secret + "X",
  KEY_COPY: "copied-" + secret,
};
const cli = (args, extra = {}) =>
  spawnSync(process.execPath, ["cli/scrub.js", ...args], {
    env: { ...clean, ...extra },
    encoding: "utf8",
    timeout: 15000,
  });
const programs = ["--", process.execPath, "-e"];
const check = "Scrub: 1 completed, 0 blocked, 0 failed.";
test("doctor proves five loopback routes and fails closed on unknown options", async () => {
  const proof = cli(["doctor"]);
  assert.equal(proof.status, 0, proof.stderr);
  assert.equal(proof.stdout.split("unsupported input blocked").length, 6);
  assert.match(
    proof.stdout,
    /PASS 3\/3 providers, 5\/5 routes. Local fixtures only./,
  );
  assert.equal(cli(["doctor", "--upstream"]).status, 1);
  assert.equal(cli(["doctor"], { NODE_USE_ENV_PROXY: "1" }).status, 2);
  assert.deepEqual(await readdir(home), []);
});
const email = "customer@example.org";
const fixtures = [
  [
    "openai",
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
    "/responses",
    "authorization",
    { model: "gpt-4.1", input: email },
    { output_text: "[EMAIL_1]" },
  ],
  [
    "anthropic",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "/v1/messages",
    "x-api-key",
    {
      model: "claude-sonnet-4-6",
      max_tokens: 20,
      messages: [{ role: "user", content: email }],
    },
    { content: [{ type: "text", text: "[EMAIL_1]" }] },
  ],
  [
    "gemini",
    "GOOGLE_GEMINI_BASE_URL",
    "GEMINI_API_KEY",
    "/v1/models/gemini-2.5-flash:generateContent",
    "x-goog-api-key",
    { contents: [{ role: "user", parts: [{ text: email }] }] },
    { candidates: [{ content: { parts: [{ text: "[EMAIL_1]" }] } }] },
  ],
];
const stub = `
  const [base,key,path,header,body,literal,second,exit] = process.argv.slice(1);
  const url = process.env[base];
  const token = process.env[key];
  if (!url.startsWith("http://127.0.0.1:") || !token || token.length < 32 ||
    literal !== "$USER ; *" || JSON.stringify(process.env).includes("synthetic-key-")) process.exit(10);
  console.log(new URL(url).origin);
  async function send(payload) {
    const response = await fetch(url + path, {method:"POST",
      headers:{"content-type":"application/json",[header]:(header==="authorization"?"Bearer ":"")+token},body:payload});
    console.log(response.status,await response.text());
  }
  await send(body);
  if (second) await send(second === "blocked" ? "{" : body);
  process.exitCode = Number(exit);
`;
async function exercise(
  t,
  row,
  { failure = false, second = "", childStatus = 0 } = {},
) {
  const [name, base, key, path, header, body, reply] = row;
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push([req.url, req.headers[header], Buffer.concat(chunks).toString()]);
    res.writeHead(
      failure || (second === "failed" && seen.length === 2) ? 500 : 200,
      { "content-type": "application/json" },
    );
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  t.after(() => closeServer(server));
  const url = "http://127.0.0.1:" + server.address().port;
  const program =
    'import {runMain} from "./cli/run.js"; process.exitCode=await runMain(process.argv.slice(2), {upstream:process.argv[1]});';
  const r = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      program,
      url,
      name,
      "--",
      process.execPath,
      "--input-type=module",
      "-e",
      stub,
      base,
      key,
      path,
      header,
      JSON.stringify(body),
      "$USER ; *",
      second,
      String(childStatus),
    ],
    { env: { ...clean, ...keys }, timeout: 15000 },
  );
  let out = "",
    err = "";
  r.stdout.on("data", (c) => (out += c));
  r.stderr.on("data", (c) => (err += c));
  const code = await new Promise((resolve, reject) =>
    r.once("error", reject).once("close", resolve),
  );
  assert.equal(code, childStatus || (failure || second ? 4 : 0), err);
  assert.equal(seen.length, second === "failed" ? 2 : 1);
  assert.equal(seen[0][0], (name === "openai" ? "/v1" : "") + path);
  assert.equal(
    seen[0][1],
    (name === "openai" ? "Bearer " : "") + "fixture-only",
  );
  assert.ok(seen[0][2].includes("[EMAIL_1]"));
  assert.ok(!seen[0][2].includes(email));
  assert.ok(!(out + err).includes(secret) && !err.includes(email));
  assert.equal(out.includes(email), !failure);
  if (second) {
    assert.ok(
      err.includes(
        second === "blocked"
          ? "1 completed, 1 blocked, 0 failed."
          : "1 completed, 0 blocked, 1 failed.",
      ),
      err,
    );
    assert.match(err, /WARNING: Some requests were blocked or failed/);
    assert.doesNotMatch(err, /No completed requests/);
  } else {
    assert.ok(
      err.includes(failure ? "0 completed, 0 blocked, 1 failed." : check),
    );
    if (!failure) assert.doesNotMatch(err, /WARNING/);
  }
  const origin = out.split("\n")[0];
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  await assert.rejects(fetch(origin));
  assert.deepEqual(await readdir(home), []);
}
for (const row of fixtures)
  test(
    row[0] +
      ": child inherits loopback and token, fixture receives masked content, cleanup closes port",
    (t) => exercise(t, row),
  );
test("failed upstreams are counted separately", (t) =>
  exercise(t, fixtures[0], { failure: true }));
for (const second of ["blocked", "failed"]) {
  test(
    "one completed request and one " +
      second +
      " warn and return 4 unless the client failed",
    async (t) => {
      for (const childStatus of [0, 7])
        await exercise(t, fixtures[0], { second, childStatus });
    },
  );
}

test("refuse invalid commands, conflict settings, missing keys and credential arguments", () => {
  for (const [args, env, expected] of [
    [["claude", "-p"], keys, 1],
    [["codex"], {}, 2],
    [["codex", "--model"], keys, 1],
    [["codex", "--model", "--profile"], keys, 1],
    [["codex", "--model", secret], keys, 2],
    [["codex", "--sandbox", "read-only"], keys, 1],
    [["codex"], { ...keys, OPENAI_BASE_URL: "http://127.0.0.1:1" }, 2],
    [["openai", "node"], keys, 1],
    [["anthropic", ...programs, ""], {}, 2],
    [["gemini", ...programs, ""], { ...keys, GOOGLE_API_KEY: secret }, 2],
    [
      ["gemini", ...programs, ""],
      { ...keys, GOOGLE_GENAI_USE_VERTEXAI: "true" },
      2,
    ],
    [["claude"], { ...keys, CLAUDE_CODE_USE_BEDROCK: "1" }, 2],
    [
      ["anthropic", ...programs, ""],
      { ...keys, ANTHROPIC_AUTH_TOKEN: secret },
      2,
    ],
    [
      ["openai", ...programs, ""],
      { ...keys, OPENAI_BASE_URL: "http://127.0.0.1:1" },
      2,
    ],
    [
      ["openai", ...programs, ""],
      { ...keys, http_proxy: "http://127.0.0.1:1" },
      2,
    ],
    [["openai", ...programs, secret], keys, 2],
  ]) {
    const result = cli(["run", ...args], env);
    assert.equal(result.status, expected);
    assert.ok(!(result.stderr + result.stdout).includes(secret));
    assert.ok(!result.stderr.includes("completed"));
  }
});
test("startup failures and no traffic warn, nonzero client exit survives", () => {
  for (const [args, expected] of [
    [["--", "nonexistent-scrub-test-client"], 2],
    [[...programs, "process.exit(7)"], 7],
    [[...programs, "console.log('ok')"], 4],
  ]) {
    const result = cli(["run", "openai", ...args], keys);
    assert.equal(result.status, expected, result.stderr);
    assert.match(result.stderr, /WARNING: No completed requests/);
    assert.ok(!result.stderr.includes(secret));
  }
});
test("blocked requests never reach a provider", () => {
  const r = cli(
    [
      "run",
      "openai",
      ...programs,
      `
    fetch(process.env.OPENAI_BASE_URL + "/responses", {
      method:"POST", headers:{"content-type":"application/json", authorization:"Bearer "+process.env.OPENAI_API_KEY},
      body:"{"
    }).then(r=>console.log(r.status))
  `,
    ],
    keys,
  );
  assert.equal(r.stdout.trim(), "400");
  assert.equal(r.status, 4);
  assert.match(r.stderr, /0 completed, 1 blocked, 0 failed/);
});
test(
  "SIGTERM terminates the client and closes the ephemeral listener",
  { timeout: 8000, skip: process.platform === "win32" },
  async () => {
    const child = spawn(
      process.execPath,
      [
        "cli/scrub.js",
        "run",
        "openai",
        ...programs,
        "console.log(process.env.OPENAI_BASE_URL); setInterval(()=>{},1000)",
      ],
      { env: { ...clean, ...keys }, timeout: 6500 },
    );
    const done = new Promise((resolve) => child.once("close", resolve));
    const url = await new Promise((resolve) =>
      child.stdout.once("data", (b) => resolve(b.toString().trim())),
    );
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    child.kill("SIGTERM");
    assert.equal(await done, 143);
    await assert.rejects(fetch(url));
  },
);

test(
  "Codex gets a blank temporary workspace, a local provider and no parent credentials",
  { skip: process.platform === "win32" },
  async (t) => {
    const bin = await mkdtemp(resolve(tmpdir(), "scrub-launcher-"));
    t.after(() => rm(bin, { recursive: true, force: true }));
    await writeFile(
      resolve(bin, "codex"),
      `#!/usr/bin/env node
const {existsSync,realpathSync} = require("node:fs")
const {join}=require("node:path")
const assert=require("node:assert/strict")
const env=process.env, args=process.argv.slice(2)
assert.equal(args[0],"exec")
assert.equal(args.at(-1),"-")
assert.equal(args[args.indexOf("--model")+1],"gpt-4.1")
assert.equal(args[args.indexOf("--sandbox")+1],"read-only")
assert.ok(args.includes("--ephemeral") && args.includes("--ignore-user-config"))
assert.ok(args.includes("model_providers.scrub.supports_websockets=false"))
assert.ok(args.includes("features.shell_tool=false"))
assert.ok(args.includes("model_provider=\\"scrub\\""))
assert.ok(args.find(value=>value.startsWith('model_providers.scrub.base_url="http://127.0.0.1:')))
assert.equal(env.CODEX_HOME,join(env.HOME,".codex"))
assert.ok(existsSync(env.CODEX_HOME))
assert.equal(process.cwd(),realpathSync(join(env.TMPDIR,"work")))
assert.ok(env.OPENAI_API_KEY.length>=32)
assert.ok(!JSON.stringify([env,args]).includes("synthetic-key-"))
assert.ok(!env.CODEX_API_KEY && !env.OTHER && !env.OPENAI_BASE_URL)
console.log("isolated")
`,
      { mode: 0o700 },
    );
    const result = cli(["run", "codex", "--model", "gpt-4.1"], {
      ...keys,
      PATH: bin + ":" + process.env.PATH,
      TMPDIR: bin,
      CODEX_API_KEY: secret + "C",
      OTHER: "parent",
    });
    assert.equal(result.stdout.trim(), "isolated", result.stderr);
    assert.equal(result.status, 4);
    assert.deepEqual(await readdir(bin), ["codex"]);
  },
);
