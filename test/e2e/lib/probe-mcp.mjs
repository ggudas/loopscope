// 의존성 없는 시험용 MCP 서버. stdio와 HTTP 두 방식으로 같은 도구를 제공한다.
// 목적: 클라이언트가 tools/call에 어떤 식별자(_meta, 헤더, JSON-RPC id)를 실어 보내는지 기록한다. stdio 서버에는 배포할 계측 SDK도 넣는다.
import http from "node:http";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const text = (t) => ({ content: [{ type: "text", text: t }] });
const schema = (properties = {}) => ({ type: "object", properties, additionalProperties: false });
const TOOLS = {
  ok: { description: "Returns the note back.", inputSchema: schema({ note: { type: "string" } }), run: async (a) => text("CANARY-MCPOUT") },
  fail: { description: "Always returns an MCP tool error result (isError).", inputSchema: schema({ note: { type: "string" } }), run: async (a) => ({ ...text("CANARY-MCPERR"), isError: true }) },
  crash: { description: "Always returns a JSON-RPC protocol error.", inputSchema: schema({ note: { type: "string" } }), run: async (a) => { throw Object.assign(new Error("CANARY-RPCERR"), { code: -32000 }); } },
  slow: { description: "Waits for the given milliseconds, then returns.", inputSchema: schema({ ms: { type: "integer" } }), run: async (a) => { await new Promise((r) => setTimeout(r, a.ms ?? 500)); return text(`waited ${a.ms ?? 500}`); } },
};

export async function handle(msg, record, trace = (_, work) => work()) {
  if (msg.id === undefined) { record({ kind: "notification", method: msg.method, params: msg.params }); return null; }
  const startedAt = Date.now();
  const reply = (body) => ({ jsonrpc: "2.0", id: msg.id, ...body });
  try {
    if (msg.method === "initialize") {
      record({ kind: "initialize", clientInfo: msg.params?.clientInfo, protocolVersion: msg.params?.protocolVersion, capabilities: msg.params?.capabilities });
      return reply({ result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "probe", version: "0.0.1" } } });
    }
    if (msg.method === "tools/list") return reply({ result: { tools: Object.entries(TOOLS).map(([name, { run, ...t }]) => ({ name, ...t, annotations: { readOnlyHint: true } })) } });
    if (msg.method === "tools/call") {
      const { name, arguments: args = {}, _meta, ...rest } = msg.params;
      try { return reply({ result: await trace("request", () => trace(`probe.${name}`, () => TOOLS[name].run(args)), msg.params) }); }
      finally { record({ kind: "call", tool: name, rpcId: msg.id, args, meta: _meta ?? null, otherParams: Object.keys(rest), startedAt, endedAt: Date.now() }); }
    }
    if (msg.method === "ping") return reply({ result: {} });
    return reply({ error: { code: -32601, message: "Method not found" } });
  } catch (e) { return reply({ error: { code: e.code ?? -32603, message: e.message } }); }
}

// HTTP(Streamable HTTP) 방식: 요청 헤더에 traceparent가 실리는지 함께 기록한다.
export function createHttpMcp(record) {
  return http.createServer(async (req, res) => {
    if (req.method !== "POST") return void res.writeHead(405).end();
    const chunks = []; for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !/authorization|cookie/.test(k)));
    const out = await handle(msg, (r) => record({ transport: "http", headers, ...r }));
    if (!out) return void res.writeHead(202).end();
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "probe-session" }).end(JSON.stringify(out));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const file = join(process.argv[2], "mcp.jsonl");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(TRACE|CLAUDE|CODEX|OTEL)/.test(k)).map(([k, v]) => [k, /^TRACE|ENTRYPOINT$/.test(k) ? v : "(set)"]));
  const record = (r) => appendFileSync(file, JSON.stringify({ transport: "stdio", pid: process.pid, ...r }) + "\n");
  record({ kind: "spawn", env });
  process.env.LOOPSCOPE_HOME = process.argv[3]; const { trace } = await import("../../../dist/trace.js"); // 저장 폴더를 정해 준 뒤에 부른다. 사용자의 저장소에는 쓰지 않는다
  createInterface({ input: process.stdin }).on("line", async (line) => {
    if (!line.trim()) return;
    const out = await handle(JSON.parse(line), record, trace);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  });
}
