// 데스크톱 앱과 같은 경로(codex app-server, JSON-RPC)로 턴을 실행한다. 사용법: node run-codex-app.mjs <codex-cli|codex-desktop> <tools|interrupt> [--intake]
// --intake: 원본 캡처 대신 권장 구성(mcp_tool 훅 → 수집용 stdio 서버)을 붙이고, 앱처럼 한 프로세스에서 대화 두 개를 함께 돌린다.
// 훅 신뢰는 격리된 CODEX_HOME 안에서만, 이 실험이 만든 훅에 대해서만 hooks/list의 해시로 승인한다.
import http from "node:http"; import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { BIN, LIB, RAW, cleanEnv, jsonl, listen, readBody, runDir, save, startOtlp, tidy } from "./lib/common.mjs"; import { codexInputs, mcpHooks } from "./lib/intake.mjs"; import { createFilter } from "./lib/filter.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";

const [binKey, scenario, option] = process.argv.slice(2), intake = option === "--intake";
const name = `${binKey}_app-${scenario}${intake ? "-intake" : ""}`; rmSync(join(RAW, "runs", name), { recursive: true, force: true }); const dir = runDir(name);
const mcp = (tool, input) => ({ type: "function_call", namespace: "mcp__probe", name: tool, arguments: JSON.stringify(input) });
const SCENARIOS = {
  tools: [{ tools: [mcp("ok", { note: "CANARY-ARG" })] }, { tools: [mcp("fail", { note: "CANARY-ARG" })] }, { text: "done" }],
  interrupt: [{ tools: [mcp("slow", { ms: 8000 })] }, { text: "done" }],
};
const EVENTS = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PreModelRequest", "PostModelRequest", "SubagentStart", "SubagentStop", "Stop", "Interrupt"];
const project = join(RAW, "projects", "CANARY-PATH"); mkdirSync(project, { recursive: true });
const home = join(RAW, "homes", name); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true });
const otlp = await startOtlp(dir), mock = await startMockOpenAI(SCENARIOS, (r) => jsonl(join(dir, "api.jsonl"), { at: Date.now(), ...r }));
const q = JSON.stringify, quote = (s) => `"${s}"`;
const command = `& ${quote(process.execPath)} ${quote(join(LIB, "capture-hook.mjs"))} ${quote(dir)}`;
const policy = { key: randomBytes(16).toString("hex"), secret: randomBytes(32).toString("hex"), projects: [{ root: project, alias: "alpha" }] }, got = [], live = new Map();
const collector = http.createServer(async (req, res) => { const e = JSON.parse((await readBody(req)).toString("utf8")); res.writeHead(204).end(); got.push(e); if (!live.has(req.socket)) { live.set(req.socket, new Set()); req.socket.on("close", () => { const mine = live.get(req.socket); live.delete(req.socket); for (const s of mine) if (![...live.values()].some((x) => x.has(s))) got.push({ kind: "session.closed", session: s }); }); } live.get(req.socket).add(e.session); }); collector.keepAliveTimeout = 0; const port = await listen(collector);
if (intake) writeFileSync(join(dir, "policy.json"), q(policy));
writeFileSync(join(home, "hooks.json"), JSON.stringify({ hooks: intake ? mcpHooks("loopscope_ingest", codexInputs(policy.key)) : Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [{ type: "command", command, timeout: /SessionEnd|Interrupt/.test(e) ? 3 : 20 }] }]])) }));
writeFileSync(join(home, "config.toml"), `model = "gpt-6.3-astra"
model_provider = "mock"
check_for_update_on_startup = false
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:${mock.port}/v1"
wire_api = "responses"
env_key = "MOCK_KEY"
[analytics]
enabled = false
[feedback]
enabled = false
[windows]
sandbox = "unelevated"
[otel]
exporter = { otlp-http = { endpoint = "http://127.0.0.1:${otlp.port}/v1/logs", protocol = "json" } }
[mcp_servers.probe]
command = ${q(process.execPath)}
args = [${q(join(LIB, "probe-mcp.mjs"))}, ${q(dir)}]
${intake ? `[mcp_servers.loopscope_ingest]\ncommand = ${q(process.execPath)}\nargs = [${[join(LIB, "ingest-mcp.mjs"), String(port), join(dir, "spool.jsonl"), "/event", "codex", join(dir, "policy.json")].map((a) => q(a)).join(", ")}]\n` : ""}`);
const child = spawn(BIN[binKey], ["app-server"], { cwd: project, env: cleanEnv({ CODEX_HOME: home, MOCK_KEY: "mock-key-not-real" }), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
let err = ""; child.stderr.on("data", (d) => (err += d));
let id = 0; const waiting = new Map(), seen = [];
const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
const call = (method, params) => new Promise((ok, no) => { const i = ++id; waiting.set(i, { ok, no }); send({ id: i, method, params }); });
const until = (test, ms = 20000) => new Promise((ok) => { const t = setTimeout(() => ok(null), ms); const k = setInterval(() => { const hit = seen.find(test); if (hit) { clearInterval(k); clearTimeout(t); ok(hit); } }, 50); });
createInterface({ input: child.stdout }).on("line", (line) => {
  const m = JSON.parse(line); jsonl(join(dir, "rpc.jsonl"), m);
  if (m.id !== undefined && !m.method) { const w = waiting.get(m.id); waiting.delete(m.id); return m.error ? w?.no(new Error(JSON.stringify(m.error))) : w?.ok(m.result); }
  if (m.id !== undefined) return send({ id: m.id, result: { decision: "decline" } }); // 승인 요청은 모두 거절
  seen.push(m);
});
const guard = setTimeout(() => { console.log("시간 초과"); child.kill(); process.exit(1); }, 50_000);
try {
  await call("initialize", { clientInfo: { name: "loopscope_lab", title: "LoopScope lab", version: "0.0.1" }, capabilities: { experimentalApi: true } });
  send({ method: "initialized" });
  const listed = (await call("hooks/list", { cwds: [project] })).data.flatMap((d) => d.hooks ?? []);
  console.log(`${name}: 훅 ${listed.length}개, 신뢰 상태 ${[...new Set(listed.map((h) => h.trustStatus))]}, 출처 ${[...new Set(listed.map((h) => h.source))]}`);
  await call("config/batchWrite", { edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert", value: Object.fromEntries(listed.map((h) => [h.key, { trusted_hash: h.currentHash }])) }], reloadUserConfig: true });
  const again = (await call("hooks/list", { cwds: [project] })).data.flatMap((d) => d.hooks ?? []);
  console.log("  승인 후:", [...new Set(again.map((h) => h.trustStatus))].join());
  await Promise.all((intake ? [1, 2] : [1]).map(async () => {
    const { thread } = await call("thread/start", { cwd: project, sandbox: "read-only", approvalPolicy: "on-request" });
    const { turn } = await call("turn/start", { threadId: thread.id, input: [{ type: "text", text: `[[scenario:${scenario}]] CANARY-PROMPT` }] });
    if (scenario === "interrupt") {
      await until((m) => m.method === "item/started" && m.params?.threadId === thread.id && /mcp/i.test(m.params?.item?.type ?? "")); await new Promise((r) => setTimeout(r, 1000));
      await call("turn/interrupt", { threadId: thread.id, turnId: turn.id });
    }
    const done = await until((m) => m.method === "turn/completed" && m.params?.threadId === thread.id, 30000); console.log("  turn/completed 상태:", done?.params?.turn?.status);
    await new Promise((r) => setTimeout(r, 1500));
    if (intake) { const s = createFilter({ secret: Buffer.from(policy.secret, "hex"), project: "alpha" }).id("s", thread.id); console.log("  받은 이벤트:", got.filter((e) => e.session === s).map((e) => e.kind + (e.outcome ? ":" + e.outcome : "")).join(" → ") || "없음"); }
  }));
} catch (e) { console.log("오류:", e.message.slice(0, 400)); }
child.stdin.end(); await Promise.race([new Promise((ok) => child.on("close", ok)), new Promise((r) => setTimeout(r, 6000))]); child.kill();
clearTimeout(guard); save(dir, "stderr.txt", err); save(dir, "meta.json", { binKey, scenario: `app-${scenario}` });
await new Promise((r) => setTimeout(r, 500)); if (intake) console.log(`  앱 종료 뒤 세션 종료 신호: ${got.filter((e) => e.kind === "session.closed").length}건, 원문이 섞인 이벤트: ${got.filter((e) => /CANARY/.test(q(e))).length}건`);
tidy(home); process.exit(0);
