import { credentialField } from "../engine/dictionary.js";
import { scrubText } from "../engine/scrub.js";
import { placeholderPattern } from "../engine/restore.js";

// Keep protocol fields separate from user text. A new provider feature needs
// a parser here before any request containing it can leave this process.
function requireValue(ok) {
  if (!ok) throw Error("Unsupported request");
}
function fields(value, allowed) {
  requireValue(value && typeof value === "object" && !Array.isArray(value));
  const names = allowed.split(" ");
  requireValue(Object.keys(value).every((k) => names.includes(k)));
}
function list(value) {
  requireValue(Array.isArray(value));
  return value;
}
const control = /^[A-Za-z0-9_.:-]{1,160}$/;
const binary =
  /^(?:attachment|file|fileid|filedata|fileuri|image|imageurl|inlinedata|audio|video|blob|base64|bytes|mimetype|thoughtsignature|document)s?$/i;
const binaryText =
  /data:[^,\s]{0,128};base64,|(?:^|\s)[A-Za-z0-9+/]{512,}={0,2}(?:\s|$)/i;

// Codex supplies machine identifiers and executable tool declarations even
// for a single text prompt. Rebuild the request from the text messages only.
// Never generalize this adapter to requests with remote history or tool calls.
function codexText(request) {
  fields(
    request,
    "model stream input tools tool_choice parallel_tool_calls reasoning store stream_options include prompt_cache_key text client_metadata",
  );
  const meta = request.client_metadata;
  fields(
    meta,
    "x-codex-window-id turn_id thread_id root_turn_id x-codex-installation-id session_id x-codex-turn-metadata mcp_attribution originator",
  );
  requireValue(
    typeof meta["x-codex-turn-metadata"] === "string" &&
      typeof meta.session_id === "string" &&
      typeof request.prompt_cache_key === "string" &&
      request.store === false &&
      request.stream === true &&
      request.tool_choice === "auto" &&
      typeof request.parallel_tool_calls === "boolean" &&
      list(request.include).every((v) => v === "reasoning.encrypted_content"),
  );
  fields(request.reasoning, "summary effort context");
  const { summary, effort, context } = request.reasoning;
  requireValue(
    [undefined, "auto", "concise", "detailed"].includes(summary) &&
      [
        undefined,
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ].includes(effort) &&
      [undefined, "all_turns"].includes(context),
  );
  if ("text" in request) {
    fields(request.text, "verbosity");
    requireValue(["low", "medium", "high"].includes(request.text.verbosity));
  }
  if ("stream_options" in request) {
    fields(request.stream_options, "reasoning_summary_delivery");
    requireValue(
      request.stream_options.reasoning_summary_delivery === "sequential_cutoff",
    );
  }
  // No declaration or schema is copied, including nested namespaces.
  function declarations(tools) {
    for (const tool of list(tools))
      requireValue(["namespace", "function", "web_search"].includes(tool.type));
  }
  if ("tools" in request) declarations(request.tools);
  const input = [];
  for (const item of list(request.input)) {
    requireValue(typeof item.id === "string");
    if (item.type === "additional_tools") {
      fields(item, "type id role tools");
      requireValue(item.role === "developer");
      declarations(item.tools);
      continue;
    }
    fields(
      item,
      "type id role content internal_chat_message_metadata_passthrough",
    );
    requireValue(
      item.type === "message" &&
        ["developer", "user", "assistant", "system"].includes(item.role),
    );
    input.push({ type: "message", role: item.role, content: item.content });
  }
  requireValue(input.some((m) => m.role === "user"));
  return { model: request.model, input, stream: true, store: false };
}

export function maskRequest(kind, body, dictionary) {
  const codex = kind === "responses" && Object.hasOwn(body, "client_metadata");
  if (codex) body = codexText(body);
  // Reserve labels in *all* messages before assigning any new labels. Without
  // this, a label in later history can acquire the value from the first turn.
  const occupied = new Map();
  for (const [token] of JSON.stringify(body).matchAll(placeholderPattern)) {
    const [category, index] = token.slice(1, -1).split("_");
    requireValue(Number.isSafeInteger(+index) && +index < 1000000000000);
    occupied.set(category, Math.max(occupied.get(category) || 0, +index));
  }
  const reserved = [...occupied]
    .map(([c, n]) => "[" + c + "_" + n + "]\n")
    .join("");
  let mapping,
    budget = 4096;
  const mask = (value, key = "") => {
    requireValue(
      typeof value === "string" && !binaryText.test(value) && --budget >= 0,
    );
    const prefix = reserved + (key ? key + ": " : "");
    // JSON already supplies an exact field boundary, including embedded spaces.
    const credential = credentialField(key || "");
    const manual = credential && value ? [{ start: prefix.length, end: prefix.length + value.length, category: "SECRET" }] : [];
    const result = scrubText(prefix + value, { dictionary, mapping, manual });
    if (manual.length) requireValue(/^\[SECRET_\d+\]$/.test(result.output.slice(prefix.length)));
    requireValue(
      !result.report.review.length && result.output.startsWith(prefix),
    );
    mapping = result.mapping;
    requireValue(Object.keys(mapping.placeholders).length <= 2048);
    return result.output.slice(prefix.length);
  };
  function id(s) {
    requireValue(typeof s === "string" && control.test(s) && mask(s) === s);
  }
  function structured(value, depth = 0, key = "") {
    requireValue(depth <= 18 && --budget >= 0);
    if (typeof value === "string") return mask(value, key);
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") {
      requireValue(
        Number.isFinite(value) && mask(String(value), key) === String(value),
      );
      return value;
    }
    if (Array.isArray(value))
      return value.map((v) => structured(v, depth + 1, key));
    for (const [k, v] of Object.entries(value)) {
      requireValue(
        !binary.test(k.replaceAll("_", "")) &&
          !["__proto__", "constructor", "prototype"].includes(k),
      );
      id(k);
      value[k] = structured(v, depth + 1, k);
    }
    return value;
  }
  function toolString(s, mustBeJson = false) {
    requireValue(typeof s === "string");
    if (
      mustBeJson ||
      /^\s*(?:\{|\[\s*(?:"|\{|\[|\d|true|false|null|\]))/.test(s)
    ) {
      const value = JSON.parse(s);
      requireValue(value && typeof value === "object");
      return JSON.stringify(structured(value));
    }
    return mask(s);
  }
  function parts(content, tool = false) {
    if (typeof content === "string")
      return tool ? toolString(content) : mask(content);
    for (const part of list(content)) {
      if (kind === "anthropic" && part.cache_control) {
        fields(part.cache_control, "type ttl");
        requireValue(
          part.cache_control.type === "ephemeral" &&
            [undefined, "5m", "1h"].includes(part.cache_control.ttl),
        );
        // Removing cache breakpoints prevents explicit caching of context.
        delete part.cache_control;
      }
      if (kind === "gemini" && part.functionResponse) {
        fields(part, "functionResponse");
        const response = part.functionResponse;
        fields(response, "name id response");
        id(response.name);
        if ("id" in response) id(response.id);
        response.response = structured(response.response);
      } else if (kind === "gemini" && part.functionCall) {
        fields(part, "functionCall");
        const call = part.functionCall;
        fields(call, "name id args");
        id(call.name);
        if ("id" in call) id(call.id);
        call.args = structured(call.args);
      } else if (kind === "gemini") {
        fields(part, "text");
        part.text = mask(part.text);
      } else if (kind === "anthropic" && !tool && part.type === "tool_result") {
        fields(part, "type tool_use_id content is_error");
        id(part.tool_use_id);
        if ("is_error" in part)
          requireValue(typeof part.is_error === "boolean");
        part.content = parts(part.content, true);
      } else if (kind === "anthropic" && !tool && part.type === "tool_use") {
        fields(part, "type id name input");
        id(part.id);
        id(part.name);
        part.input = structured(part.input);
      } else {
        fields(part, "type text");
        requireValue(
          part.type === "text" ||
            (kind === "responses" &&
              ["input_text", "output_text"].includes(part.type)),
        );
        part.text = tool ? toolString(part.text) : mask(part.text);
      }
    }
    // Never forward a value detectable only after joining adjacent text
    // parts. There is no unambiguous way to spread its label across them.
    const fragments = content
      .filter((p) => typeof p.text === "string")
      .map((p) => p.text);
    if (fragments.length > 1) {
      const joined = fragments.join("");
      requireValue(mask(joined) === joined);
    }
    return content;
  }
  function message(m) {
    if (kind === "gemini") {
      fields(m, "role parts");
      if ("role" in m)
        requireValue(["user", "model", "system", "function"].includes(m.role));
      parts(list(m.parts));
      return;
    }
    if (kind === "responses" && m.type === "function_call_output") {
      fields(m, "type call_id output");
      id(m.call_id);
      m.output = parts(m.output, true);
      return;
    }
    if (kind === "responses" && m.type === "function_call") {
      fields(m, "type call_id name arguments");
      id(m.call_id);
      id(m.name);
      m.arguments = toolString(m.arguments, true);
      return;
    }
    if (kind === "anthropic" && m.output_config) {
      fields(m.output_config, "effort");
      structured(m.output_config);
      fields(m, "role content output_config");
    } else
      fields(
        m,
        kind === "chat"
          ? "role content name tool_calls tool_call_id"
          : "role content type",
      );
    if ("type" in m) requireValue(m.type === "message");
    requireValue(
      ["system", "developer", "assistant", "user", "tool"].includes(m.role),
    );
    if ("name" in m) id(m.name);
    if ("tool_call_id" in m) id(m.tool_call_id);
    if (m.tool_calls != null)
      for (const c of list(m.tool_calls)) {
        fields(c, "id type function");
        requireValue(c.type === "function");
        id(c.id);
        fields(c.function, "name arguments");
        id(c.function.name);
        c.function.arguments = toolString(c.function.arguments, true);
      }
    if (m.content != null || !m.tool_calls?.length)
      m.content = parts(m.content, m.role === "tool");
  }
  const options = {
    chat: "model messages max_tokens max_completion_tokens n temperature top_p frequency_penalty presence_penalty seed stop tools tool_choice stream stream_options store",
    responses:
      "model input instructions max_output_tokens temperature top_p tools tool_choice stream store",
    anthropic:
      "model messages system max_tokens temperature top_p top_k stop_sequences tools tool_choice stream thinking output_config context_management metadata",
    gemini: "contents systemInstruction generationConfig tools",
  };
  fields(body, options[kind]);
  for (const [k, v] of Object.entries(body)) {
    if (k === "model") id(v);
    else if (k === "stream" || k === "store")
      requireValue(typeof v === "boolean");
    else if (k === "messages" || k === "contents") list(v).forEach(message);
    else if (k === "input") {
      if (typeof v === "string") body.input = mask(v);
      else list(v).forEach(message);
    } else if (k === "instructions") body[k] = mask(v);
    else if (k === "system") body[k] = parts(v);
    else if (k === "metadata") {
      // Never forward the client device, user and session identifiers.
      fields(v, "user_id");
      delete body.metadata;
    } else if (
      k === "thinking" ||
      k === "output_config" ||
      k === "context_management"
    ) {
      fields(
        v,
        {
          thinking: "type display budget_tokens",
          output_config: "effort",
          context_management: "edits",
        }[k],
      );
      structured(v);
    } else if (k === "systemInstruction") message(v);
    else if (k === "tools") {
      for (const t of list(v)) {
        if (kind === "anthropic") {
          fields(t, "name input_schema description defer_loading");
          id(t.name);
          if ("defer_loading" in t)
            requireValue(typeof t.defer_loading === "boolean");
          if ("description" in t)
            requireValue(typeof t.description === "string");
          // Only this root schema dialect is known. All nested properties
          // still pass through structured(), including schema descriptions.
          const schema = t.input_schema;
          const dialect = schema?.$schema;
          if (dialect !== undefined) {
            requireValue(
              dialect === "https://json-schema.org/draft/2020-12/schema",
            );
            delete schema.$schema;
          }
          structured(t);
          if (dialect !== undefined) schema.$schema = dialect;
          continue;
        } else if (kind === "gemini") fields(t, "functionDeclarations");
        else requireValue(t.type === "function");
        structured(t);
      }
    } else if (k === "generationConfig") {
      fields(
        v,
        "temperature topP topK maxOutputTokens candidateCount stopSequences responseMimeType",
      );
      structured(v);
    } else if (
      ["tool_choice", "stop", "stop_sequences", "stream_options"].includes(k)
    )
      body[k] = structured(v);
    else requireValue(Number.isFinite(v) && Math.abs(v) <= 10000000);
  }
  if (kind !== "gemini") requireValue("model" in body);
  const input = body.input ?? body.messages ?? body.contents;
  requireValue(
    typeof input === "string" || (Array.isArray(input) && input.length),
  );
  // A local mapping ends with the request. Disable provider-side storage on
  // these routes and refuse server-side history by excluding its identifiers.
  if (kind === "chat" || kind === "responses") body.store = false;
  return { body, mapping, codex };
}
