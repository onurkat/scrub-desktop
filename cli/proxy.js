import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { sharedDictionary } from "./store.js";
import { maskRequest } from "./proxy-request.js";
import { restoreReply } from "./proxy-response.js";

export const providers = {
  openai: {
    origin: "https://api.openai.com",
    base: "OPENAI_BASE_URL",
    env: "OPENAI_API_KEY",
    header: "authorization",
  },
  anthropic: {
    origin: "https://api.anthropic.com",
    base: "ANTHROPIC_BASE_URL",
    env: "ANTHROPIC_API_KEY",
    header: "x-api-key",
  },
  gemini: {
    origin: "https://generativelanguage.googleapis.com",
    base: "GOOGLE_GEMINI_BASE_URL",
    env: "GEMINI_API_KEY",
    header: "x-goog-api-key",
  },
};
const local = "127.0.0.1",
  inputLimit = 512 * 1024,
  outputLimit = 8 * 1024 * 1024;
function route(provider, path) {
  if (provider === "openai" && path === "/v1/chat/completions") return "chat";
  if (provider === "openai" && path === "/v1/responses") return "responses";
  if (
    provider === "anthropic" &&
    ["/v1/messages", "/v1/messages?beta=true"].includes(path)
  )
    return "anthropic";
  if (
    provider === "gemini" &&
    /^\/v1(?:beta)?\/models\/gemini-[a-z0-9.-]{1,80}:generateContent$/.test(
      path,
    )
  )
    return "gemini";
}
function credential(provider, key) {
  return provider === "openai" ? "Bearer " + key : key;
}
async function read(stream, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) throw new RangeError("Body too large");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(chunks),
  );
}

// Closing while a local client is still writing can replace the 413 with
// EPIPE. Discard small overruns without buffering or parsing rejected data.
function drainOverflow(req) {
  const length = Number(req.headers["content-length"]);
  const allowance = 64 * 1024;
  if (req.complete || req.destroyed || length > inputLimit + allowance) return;
  return new Promise((resolve) => {
    // A chunked request has already crossed inputLimit in read().
    let remaining = allowance;
    const timer = setTimeout(finish, 250);
    function discard(chunk) {
      remaining -= chunk.length;
      if (remaining <= 0) finish();
    }
    function finish() {
      clearTimeout(timer);
      req.off("data", discard).off("end", finish).off("close", finish);
      req.pause();
      resolve();
    }
    req.once("end", finish).once("close", finish);
    if (!length) req.on("data", discard);
    req.resume();
  });
}

export async function startProxy({
  provider,
  token,
  port = 8787,
  upstream,
  dictionary,
  timeoutMs = 90000,
  codexOnly = false,
}) {
  if (!Object.hasOwn(providers, provider)) throw Error("Unknown provider");
  const { origin, env, header } = providers[provider];
  // Programmatic loopback fixtures cannot receive real provider credentials.
  // No CLI flag, user header or environment setting can change the destination.
  if (
    upstream !== undefined &&
    (typeof upstream !== "string" ||
      !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(upstream) ||
      +upstream.split(":")[2] > 65535)
  )
    throw Error("Invalid test receiver");
  const key = upstream === undefined ? process.env[env] : "fixture-only";
  if (
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    typeof token !== "string" ||
    !/^[A-Za-z0-9._~-]{32,256}$/.test(token) ||
    !key ||
    !/^[!-~]+$/.test(key) ||
    key === token
  )
    throw Error("Invalid proxy settings");
  const expected = Buffer.from(credential(provider, token));
  const counts = { completed: 0, blocked: 0, failed: 0 };
  let host;
  const server = createServer(
    {
      headersTimeout: 5000,
      requestTimeout: 15000,
      connectionsCheckingInterval: 1000,
      keepAliveTimeout: 3000,
    },
    async (req, res) => {
      res.once("close", () => {
        if (res.statusCode === 204 && res.writableFinished) return;
        if (!res.writableFinished || res.statusCode >= 500) counts.failed++;
        else if (res.statusCode === 200) counts.completed++;
        else counts.blocked++;
      });
      function send(status, message) {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
          connection: "close",
        });
        res.end(JSON.stringify({ error: { message } }));
      }
      if (
        req.headers.host !== host ||
        req.headersDistinct.host?.length !== 1 ||
        "origin" in req.headers ||
        "sec-fetch-site" in req.headers
      )
        return send(403, "Only local CLI and SDK requests are allowed.");
      // Claude Code's empty, unauthenticated reachability check is local.
      // It must never reach the provider or count as a completed prompt.
      if (
        provider === "anthropic" &&
        req.method === "HEAD" &&
        req.url === "/api/hello" &&
        !req.headers["transfer-encoding"] &&
        !Number(req.headers["content-length"] ?? 0)
      ) {
        res.writeHead(204, {
          "cache-control": "no-store",
          connection: "close",
        });
        res.end();
        return;
      }
      if (req.method !== "POST") return send(405, "POST required.");
      const kind = route(provider, req.url);
      if (!kind) return send(404, "Unsupported provider route.");
      const auth = Buffer.from(req.headers[header] ?? "");
      if (
        req.headersDistinct[header]?.length !== 1 ||
        auth.length !== expected.length ||
        !timingSafeEqual(auth, expected)
      )
        return send(401, "Local proxy token required.");
      if (
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
          req.headers["content-type"] ?? "",
        ) ||
        req.headers["content-encoding"]
      )
        return send(415, "Only uncompressed JSON is supported.");
      if (Number(req.headers["content-length"]) > inputLimit) {
        await drainOverflow(req);
        return send(413, "Request too large.");
      }
      let parsed;
      try {
        parsed = JSON.parse(
          await read(req.iterator({ destroyOnReturn: false }), inputLimit),
        );
      } catch (error) {
        if (!(error instanceof RangeError)) return send(400, "Invalid JSON.");
        await drainOverflow(req);
        return send(413, "Request too large.");
      }
      let body, mapping, codex;
      try {
        ({ body, mapping, codex } = maskRequest(
          kind,
          parsed,
          dictionary ?? (await sharedDictionary()),
        ));
        if (codexOnly && !codex) throw Error("Expected Codex text request");
      } catch {
        return send(
          422,
          "Scrub could not check all content. Review the text, local dictionary and supported fields. Nothing was sent.",
        );
      }
      const wire = JSON.stringify(body);
      if (
        wire.includes(key) ||
        wire.includes(token) ||
        req.url.includes(token) ||
        req.url.includes(key)
      )
        return send(422, "Remove credentials from the message.");
      if (res.destroyed) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      res.on("close", () => controller.abort());
      try {
        const headers = {
          "content-type": "application/json",
          [header]: credential(provider, key),
        };
        if (kind === "anthropic") {
          headers["anthropic-version"] = "2023-06-01";
          const beta = req.headers["anthropic-beta"];
          if (beta) {
            const allowed = new Set([
              "claude-code-20250219",
              "interleaved-thinking-2025-05-14",
              "context-management-2025-06-27",
              "per-turn-control-2026-07-01",
              "mid-conversation-tool-changes-2026-07-01",
              "thinking-token-count-2026-05-13",
              "effort-2025-11-24",
            ]);
            // Claude Code requests these optional flags even for a Read-only
            // declaration. Do not enable new provider-side tool types.
            const features = beta
              .split(",")
              .map((v) => v.trim())
              .filter(
                (v) =>
                  ![
                    "inline-tools-2026-09-15",
                    "advisor-tool-2026-03-01",
                  ].includes(v),
              );
            if (!features.every((v) => allowed.has(v)))
              return send(422, "Unsupported Anthropic option.");
            if (features.length) headers["anthropic-beta"] = features.join(",");
          }
        }
        const response = await fetch((upstream ?? origin) + req.url, {
          method: "POST",
          headers,
          body: wire,
          redirect: "error",
          signal: controller.signal,
        });
        const mime = body.stream ? "text/event-stream" : "application/json";
        if (
          !response.ok ||
          response.headers
            .get("content-type")
            ?.split(";")[0]
            .trim()
            .toLowerCase() !== mime
        )
          return send(
            502,
            "Provider rejected the request or returned an unsupported reply.",
          );
        const source = await read(response.body, outputLimit);
        const reply = restoreReply(kind, source, mapping, body.stream, codex);
        if (
          Buffer.byteLength(reply) > outputLimit ||
          reply.includes(key) ||
          reply.includes(token)
        )
          throw Error();
        if (!res.destroyed) {
          res.writeHead(200, {
            "content-type": mime + "; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(reply);
        }
      } catch {
        return controller.signal.aborted
          ? send(504, "Provider timed out.")
          : send(502, "Unable to process provider response.");
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
  );
  server.maxConnections = 16;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, local, () => {
      host = local + ":" + server.address().port;
      resolve();
    });
  });
  return { server, counts, url: "http://" + host };
}

export async function proxyMain(args) {
  const [provider, flag, raw] = args;
  if (
    !Object.hasOwn(providers, provider) ||
    !(
      args.length === 1 ||
      (args.length === 3 &&
        flag === "--port" &&
        /^[1-9]\d{0,4}$/.test(raw) &&
        +raw <= 65535)
    )
  ) {
    process.stderr.write(
      "Usage: scrub proxy openai|anthropic|gemini [--port 8787]\nSet SCRUB_PROXY_TOKEN and the matching provider key in the server environment.\n",
    );
    return provider === "--help" ? 0 : 1;
  }
  try {
    const { url } = await startProxy({
      provider,
      token: process.env.SCRUB_PROXY_TOKEN,
      port: raw ? +raw : 8787,
    });
    process.stdout.write(
      "Scrub " +
        provider +
        " listening on " +
        url +
        ". Send only supported text requests. Press Ctrl+C to stop.\n",
    );
    return 0;
  } catch {
    process.stderr.write(
      "Cannot start Scrub. Check the port, SCRUB_PROXY_TOKEN (32 to 256 characters) and a separate " +
        providers[provider].env +
        ".\n",
    );
    return 2;
  }
}
