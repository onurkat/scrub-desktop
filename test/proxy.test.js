import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { spawnSync } from "node:child_process";
import { startProxy } from "../cli/proxy.js";

const token = "local-test-token-not-a-real-secret-001";
const email = "scrub-canary@example.com";
const other = "different@example.org";
const local = "127.0.0.1";
const chat = "/v1/chat/completions";
const responses = "/v1/responses";
const messages = "/v1/messages";
const gemini = "/v1beta/models/gemini-2.5-flash:generateContent";
const user = (content) => ({ role: "user", content });
const bot = (content) => ({
  choices: [{ message: { role: "assistant", content } }],
});
const chatInput = (content) => ({
  model: "gpt-4o-mini",
  messages: [user(content)],
});
const incoming = {
  openai: "authorization",
  anthropic: "x-api-key",
  gemini: "x-goog-api-key",
};
async function setup(t, provider, reply, options = {}) {
  const seen = [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push({ body, headers: req.headers, path: req.url });
    if (typeof reply === "function") return reply(res, body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) =>
    receiver.once("error", reject).listen(0, local, resolve),
  );
  const upstream = "http://" + local + ":" + receiver.address().port;
  t.after(() => receiver.close());
  const { server, url } = await startProxy({
    provider,
    token,
    upstream,
    dictionary: [],
    port: 0,
    ...options,
  });
  t.after(() => server.close());
  const headers = {
    [incoming[provider]]: provider === "openai" ? "Bearer " + token : token,
    "content-type": "application/json",
    "x-arbitrary": "must-not-forward",
  };
  const send = async (path, data, custom = {}) => {
    const res = await fetch(url + path, {
      method: "POST",
      headers: { ...headers, ...custom },
      body: typeof data === "string" ? data : JSON.stringify(data),
    });
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  return { seen, url, send, headers, server };
}

const fixtures = [
  [
    "openai",
    chat,
    {
      model: "gpt-4.1",
      messages: [
        { role: "system", content: email },
        user([
          { type: "text", text: email },
          { type: "text", text: other },
        ]),
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "search",
                arguments: JSON.stringify({ contact: email }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: JSON.stringify({ contact: other }),
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "search",
            description: email,
            parameters: {
              type: "object",
              properties: { contact: { type: "string" } },
            },
          },
        },
      ],
    },
    bot("[EMAIL_2] [EMAIL_1] [EMAIL_3]"),
  ],
  [
    "openai",
    responses,
    {
      model: "gpt-4.1",
      instructions: email,
      input: [
        { role: "developer", content: [{ type: "input_text", text: other }] },
        {
          type: "function_call",
          name: "lookup",
          call_id: "call_1",
          arguments: JSON.stringify({ contact: email }),
        },
        { type: "function_call_output", call_id: "call_1", output: other },
      ],
    },
    {
      output: [
        {
          type: "message",
          content: [
            { type: "output_text", text: "[EMAIL_2] [EMAIL_1] [EMAIL_3]" },
          ],
        },
      ],
    },
  ],
  [
    "anthropic",
    messages,
    {
      model: "claude-sonnet-4-6",
      max_tokens: 128,
      system: [{ type: "text", text: email }],
      messages: [
        user([{ type: "text", text: other }]),
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "lookup",
              id: "req_1",
              input: { contact: other },
            },
          ],
        },
        user([
          {
            type: "tool_result",
            tool_use_id: "req_1",
            content: [{ type: "text", text: email }],
          },
        ]),
      ],
    },
    { content: [{ type: "text", text: "[EMAIL_2] [EMAIL_1] [EMAIL_3]" }] },
  ],
  [
    "gemini",
    gemini,
    {
      systemInstruction: { parts: [{ text: email }] },
      contents: [
        { role: "user", parts: [{ text: email }, { text: other }] },
        {
          role: "model",
          parts: [
            { functionCall: { name: "lookup", args: { contact: email } } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "lookup",
                response: { contact: other },
              },
            },
          ],
        },
      ],
    },
    {
      candidates: [
        { content: { parts: [{ text: "[EMAIL_2] [EMAIL_1] [EMAIL_3]" }] } },
      ],
    },
  ],
];
for (const [provider, path, body, reply] of fixtures) {
  test(
    provider + " " + path + " masks nested data and restores visible replies",
    async (t) => {
      const { seen, send } = await setup(t, provider, reply);
      const r = await send(path, body);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.ok(r.text.includes(other + " " + email + " [EMAIL_3]"));
      assert.equal(seen.length, 1);
      const data = JSON.stringify(seen[0]);
      assert.ok(!data.includes(email) && !data.includes(other));
      assert.ok(data.includes("[EMAIL_1]") && data.includes("[EMAIL_2]"));
      assert.ok(!data.includes(token) && !data.includes("must-not-forward"));
      assert.equal(seen[0].path, path);
      assert.equal(
        seen[0].headers[incoming[provider]],
        provider === "openai" ? "Bearer fixture-only" : "fixture-only",
      );
      if (provider === "openai") assert.equal(seen[0].body.store, false);
    },
  );
}
test("per-request dictionary, cross-message label reservation, simultaneous requests and tools", async (t) => {
  const { send, seen } = await setup(
    t,
    "openai",
    {
      choices: [
        {
          message: {
            content: "[EMAIL_1] [EMAIL_2] [ORG_1]",
            tool_calls: [{ function: { arguments: "[EMAIL_2]" } }],
          },
        },
      ],
    },
    { dictionary: [{ term: "Canary", category: "ORG", aliases: ["LARK-42"] }] },
  );
  const requests = [email, other].map((s) =>
    send(chat, {
      model: "fixture",
      messages: [user(s + " LARK-42"), user("[EMAIL_1]")],
    }),
  );
  const [a, b] = await Promise.all(requests);
  for (const [r, s] of [
    [a, email],
    [b, other],
  ]) {
    const msg = JSON.parse(r.text).choices[0].message;
    assert.equal(msg.content, "[EMAIL_1] " + s + " Canary");
    assert.equal(msg.tool_calls[0].function.arguments, "[EMAIL_2]");
  }
  assert.ok(!JSON.stringify(seen).includes("LARK-42"));
});
test("browser origins, host, authentication, route, malformed and unsupported bodies stop locally", async (t) => {
  const { send, seen, url, headers } = await setup(t, "openai", bot("ok"));
  const standard = chatInput(email);
  for (const [path, body, extra, status] of [
    [chat, standard, { origin: "https://example.com" }, 403],
    [chat, standard, { authorization: "wrong" }, 401],
    [chat, standard, { "content-type": "text/plain" }, 415],
    [chat, standard, { "content-encoding": "gzip" }, 415],
    [messages, standard, {}, 404],
    [chat + "?query=example", standard, {}, 404],
    ["/v1/files", standard, {}, 404],
    [chat, "{", {}, 400],
    [chat, "x".repeat(512 * 1024 + 1), {}, 413],
    [chat, { ...standard, metadata: { note: email } }, {}, 422],
    [
      chat,
      chatInput([
        { type: "image_url", image_url: { url: "https://example.com/image" } },
      ]),
      {},
      422,
    ],
    [chat, chatInput("data:image/png;base64,AAAA"), {}, 422],
    [chat, chatInput("-----BEGIN PRIVATE KEY----- TEST"), {}, 422],
    [chat, chatInput(token), {}, 422],
    [
      responses,
      {
        model: "fixture",
        input: [user([{ type: "input_file", file_id: "file0" }])],
      },
      {},
      422,
    ],
    [
      responses,
      { model: "fixture", input: email, previous_response_id: "id" },
      {},
      422,
    ],
    [
      responses,
      {
        model: "fixture",
        input: [
          { type: "function_call", name: "f", call_id: "req", arguments: "{" },
        ],
      },
      {},
      422,
    ],
  ]) {
    const r = await send(path, body, extra);
    assert.equal(r.status, status, r.text);
    assert.ok(!r.text.includes(email) && !r.text.includes(token));
  }
  const code = await new Promise((resolve, reject) => {
    const client = request(
      url + chat,
      { method: "POST", headers: { ...headers, host: "example.com" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    client.on("error", reject);
    client.end(JSON.stringify(standard));
  });
  assert.equal(code, 403);
  assert.equal(seen.length, 0);
});
test("a complete upload one byte over the limit reliably receives 413", async (t) => {
  const { send, server, seen } = await setup(t, "openai", bot("ok"));
  const exact = JSON.stringify(chatInput(email)).padEnd(512 * 1024);
  assert.equal((await send(chat, exact)).status, 200);
  const finished = [];
  server.prependListener("request", (req, res) => {
    res.once("finish", () => finished.push(req.complete));
  });
  for (let i = 0; i < 16; i++) {
    const response = await send(chat, exact + " ");
    assert.equal(response.status, 413);
    assert.deepEqual(JSON.parse(response.text), {
      error: { message: "Request too large." },
    });
  }
  assert.deepEqual(finished, Array(16).fill(true));
  assert.equal(seen.length, 1);
});
test(
  "oversized chunked and stalled uploads receive a bounded 413 response",
  { timeout: 3500 },
  async (t) => {
    const { url, headers, seen } = await setup(t, "openai", bot("ok"));
    const limit = 512 * 1024;
    for (const { length, finish } of [
      { length: limit + 1 },
      { length: 2 ** 32 },
      { finish: true },
      { finish: false },
    ]) {
      const options = { method: "POST", headers: { ...headers } };
      if (length) options.headers["content-length"] = String(length);
      const response = await new Promise((resolve, reject) => {
        const client = request(url + chat, options, (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("error", reject);
          res.on("end", () => resolve({ status: res.statusCode, text }));
        });
        t.after(() => client.destroy());
        client.on("error", reject);
        // An upload can stall after its headers or after an oversized chunk.
        if (length) client.flushHeaders();
        else {
          client.write(Buffer.alloc(limit + 1));
          if (finish) client.end();
        }
      });
      assert.equal(response.status, 413);
      assert.deepEqual(JSON.parse(response.text), {
        error: { message: "Request too large." },
      });
    }
    assert.equal(seen.length, 0);
  },
);
for (const [provider, path, bad] of [
  [
    "anthropic",
    messages,
    {
      model: "fixture",
      max_tokens: 20,
      messages: [user([{ type: "document", source: { data: "AAAA" } }])],
    },
  ],
  [
    "gemini",
    gemini,
    { contents: [{ parts: [{ inlineData: { data: "AAAA" } }] }] },
  ],
  [
    "gemini",
    gemini,
    {
      contents: [
        {
          parts: [
            {
              functionResponse: {
                name: "result",
                response: { fileData: "AAAA" },
              },
            },
          ],
        },
      ],
    },
  ],
])
  test(
    provider + " rejects file content " + JSON.stringify(bad).slice(-45),
    async (t) => {
      const { send, seen } = await setup(t, provider, {});
      assert.equal((await send(path, bad)).status, 422);
      assert.equal(seen.length, 0);
    },
  );
for (const [provider, path, body, deltas] of [
  [
    "openai",
    chat,
    chatInput(email),
    [
      { choices: [{ index: 0, delta: { content: "Merhaba [EMA" } }] },
      { choices: [{ index: 0, delta: { content: "IL_1]" } }] },
      "[DONE]",
    ],
  ],
  [
    "openai",
    responses,
    { model: "fixture", input: email },
    [
      {
        type: "response.output_text.delta",
        delta: "Merhaba [EMA",
        output_index: 0,
        content_index: 0,
      },
      {
        type: "response.output_text.delta",
        delta: "IL_1]",
        output_index: 0,
        content_index: 0,
      },
      { type: "response.completed", response: { output: [] } },
    ],
  ],
  [
    "anthropic",
    messages,
    { model: "fixture", max_tokens: 128, messages: [user(email)] },
    [
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Merhaba [EMA" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "IL_1]" },
      },
      { type: "message_stop" },
    ],
  ],
])
  test(path + " SSE restores labels split over events", async (t) => {
    const { send, seen } = await setup(t, provider, (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const obj of deltas) {
        const data = typeof obj === "string" ? obj : JSON.stringify(obj);
        res.write("data: " + data.slice(0, 7));
        res.write(data.slice(7) + "\r\n\r\n");
      }
      res.end();
    });
    const r = await send(path, { ...body, stream: true });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.text.includes("Merhaba " + email));
    assert.ok(!r.text.includes("[EMA"));
    assert.ok(!JSON.stringify(seen).includes(email));
  });

test("split email text and unreviewable attachments stay local", async (t) => {
  const { send, seen } = await setup(t, "openai", bot("ok"));
  const split = chatInput([
    { type: "text", text: "agent@" },
    { type: "text", text: "example.org" },
  ]);
  assert.equal((await send(chat, split)).status, 422);
  assert.equal(
    (await send(chat, chatInput("-----BEGIN PRIVATE KEY----- pending"))).status,
    422,
  );
  assert.equal(seen.length, 0);
});
test("minimal Claude Code text shape strips client identifiers and forwards only recognized options", async (t) => {
  const { seen, send } = await setup(t, "anthropic", {
    content: [{ type: "text", text: "[EMAIL_1]" }],
  });
  const body = {
    model: "claude-sonnet-4-6",
    system: [
      { type: "text", text: email, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "Hi" }],
        output_config: { effort: "high" },
      },
    ],
    max_tokens: 128,
    metadata: { user_id: "never-send-me" },
    thinking: { type: "adaptive", display: "omitted" },
    context_management: { edits: [] },
    output_config: { effort: "high" },
  };
  const path = messages + "?beta=true";
  assert.equal(
    (await send(path, body, { "anthropic-beta": "unknown-feature" })).status,
    422,
  );
  const reply = await send(path, body, {
    "anthropic-beta": "claude-code-20250219",
  });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(seen.length, 1);
  assert.ok(reply.text.includes(email));
  const outbound = JSON.stringify(seen);
  assert.ok(
    !outbound.includes(email) &&
      !outbound.includes("never-send-me") &&
      !outbound.includes("cache_control"),
  );
  assert.equal(seen[0].headers["anthropic-beta"], "claude-code-20250219");
});
test("upstream errors do not disclose content or follow redirects", async (t) => {
  for (const [mode, status] of [
    ["error", 502],
    ["redirect", 502],
    ["timeout", 504],
    ["broken_stream", 502],
    ["bad_json", 502],
  ]) {
    const { send, seen } = await setup(
      t,
      "openai",
      (res) => {
        if (mode === "timeout") return;
        if (mode === "redirect")
          return res.writeHead(307, { location: "/elsewhere" }).end();
        if (mode === "broken_stream")
          return res
            .writeHead(200, { "content-type": "text/event-stream" })
            .end('data: {"choices":[]}\n\n');
        res.writeHead(mode === "error" ? 401 : 200, {
          "content-type": "application/json",
        });
        res.end(email);
      },
      { timeoutMs: mode === "timeout" ? 100 : 10000 },
    );
    const r = await send(chat, {
      ...chatInput(email),
      stream: mode === "broken_stream",
    });
    assert.equal(r.status, status, mode);
    assert.ok(!r.text.includes(email));
    assert.equal(seen.length, 1);
  }
});
test("the CLI refuses invalid credentials and destinations without displaying keys", async () => {
  const env = { SCRUB_PROXY_TOKEN: token, OPENAI_API_KEY: token };
  for (const args of [
    ["openai"],
    ["openai", "--port", "999999"],
    ["openai", "--upstream", "http://example.com"],
    ["bad"],
  ]) {
    const r = spawnSync(process.execPath, ["cli/scrub.js", "proxy", ...args], {
      env,
      encoding: "utf8",
    });
    assert.ok(r.status === 1 || r.status === 2);
    assert.ok(!r.stderr.includes(token));
  }
  await assert.rejects(
    startProxy({
      provider: "openai",
      token,
      port: 0,
      upstream: "http://example.com",
    }),
  );
  await assert.rejects(
    startProxy({
      provider: "openai",
      token: "short",
      port: 0,
      upstream: "http://127.0.0.1:5666",
    }),
  );
});

const codexRequest = () => ({
  model: "gpt-4.1",
  stream: true,
  input: [
    {
      type: "additional_tools",
      id: "local-1",
      role: "developer",
      tools: [
        {
          type: "namespace",
          name: "functions",
          tools: [{ type: "custom", name: "local", description: other }],
        },
      ],
    },
    {
      type: "message",
      id: "local-2",
      role: "developer",
      content: [{ type: "input_text", text: email }],
      internal_chat_message_metadata_passthrough: { trace: other },
    },
    {
      type: "message",
      id: "local-3",
      role: "user",
      content: [{ type: "input_text", text: "Email " + email }],
    },
  ],
  tools: [{ type: "web_search", external_web_access: false }],
  parallel_tool_calls: true,
  tool_choice: "auto",
  include: ["reasoning.encrypted_content"],
  reasoning: { effort: "low", context: "all_turns" },
  stream_options: { reasoning_summary_delivery: "sequential_cutoff" },
  text: { verbosity: "low" },
  store: false,
  client_metadata: { "x-codex-turn-metadata": other, session_id: "local" },
  prompt_cache_key: "local-id",
});
function codexEvents(res, item) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const frame of [
    { type: "response.output_item.added", item },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { output: [item] } },
  ])
    res.write("data: " + JSON.stringify(frame) + "\n\n");
  res.end();
}
test("Codex sends only checked text, with no tools, IDs, cache key or client metadata", async (t) => {
  const { send, seen } = await setup(t, "openai", (res) =>
    codexEvents(res, {
      type: "message",
      content: [{ type: "output_text", text: "[EMAIL_1]" }],
    }),
  );
  const reply = await send(responses, codexRequest());
  assert.equal(reply.status, 200, reply.text);
  assert.ok(reply.text.includes(email));
  assert.equal(seen.length, 1);
  const body = seen[0].body;
  assert.deepEqual(body, {
    model: "gpt-4.1",
    stream: true,
    store: false,
    input: [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "[EMAIL_1]" }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Email [EMAIL_1]" }],
      },
    ],
  });
});
test("Codex refuses unsupported messages and unsolicited tool responses", async (t) => {
  const { send, seen } = await setup(
    t,
    "openai",
    (res) =>
      codexEvents(res, { type: "function_call", arguments: "[EMAIL_1]" }),
    { codexOnly: true },
  );
  for (const patch of [
    { previous_response_id: "remote" },
    {
      input: [
        {
          type: "message",
          role: "user",
          id: "local",
          content: [{ type: "input_image", image_url: email }],
        },
      ],
    },
    { input: [{ type: "reasoning", encrypted_content: "opaque" }] },
    { tools: [{ type: "unknown" }] },
    { client_metadata: { new_field: email } },
    { reasoning: { effort: email } },
    { input: email },
    { stream: false },
  ])
    assert.equal(
      (await send(responses, { ...codexRequest(), ...patch })).status,
      422,
    );
  assert.equal(
    (await send(responses, { model: "gpt-4.1", input: email })).status,
    422,
  );
  assert.equal((await send(chat, chatInput(email))).status, 422);
  assert.equal(seen.length, 0);
  const bad = await send(responses, codexRequest());
  assert.equal(seen.length, 1);
  assert.equal(bad.status, 502);
  assert.ok(!bad.text.includes(email));
});
test("Claude Read declarations admit only the exact draft URI and a boolean defer_loading", async (t) => {
  const { send, seen } = await setup(t, "anthropic", {
    content: [{ type: "text", text: "[EMAIL_1]" }],
  });
  const tool = {
    name: "Read",
    description: email,
    input_schema: {
      type: "object",
      $schema: "https://json-schema.org/draft/2020-12/schema",
      properties: { file_path: { type: "string", description: other } },
    },
  };
  const payload = (patch) => ({
    model: "fixture",
    messages: [user(email)],
    tools: [
      {
        name: "DeferredToolPlaceholder",
        defer_loading: true,
        input_schema: { type: "object" },
      },
      { ...tool, ...patch },
    ],
  });
  for (const patch of [
    { defer_loading: "true" },
    { input_schema: { $schema: "https://example.org/test" } },
    { input_schema: { properties: { $schema: email } } },
    { input_schema: { properties: { filedata: "unsafe" } } },
    {
      input_schema: {
        properties: {
          path: { description: "-----BEGIN PRIVATE KEY----- XXX" },
        },
      },
    },
  ])
    assert.equal((await send(messages, payload(patch))).status, 422);
  assert.equal(seen.length, 0);
  const result = await send(messages, payload({}));
  assert.equal(result.status, 200, result.text);
  assert.ok(result.text.includes(email));
  const wire = JSON.stringify(seen);
  assert.ok(!wire.includes(email) && !wire.includes(other));
  assert.equal(seen[0].body.tools[0].defer_loading, true);
  assert.equal(
    seen[0].body.tools[1].input_schema.$schema,
    tool.input_schema.$schema,
  );
});
test("Claude Code reachability check stays local and optional tool flags are dropped", async (t) => {
  const { url, send, seen } = await setup(t, "anthropic", {
    content: [{ type: "text", text: "ok" }],
  });
  const probe = await fetch(url + "/api/hello", { method: "HEAD" });
  assert.equal(probe.status, 204);
  assert.equal(
    (
      await fetch(url + "/api/hello", {
        method: "HEAD",
        headers: { origin: "https://example.org" },
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(url + "/api/hello?other", { method: "HEAD" })).status,
    405,
  );
  assert.equal((await fetch(url + messages, { method: "HEAD" })).status, 405);
  assert.equal((await send(messages, {})).status, 422);
  assert.equal(seen.length, 0);
  const headers = {
    "anthropic-beta":
      "claude-code-20250219,inline-tools-2026-09-15,advisor-tool-2026-03-01",
  };
  const reply = await send(
    messages,
    { model: "fixture", messages: [user(email)] },
    headers,
  );
  assert.equal(reply.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers["anthropic-beta"], "claude-code-20250219");
});
