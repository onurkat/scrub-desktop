import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { providers, startProxy } from "./proxy.js";
import { clientEnv, closeServer } from "./run.js";

const address = "doctor@example.org";
const label = "[EMAIL_1]";
const messages = [{ role: "user", content: address }];
const routes = [
  [
    "openai",
    "/responses",
    { model: "gpt-4.1", input: address },
    { output_text: label },
  ],
  [
    "openai",
    "/chat/completions",
    { model: "gpt-4.1", messages },
    { choices: [{ message: { content: label } }] },
  ],
  [
    "anthropic",
    "/v1/messages",
    { model: "claude-sonnet-4-6", max_tokens: 32, messages },
    { content: [{ type: "text", text: label }] },
  ],
  ...["v1", "v1beta"].map((version) => [
    "gemini",
    "/" + version + "/models/gemini-2.5-flash:generateContent",
    { contents: [{ role: "user", parts: [{ text: address }] }] },
    { candidates: [{ content: { parts: [{ text: label }] } }] },
  ]),
];

async function probe([provider, path, input, reply]) {
  const { header, base, env } = providers[provider];
  const prefix = provider === "openai" ? "Bearer " : "";
  const route = (provider === "openai" ? "/v1" : "") + path;
  const token = randomBytes(32).toString("base64url");
  let received = 0,
    proxy;
  const fixture = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (
        req.url !== route ||
        req.headers[header] !== prefix + "fixture-only" ||
        body.includes(token) ||
        body.includes(address) ||
        !body.includes(label)
      )
        throw Error();
      received++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    } catch {
      res.writeHead(400).end();
    }
  });
  try {
    await new Promise((resolve, reject) =>
      fixture.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const upstream = "http://127.0.0.1:" + fixture.address().port;
    proxy = await startProxy({
      provider,
      token,
      port: 0,
      dictionary: [],
      upstream,
      timeoutMs: 4000,
    });
    const client = clientEnv(provider, proxy.url, token, {});
    const url = client[base] + path;
    if (url !== proxy.url + route) throw Error();
    async function send(body) {
      return fetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: {
          "content-type": "application/json",
          [header]: prefix + client[env],
        },
        body: JSON.stringify(body),
      });
    }
    const good = await send(input);
    if (
      good.status !== 200 ||
      JSON.stringify(await good.json()) !==
        JSON.stringify(reply).replace(label, address)
    )
      throw Error();
    const rejected = await send({ ...input, file: "fixture" });
    await rejected.text();
    if (
      rejected.status !== 422 ||
      received !== 1 ||
      proxy.counts.completed !== 1 ||
      proxy.counts.blocked !== 1
    )
      throw Error();
    console.log(
      "PASS " +
        provider +
        " " +
        route +
        " (masked, restored, unsupported input blocked)",
    );
  } finally {
    if (proxy) await closeServer(proxy.server);
    await closeServer(fixture);
  }
}

export async function doctorMain(args) {
  if (args.length) {
    process.stderr.write(
      "Usage: scrub doctor\nOffline test with synthetic data. No provider key needed.\n",
    );
    return args.length === 1 && ["-h", "--help"].includes(args[0]) ? 0 : 1;
  }
  if (
    process.env.NODE_USE_ENV_PROXY ||
    process.env.NODE_OPTIONS?.includes("--use-env-proxy") ||
    process.execArgv.includes("--use-env-proxy")
  ) {
    process.stderr.write(
      "Disable the Node environment proxy before this offline check.\n",
    );
    return 2;
  }
  let success = 0;
  for (const route of routes) {
    try {
      await probe(route);
      success++;
    } catch {
      process.stderr.write(
        "FAIL " +
          route[0] +
          " " +
          route[1] +
          ". Check local loopback access.\n",
      );
    }
  }
  if (success !== routes.length) return 2;
  console.log("PASS 3/3 providers, 5/5 routes. Local fixtures only.");
  return 0;
}
