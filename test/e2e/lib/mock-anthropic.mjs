// Anthropic Messages API 흉내. 프롬프트의 [[scenario:이름]] 표시로 정해진 응답 순서를 재생한다.
import http from "node:http";
import { listen, readBody } from "./common.mjs";

const tag = (m) => {
  const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content ?? [];
  for (const b of blocks) if (b.type === "text") { const hit = /\[\[scenario:([\w-]+)\]\]/.exec(b.text); if (hit) return hit[1]; }
};
// 마지막 시나리오 표시 이후 assistant 응답 수 = 지금 재생할 단계
export function locate(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const name = messages[i].role === "user" && tag(messages[i]);
    if (name) return { name, step: messages.slice(i).filter((m) => m.role === "assistant").length };
  }
  return { name: null, step: 0 };
}

export async function startMockAnthropic(scenarios, onRequest = () => {}) {
  let n = 0; const attempts = new Map();
  const server = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    const path = new URL(req.url, "http://x").pathname;
    if (req.method !== "POST" || path !== "/v1/messages") {
      onRequest({ other: `${req.method} ${path}` });
      return void res.writeHead(path.endsWith("count_tokens") ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(path.endsWith("count_tokens") ? { input_tokens: 10 } : { type: "error", error: { type: "not_found_error", message: "mock" } }));
    }
    const body = JSON.parse(raw.toString("utf8"));
    const at = locate(body.messages);
    const key = `${at.name}:${at.step}`;
    const attempt = (attempts.get(key) ?? 0) + 1; attempts.set(key, attempt);
    const requestId = `req_mock${String(++n).padStart(4, "0")}`;
    let step = at.name ? scenarios[at.name]?.[at.step] ?? { text: "done" } : { text: "ok" };
    if (typeof step === "function") step = step(attempt, body);
    onRequest({ requestId, model: body.model, ...at, attempt, status: step.status ?? 200, tools: body.tools?.map((t) => t.name), traceparent: req.headers.traceparent, clientRequestId: req.headers["x-client-request-id"], sessionHeader: req.headers["x-claude-code-session-id"], metadata: body.metadata }, raw.toString("utf8"));
    const headers = { "request-id": requestId };
    if (step.status) return void res.writeHead(step.status, { ...headers, "content-type": "application/json", ...(step.headers ?? {}) }).end(JSON.stringify({ type: "error", error: { type: step.type ?? "api_error", message: step.message ?? "mock error" }, request_id: requestId }));

    const content = [];
    if (step.text) content.push({ type: "text", text: step.text });
    for (const [i, t] of (step.tools ?? []).entries()) content.push({ type: "tool_use", id: `toolu_mock_${n}_${i}`, name: t.name, input: t.input });
    const usage = { input_tokens: 100 + n, cache_creation_input_tokens: 20, cache_read_input_tokens: 1000, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 0 } };
    const stop = step.tools?.length ? "tool_use" : "end_turn";
    if (!body.stream) return void res.writeHead(200, { ...headers, "content-type": "application/json" }).end(JSON.stringify({ id: `msg_mock${n}`, type: "message", role: "assistant", model: body.model, content, stop_reason: stop, stop_sequence: null, usage: { ...usage, output_tokens: 7 } }));
    res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    send("message_start", { message: { id: `msg_mock${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
    if (step.stallMs) { send("content_block_start", { index: 0, content_block: { type: "text", text: "" } }); send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "..." } }); await new Promise((r) => { const t = setTimeout(r, step.stallMs); res.on("close", () => { clearTimeout(t); r(); }); }); return void res.end(); }
    content.forEach((block, index) => {
      send("content_block_start", { index, content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } });
      send("content_block_delta", { index, delta: block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
      send("content_block_stop", { index });
    });
    send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 7 } });
    send("message_stop", {});
    res.end();
  });
  return { port: await listen(server), close: () => server.close() };
}
