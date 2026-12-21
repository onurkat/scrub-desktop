import { placeholderPattern } from "../engine/restore.js";

// Only restore visible assistant text. Never put originals into executable
// tool calls, protocol fields, provider errors or response headers.
export function restoreReply(kind, source, mapping, stream, codex = false) {
  let limit = 8 * 1024 * 1024;
  function expand(text) {
    return text.replace(placeholderPattern, (p) => {
      const s = mapping?.placeholders[p]?.value ?? p;
      limit -= Buffer.byteLength(s);
      if (limit < 0) throw Error("Expanded response too large");
      return s;
    });
  }
  function text(o, k) {
    if (typeof o?.[k] === "string") o[k] = expand(o[k]);
  }
  function reply(data) {
    if (!data || typeof data !== "object" || Array.isArray(data) || data.error)
      throw Error("Invalid response");
    if (kind === "chat") {
      if (!Array.isArray(data.choices)) throw Error("Expected choices");
      for (const c of data.choices) text(c.message, "content");
    } else if (kind === "responses") {
      if (!Array.isArray(data.output) && typeof data.output_text !== "string")
        throw Error("Expected output");
      text(data, "output_text");
      for (const item of data.output ?? [])
        if (item.type === "message")
          for (const p of item.content ?? [])
            if (p.type === "output_text") text(p, "text");
    } else if (kind === "anthropic") {
      if (!Array.isArray(data.content)) throw Error("Expected content");
      for (const p of data.content) if (p.type === "text") text(p, "text");
    } else {
      if (!Array.isArray(data.candidates) && !data.promptFeedback)
        throw Error("Expected candidates");
      for (const c of data.candidates ?? [])
        for (const p of c.content?.parts ?? []) if (!p.thought) text(p, "text");
    }
    return data;
  }
  if (!stream) return JSON.stringify(reply(JSON.parse(source)));

  // Buffer bounded SSE to completion. Group text deltas per choice or block
  // so a label split across UTF-8 chunks or multiple events still resolves.
  const frames = [],
    groups = new Map();
  let complete = false, hasPayload = false;
  function append(id, obj, key) {
    if (typeof obj?.[key] !== "string") return;
    if (obj[key]) hasPayload = true;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({ obj, key });
  }
  for (const frame of source.replace(/\r\n?/g, "\n").split(/\n\n+/)) {
    const lines = frame.split("\n");
    const payload = lines
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!payload) continue;
    if (frames.length >= 32768 || complete)
      throw Error("Invalid event sequence");
    if (kind === "chat" && payload.trim() === "[DONE]") {
      frames.push({ done: true });
      complete = true;
      continue;
    }
    const data = JSON.parse(payload);
    const event = lines
      .find((l) => l.startsWith("event:"))
      ?.slice(6)
      .trim();
    if (
      data.error ||
      ["error", "response.failed", "response.incomplete"].includes(data.type) ||
      event === "error" ||
      (event && !/^[\w.-]+$/.test(event))
    )
      throw Error("Upstream stream error");
    if (codex) {
      // The text adapter never advertises tools. Reject unsolicited calls
      // before releasing any part of a buffered stream to the local CLI.
      if (
        (event && event !== data.type) ||
        !/^response\.(?:created|queued|in_progress|completed|output_item\.(?:added|done)|content_part\.(?:added|done)|output_text\.(?:delta|done|annotation\.added)|reasoning(?:_summary)?_(?:part|text)\.(?:added|delta|done))$/.test(
          data.type,
        )
      )
        throw Error("Unsupported Codex event");
      const items = data.response?.output ?? [];
      if (
        ![...items, ...(data.item ? [data.item] : [])].every((item) =>
          ["message", "reasoning"].includes(item.type),
        )
      )
        throw Error("Unexpected Codex call");
    }
    frames.push({ event, data });
    if (kind === "chat") {
      for (const c of data.choices ?? []) {
        if (c.delta?.tool_calls?.length || c.delta?.function_call) hasPayload = true;
        append(c.index ?? 0, c.delta, "content");
      }
    } else if (kind === "anthropic") {
      if (
        data.type === "content_block_delta" &&
        data.delta?.type === "text_delta"
      )
        append(data.index, data.delta, "text");
      if (
        data.type === "content_block_start" &&
        data.content_block?.type === "text"
      )
        append(data.index, data.content_block, "text");
      if (data.type === "content_block_start" && data.content_block?.type === "tool_use") hasPayload = true;
      if (data.type === "message_stop") complete = true;
    } else if (kind === "responses") {
      if (data.type === "response.output_text.delta")
        append(
          JSON.stringify([data.output_index, data.content_index]),
          data,
          "delta",
        );
      if (data.type === "response.output_text.done") text(data, "text");
      if (
        data.type === "response.content_part.done" &&
        data.part?.type === "output_text"
      )
        text(data.part, "text");
      if (data.type === "response.output_item.done")
        reply({ output: [data.item] });
      if (data.type === "response.completed") {
        reply(data.response);
        if (data.response.output?.length || data.response.output_text) hasPayload = true;
        complete = true;
      }
    }
  }
  if (!complete || !hasPayload) throw Error("Incomplete event sequence");
  for (const group of groups.values()) {
    const combined = group.map(({ obj, key }) => obj[key]).join("");
    const restored = expand(combined);
    if (combined === restored) continue;
    // Keep event order and sequence numbers. Emit the combined text once.
    for (const { obj, key } of group) obj[key] = "";
    const { obj, key } = group.at(-1);
    obj[key] = restored;
  }
  return frames
    .map(({ done, event, data }) =>
      done
        ? "data: [DONE]\n\n"
        : (event ? "event: " + event + "\n" : "") +
          "data: " +
          JSON.stringify(data) +
          "\n\n",
    )
    .join("");
}
