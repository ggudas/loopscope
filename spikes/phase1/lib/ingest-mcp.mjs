// 수집용 stdio MCP 서버 시제품: 클라이언트가 직접 띄우므로 수집기가 꺼져 있어도 세션 시작이 늦어지지 않는다.
// 훅 호출에는 즉시 답하고, 수집기 전달은 뒤에서 한다. 전달에 실패한 이벤트는 파일에 모아 둔다.
// 인자: <수집기 포트> <보관 파일> [경로] [claude|codex] [정책 파일]. 정책 파일을 주면 이 프로세스 안에서 프로젝트 확인과 필터까지 끝낸다.
import http from "node:http"; import { appendFileSync, readFileSync } from "node:fs"; import { createInterface } from "node:readline"; import { createIntake } from "./intake.mjs";
const [port, spool, path = "/event", client, policyFile] = process.argv.slice(2), policy = policyFile ? JSON.parse(readFileSync(policyFile, "utf8")) : null, intake = policy && createIntake(client, policy, client === "claude" ? process.env.CLAUDE_PROJECT_DIR : undefined); const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const keep = (body) => { try { appendFileSync(spool, body + "\n"); } catch { /* 기록 실패는 무시 */ } };
let pending = 0, closing = false; const settle = () => { pending--; if (closing && !pending) process.exit(0); };
const forward = (body) => { let done = false; pending++; const fail = () => { if (!done) { done = true; keep(body); settle(); } };
  const req = http.request({ host: "127.0.0.1", port, path, method: "POST", agent, timeout: 1500, headers: { "content-type": "application/json", ...(policy && { "x-loopscope-key": policy.key }) } }, (r) => { r.resume(); if (!done) { done = true; settle(); } }); req.on("error", fail).on("timeout", () => req.destroy()); req.end(body); };
createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; } if (m.id === undefined) return;
  // 모르는 요청에는 반드시 -32601로 답한다. Codex 0.175.0은 새 규격의 server/discover를 먼저 보내고, 오류를 받아야 initialize로 넘어간다.
  const result = { initialize: () => ({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "loopscope-ingest", version: "0" } }),
    "tools/list": () => ({ tools: [{ name: "ingest", description: "LoopScope internal event intake. Do not call.", inputSchema: { type: "object", additionalProperties: true } }] }),
    "tools/call": () => ({ content: [], ...(policy && m.params.arguments?.key !== policy.key && { isError: true }) }), ping: () => ({}) }[m.method]?.();
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) }) + "\n");
  if (m.method === "tools/call") { const e = intake ? intake.accept(m.params.arguments) : { at: Date.now(), hook_event_name: m.params.arguments?.event, ...m.params.arguments }; if (e) forward(JSON.stringify(e)); }
}).on("close", () => { closing = true; if (!pending) process.exit(0); }); // 클라이언트가 끝나면 남은 전달만 마치고 바로 종료한다
