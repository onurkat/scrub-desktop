import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { providers, startProxy } from "./proxy.js";

const usage = `Usage: scrub run openai|anthropic|gemini -- PROGRAM [ARGS...]
       scrub run claude
       scrub run codex [--model MODEL]
Set OPENAI_API_KEY, ANTHROPIC_API_KEY or GEMINI_API_KEY for the chosen provider.
Use a trusted client that reads its key and base URL from the environment.
Claude Code needs ANTHROPIC_API_KEY and accepts one text prompt on stdin.
Codex needs OPENAI_API_KEY and accepts one text prompt on stdin.
Run scrub doctor first for an offline check.
`;
const conflicts = {
  openai:
    /^(?:OPENAI_(?:API_BASE|API_TYPE|BASE_URL|ADMIN_KEY|ORG_ID|PROJECT_ID)|AZURE_OPENAI_.+)$/,
  anthropic:
    /^(?:ANTHROPIC_(?:BASE_URL|AUTH_TOKEN|PROFILE|CUSTOM_HEADERS|.*_BASE_URL)|CLAUDE_CODE_(?:USE_.+|OAUTH_TOKEN.*|PROVIDER_MANAGED_BY_HOST))$/,
  gemini:
    /^(?:GOOGLE_(?:API_KEY|GENAI_USE_.+|GEMINI_BASE_URL|VERTEX_BASE_URL|APPLICATION_CREDENTIALS)|GEMINI_BASE_URL)$/,
};
const unsafe =
  /^(?:(?:HTTP|HTTPS|ALL)_PROXY|NODE_(?:DEBUG|OPTIONS|USE_ENV_PROXY))$/;
const privateName =
  /^(?:OPENAI|AZURE_OPENAI|ANTHROPIC|GEMINI|GOOGLE|CLAUDE|CODEX|SCRUB|OTEL)_/i;
const write = (line) => process.stderr.write(line + "\n");

function knownKeys(source) {
  return Object.entries(source)
    .filter(
      ([name, value]) =>
        value && privateName.test(name) && /(?:KEY|TOKEN|SECRET)$/i.test(name),
    )
    .map(([, value]) => value);
}

export function clientEnv(provider, url, token, source) {
  const { base, env } = providers[provider];
  const keys = knownKeys(source);
  const clean = Object.fromEntries(
    Object.entries(source).filter(
      ([name, value]) =>
        !privateName.test(name) &&
        !keys.some((secret) => value.includes(secret)),
    ),
  );
  clean[base] = url + (provider === "openai" ? "/v1" : "");
  clean[env] = token;
  return clean;
}

function launch(program, args, env, singlePrompt, cwd) {
  return new Promise((resolve) => {
    const ask = singlePrompt && process.stdin.isTTY;
    const child = spawn(program, args, {
      shell: false,
      cwd,
      env,
      stdio: ask ? ["pipe", "inherit", "inherit"] : "inherit",
    });
    let timer, stopped, lines;
    const handlers = new Map();
    function stop(signal) {
      if (stopped) return;
      stopped = signal;
      lines?.close();
      child.kill(signal);
      timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      timer.unref();
    }
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const handler = () => stop(name);
      handlers.set(name, handler);
      process.on(name, handler);
    }
    if (ask) {
      child.stdin.on("error", () => stop("SIGTERM"));
      child.once("spawn", () => {
        if (stopped) return;
        lines = createInterface({
          input: process.stdin,
          output: process.stderr,
        });
        lines.on("SIGINT", () => stop("SIGINT"));
        lines.once("close", () => child.stdin.end());
        lines.question("Prompt (one line): ", (line) => {
          child.stdin.write(line + "\n");
          lines.close();
        });
      });
    }
    child.once("error", () => {
      write("Cannot launch the client. Check the executable and PATH.");
    });
    child.once("close", (code, signal) => {
      lines?.close();
      clearTimeout(timer);
      for (const [name, handler] of handlers) process.off(name, handler);
      if (stopped || signal)
        return resolve(128 + constants.signals[stopped || signal]);
      resolve(code >= 0 && code !== null ? code : 2);
    });
  });
}

async function codexPrompt(env, model) {
  // A fresh project and profile keep user credentials, local MCP servers and
  // project instructions out of a one-shot prompt. Never persist user config.
  const root = await mkdtemp(join(tmpdir(), "scrub-codex-"));
  try {
    const home = join(root, "home");
    const cwd = join(root, "work");
    await mkdir(home);
    await mkdir(cwd);
    const isolated = {
      ...Object.fromEntries(
        Object.entries(env).filter(([name]) =>
          /^(?:PATH|SystemRoot|WINDIR|PATHEXT|LANG|LC_ALL)$/i.test(name),
        ),
      ),
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, ".codex"),
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      OPENAI_API_KEY: env.OPENAI_API_KEY,
    };
    await mkdir(isolated.CODEX_HOME);
    const options = [
      'model_provider="scrub"',
      'model_providers.scrub.name="Scrub"',
      'model_providers.scrub.base_url="' + env.OPENAI_BASE_URL + '"',
      'model_providers.scrub.wire_api="responses"',
      'model_providers.scrub.env_key="OPENAI_API_KEY"',
      "model_providers.scrub.supports_websockets=false",
      "model_providers.scrub.request_max_retries=0",
      "model_providers.scrub.stream_max_retries=0",
      'web_search="disabled"',
      "features.shell_tool=false",
    ];
    return await launch(
      "codex",
      [
        "exec",
        "--sandbox",
        "read-only",
        "--ignore-user-config",
        "--skip-git-repo-check",
        "--ephemeral",
        ...options.flatMap((setting) => ["-c", setting]),
        ...(model ? ["--model", model] : []),
        "-",
      ],
      isolated,
      true,
      cwd,
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Tests can supply only a loopback receiver. No CLI option changes the upstream.
export async function runMain(args, { upstream } = {}) {
  const [selected, separator, program, ...params] = args;
  const claude = selected === "claude";
  const codex = selected === "codex";
  const provider = claude ? "anthropic" : codex ? "openai" : selected;
  if (
    !Object.hasOwn(providers, provider) ||
    (codex
      ? !(
          args.length === 1 ||
          (args.length === 3 &&
            separator === "--model" &&
            /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(program))
        )
      : claude
        ? args.length !== 1
        : separator !== "--" || !program || program.startsWith("-"))
  ) {
    process.stderr.write(usage);
    return args.length === 1 && ["-h", "--help"].includes(selected) ? 0 : 1;
  }
  const { env } = providers[provider];
  if (!process.env[env]) {
    write("Set " + env + " in the parent environment. No client was started.");
    return 2;
  }
  const blocked = Object.entries(process.env).some(
    ([name, value]) =>
      value &&
      (unsafe.test(name.toUpperCase()) ||
        conflicts[provider].test(name.toUpperCase())),
  );
  if (
    blocked ||
    process.execArgv.includes("--use-env-proxy") ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
  ) {
    write(
      "Conflicting proxy, provider, debug or runtime settings. Use a clean environment. No client was started.",
    );
    return 2;
  }
  const keys = knownKeys(process.env);
  if (args.some((arg) => keys.some((key) => arg.includes(key)))) {
    write("Never put credentials in arguments. No client was started.");
    return 2;
  }
  let proxy, code;
  try {
    const token = randomBytes(32).toString("base64url");
    proxy = await startProxy({
      provider,
      port: 0,
      token,
      upstream,
      codexOnly: codex,
    });
    const childEnv = clientEnv(provider, proxy.url, token, process.env);
    write(
      "Scrub " +
        provider +
        ": only supported requests routed through this session are checked.",
    );
    if (claude) {
      childEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
      write(
        "Claude Code: one API-key prompt. Tools, user hooks and project context are off.",
      );
    }
    if (codex) {
      write(
        "Codex: one API-key prompt in a temporary project. Only text is forwarded. Tools are off.",
      );
      code = await codexPrompt(childEnv, program);
    } else
      code = await launch(
        claude ? "claude" : program,
        claude
          ? [
              "--bare",
              "-p",
              "--no-session-persistence",
              "--strict-mcp-config",
              "--tools",
              "",
              "--setting-sources",
              "",
            ]
          : params,
        childEnv,
        claude,
      );
  } catch {
    write(
      "Cannot start Scrub or its client. Check the provider key and loopback access.",
    );
    return 2;
  } finally {
    if (proxy) {
      await closeServer(proxy.server);
      const { completed, blocked, failed } = proxy.counts;
      write(
        `Scrub: ${completed} completed, ${blocked} blocked, ${failed} failed.`,
      );
      if (!completed)
        write("WARNING: No completed requests. Protection is unverified.");
      else if (blocked || failed)
        write(
          "WARNING: Some requests were blocked or failed. Check the results before continuing.",
        );
    }
  }
  const { completed, blocked: rejected, failed } = proxy.counts;
  return code || (completed && !rejected && !failed ? 0 : 4);
}

export async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
