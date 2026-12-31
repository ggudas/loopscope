// OpenAI Responses API 흉내. 입력에 있는 [[scenario:이름]] 표시로 정해진 응답 순서를 재생한다.
import http from "node:http";
import { listen, readBody } from "./common.mjs";

const textOf = (item) => typeof item.content === "string" ? item.content : (item.content ?? []).map((c) => c.text ?? "").join("\n");
export function locate(input) {
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i].type && input[i].type !== "message" && input[i].type !== "agent_message") continue;
    if (input[i].role && !["user", "developer"].includes(input[i].role)) continue;
    const hit = /\[\[scenario:([\w-]+)\]\]/.exec(textOf(input[i]));
    // 한 번의 모델 응답에 병렬 호출이 있어도 한 단계로 센다: 응답마다 붙이는 표식 메시지를 센다
    if (hit) return { name: hit[1], step: input.slice(i).filter((x) => x.type === "message" && x.role === "assistant" && /^step-/.test(textOf(x))).length };
  }
  // 새 버전은 하위 에이전트에게 준 글을 암호화해 보내므로 표시를 찾을 수 없다. 이때는 "*" 시나리오를 쓴다
  return { name: null, step: input.filter((x) => x.type === "message" && x.role === "assistant" && /^step-/.test(textOf(x))).length };
}

export async function startMockOpenAI(scenarios, onRequest = () => {}) {
  let n = 0; const attempts = new Map();
  const server = http.createServer(async (req, res) => {
    const raw = await readBody(req); const path = new URL(req.url, "http://x").pathname;
    if (req.method !== "POST" || !path.endsWith("/responses")) { onRequest({ other: `${req.method} ${path}` }); return void res.writeHead(404, { "content-type": "application/json" }).end('{"error":{"message":"mock"}}'); }
    const body = JSON.parse(raw.toString("utf8")); const at = locate(body.input ?? []);
    const key = `${at.name}:${at.step}`, attempt = (attempts.get(key) ?? 0) + 1; attempts.set(key, attempt);
    const requestId = `req_mock${String(++n).padStart(4, "0")}`;
    let step = scenarios[at.name ?? "*"]?.[at.step] ?? { text: at.name ? "done" : "ok" };
    if (typeof step === "function") step = step(attempt, body);
    onRequest({ requestId, model: body.model, ...at, attempt, status: step.status ?? 200, tools: body.tools, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !/authorization|cookie/.test(k))), clientMetadata: body.client_metadata }, raw.toString("utf8"));
    if (step.status) return void res.writeHead(step.status, { "content-type": "application/json", "x-request-id": requestId, ...(step.headers ?? {}) }).end(JSON.stringify({ error: { type: step.type ?? "server_error", code: step.code ?? null, message: step.message ?? "mock error" } }));
    res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": requestId });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const id = `resp_mock${n}`, input = step.input ?? 1200 + n;
    send("response.created", { response: { id } });
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    const items = [];
    const calls = step.tools ?? [];
    items.push({ type: "message", id: `msg_${n}`, role: "assistant", content: [{ type: "output_text", text: calls.length ? `step-${at.step}` : step.text ?? "done" }] });
    calls.forEach((c, i) => items.push({ id: `item_${n}_${i}`, call_id: `call_mock_${n}_${i}`, status: "completed", ...c }));
    items.forEach((item, output_index) => { send("response.output_item.added", { output_index, item }); send("response.output_item.done", { output_index, item }); });
    send("response.completed", { response: { id, status: "completed", usage: { input_tokens: input, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 25 }, total_tokens: input + 40 } } });
    res.end();
  });
  return { port: await listen(server), close: () => server.close() };
}
