// 훅 방식별 지연·유실 비교. 사용법: node bench-hooks.mjs <claude-cli|claude-desktop|codex-cli|codex-desktop> [--n=10] [--rounds=1] [방식...]
// 모의 모델 API(응답 지연 0)로 MCP 도구를 n번 연속 호출하고, 첫 요청~마지막 요청 시간으로 호출 1회당 시간을 구한다.
import http from "node:http";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BIN, LIB, RAW, cleanEnv, listen, readBody, readJsonl, readOtlp, runDir, startOtlp, tidy } from "./lib/common.mjs";
import { startMockAnthropic } from "./lib/mock-anthropic.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";
import { createHttpMcp } from "./lib/probe-mcp.mjs"; import { claudeInputs, codexInputs, mcpHooks } from "./lib/intake.mjs";
const [bin, ...rest] = process.argv.slice(2); if (!BIN[bin]) { console.error(`실행 파일 경로 없음: ${bin} (환경변수 CLAUDE_DESKTOP / CODEX_DESKTOP 확인)`); process.exit(2); } const opt = (k, d) => Number(rest.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d);
const N = opt("n", 10), ROUNDS = opt("rounds", 1), claude = bin.startsWith("claude"), picked = rest.filter((a) => !a.startsWith("--"));
const ALL = claude ? ["none", "node", "node-async", "curl", "http", "mcp"] : ["none", "node", "node-async", "curl", "curl-async", "mcp"];
const VARIANTS = picked.length ? picked : ALL;
const EVENTS = claude ? ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "SubagentStart", "SubagentStop", "Stop", "StopFailure", "Interrupt", "SessionEnd"]
  : ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PreModelRequest", "PostModelRequest", "SubagentStart", "SubagentStop", "Stop", "Interrupt"];
const EXPECT = claude ? { SessionStart: 1, UserPromptSubmit: 1, PreToolUse: N, PostToolUse: N, PostToolBatch: N, Stop: 1, SessionEnd: 1 } : { SessionStart: 1, UserPromptSubmit: 1, PreModelRequest: N + 1, PostModelRequest: N + 1, PreToolUse: N, PostToolUse: N, Stop: 1, SessionEnd: 1 };
const KIND = { "session.started": "SessionStart", "turn.started": "UserPromptSubmit", "tool.started": "PreToolUse", "tool.finished": "PostToolUse", "tool.batch_closed": "PostToolBatch", "turn.ended": "Stop", "session.ended": "SessionEnd", "model.started": "PreModelRequest", "model.finished": "PostModelRequest" };
// mcp-intake: 최종 구조 그대로. 수집용 서버 안에서 키 확인, 프로젝트 확인, 필터까지 한다. 묶음 종료와 세션 종료 훅은 쓰지 않으므로 기대 목록에서 뺀다.
const expected = (v) => v === "mcp-intake" ? Object.fromEntries(Object.entries(EXPECT).filter(([e]) => !/^(PostToolBatch|SessionEnd)$/.test(e))) : EXPECT;
const CURL = "C:\\Windows\\System32\\curl.exe", q = (s) => `"${s}"`, DELAY = opt("delay", 0);
// 훅 입력에서 보낼 필드만 고른다. Codex는 이벤트에 없는 필드를 적으면 훅이 실패하므로 이벤트마다 다르게 적는다.
const TOOL = { call: "${tool_use_id}", tool: "${tool_name}" }, MODEL = { request: "${request_id}", attempt: "${attempt_number}" };
const FIELDS = (e) => ({ event: "${hook_event_name}", session: "${session_id}", ...(!claude && e !== "SessionStart" && { turn: "${turn_id}" }), ...(/^(Pre|Post)ToolUse/.test(e) && TOOL), ...(/ModelRequest$/.test(e) && MODEL), ...(e === "PostModelRequest" && { status: "${status}", usage: "${token_usage}" }) });

function handler(variant, event, port) {
  const timeout = !claude && /SessionEnd|Interrupt/.test(event) ? 3 : 10, bg = variant.endsWith("-async") ? { async: true } : {};
  const url = `http://127.0.0.1:${port}/hook`, curl = ["-s", "-m", "1", "-o", "NUL", "-H", "content-type: application/json", "--data-binary", "@-", url];
  if (variant.startsWith("node")) return claude ? { type: "command", command: process.execPath, args: [join(LIB, "post-hook.mjs"), "claude", String(port)], timeout, ...bg }
    : { type: "command", command: `& ${q(process.execPath)} ${q(join(LIB, "post-hook.mjs"))} codex ${port}`, timeout, ...bg };
  if (variant.startsWith("curl")) return claude ? { type: "command", command: CURL, args: curl, timeout, ...bg } : { type: "command", command: `& ${q(CURL)} ${curl.map((a) => `'${a}'`).join(" ")}`, timeout, ...bg };
  if (variant.startsWith("http")) return { type: "http", url, timeout };
  if (variant.startsWith("mcp")) return { type: "mcp_tool", server: "loopscope", tool: "ingest", timeout, input: FIELDS(event) };
}

const closedPort = async () => { const s = http.createServer(), p = await listen(s); await new Promise((r) => s.close(r)); return p; }; // 수집기가 꺼진 상황
async function once(variant, round) {
  const name = `bench_${bin}_${variant}${DELAY ? `_d${DELAY}` : ""}_${round}`; rmSync(join(RAW, "runs", name), { recursive: true, force: true }); const dir = runDir(name);
  const got = {}, seen = (e) => (got[e] = (got[e] ?? 0) + 1), api = [];
  const sink = http.createServer(async (req, res) => { const b = JSON.parse((await readBody(req)).toString("utf8") || "{}"); seen(b.hook_event_name ?? KIND[b.kind] ?? "?"); res.writeHead(204).end(); });
  const ingest = http.createServer(async (req, res) => { // 허용 필드만 받는 수집용 MCP 서버
    if (req.method !== "POST") return void res.writeHead(405).end();
    const m = JSON.parse((await readBody(req)).toString("utf8")); if (m.id === undefined) return void res.writeHead(202).end();
    let result = {}; if (m.method === "initialize") result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "loopscope", version: "0" } };
    if (m.method === "tools/list") result = { tools: [{ name: "ingest", description: "lab", inputSchema: { type: "object", additionalProperties: true } }] };
    if (m.method === "tools/call") { seen(m.params.arguments.event); appendFileSync(join(dir, "ingest.jsonl"), JSON.stringify(m.params.arguments) + "\n"); result = { content: [] }; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });
  const probe = createHttpMcp(() => {}), otlp = await startOtlp(dir), down = variant.endsWith("-down") ? await closedPort() : 0, sinkPort = await listen(sink), port = down || sinkPort, mcpPort = await listen(probe), openPort = await listen(ingest), inPort = down || openPort;
  const full = variant === "mcp-intake", stdio = full || variant.startsWith("mcp-stdio"), spool = join(dir, "spool.jsonl"), KEY = "0123456789abcdef0123456789abcdef", policyFile = join(dir, "policy.json"); let visible = null; // 수집용 도구가 모델에게 보이는가
  const step = claude ? { tools: [{ name: "mcp__probe__ok", input: { note: "x" } }] } : { tools: [{ type: "function_call", namespace: "mcp__probe", name: "ok", arguments: '{"note":"x"}' }] };
  const mock = await (claude ? startMockAnthropic : startMockOpenAI)({ bench: [...Array(N).fill({ ...step, delayMs: DELAY }), { text: "done", delayMs: DELAY }] }, (r) => { if (!r.requestId) return; api.push(performance.now()); visible = /ingest/.test(JSON.stringify(r.tools ?? [])); });
  const project = join(RAW, "projects", "bench"); mkdirSync(project, { recursive: true });
  if (full) writeFileSync(policyFile, JSON.stringify({ key: KEY, secret: "ab".repeat(32), projects: [{ root: project, alias: "bench" }] })); const ingestArgs = [join(LIB, "ingest-mcp.mjs"), String(port), spool, ...(full ? ["/event", claude ? "claude" : "codex", policyFile] : [])];
  const hooks = variant === "none" ? {} : full ? mcpHooks("loopscope", claude ? claudeInputs(KEY) : codexInputs(KEY)) : Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [handler(variant, e, port)] }]]));
  const endpoint = `http://127.0.0.1:${otlp.port}`; let args, env;
  if (claude) { // -deny: 권한 규칙으로 수집용 도구를 모델에게서 숨긴 경우
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks, ...((full || variant.endsWith("-deny")) && { permissions: { deny: ["mcp__loopscope"] } }) })); writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { probe: { type: "http", url: `http://127.0.0.1:${mcpPort}/mcp` }, ...(variant.startsWith("mcp") && { loopscope: stdio ? { type: "stdio", command: process.execPath, args: ingestArgs } : { type: "http", url: `http://127.0.0.1:${inPort}/mcp` } }) } }));
    env = cleanEnv({ CLAUDE_CONFIG_DIR: join(RAW, "claude-home"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: "mock-key-not-real", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_LOGS_EXPORT_INTERVAL: "500" });
    args = ["-p", "[[scenario:bench]] go", "--output-format", "stream-json", "--verbose", "--model", "claude-haiku-5-5", "--setting-sources", "", "--settings", join(dir, "settings.json"), "--mcp-config", join(dir, "mcp.json"), "--strict-mcp-config", "--no-session-persistence", "--allowedTools", "mcp__probe"];
  } else {
    const home = join(RAW, "homes", name); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }); writeFileSync(join(home, "hooks.json"), JSON.stringify({ hooks }));
    writeFileSync(join(home, "config.toml"), `model = "gpt-6.3-astra"\nmodel_provider = "mock"\ncheck_for_update_on_startup = false\n[model_providers.mock]\nname = "mock"\nbase_url = "http://127.0.0.1:${mock.port}/v1"\nwire_api = "responses"\nenv_key = "MOCK_KEY"\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[windows]\nsandbox = "unelevated"\n[otel]\nmetrics_exporter = { otlp-http = { endpoint = "${endpoint}/v1/metrics", protocol = "json" } }\n[mcp_servers.probe]\nurl = "http://127.0.0.1:${mcpPort}/mcp"\n${variant.startsWith("mcp") ? `[mcp_servers.loopscope]\n${stdio ? `command = ${JSON.stringify(process.execPath)}\nargs = [${ingestArgs.map((a) => JSON.stringify(a)).join(", ")}]` : `url = "http://127.0.0.1:${inPort}/mcp"`}\n${variant === "mcp-hidden" ? 'disabled_tools = ["ingest"]\n' : ""}` : ""}`);
    env = cleanEnv({ CODEX_HOME: home, MOCK_KEY: "mock-key-not-real" }); args = ["exec", "--json", "--skip-git-repo-check", "-s", "read-only", "-C", project, "--dangerously-bypass-hook-trust", "[[scenario:bench]] go"];
  }
  const t0 = performance.now(), child = spawn(BIN[bin], args, { cwd: project, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); let out = "", err = ""; let late; // Codex는 훅이 없어도 종료에 수십 초가 걸릴 때가 있다. 훅 제한시간(최대 3초)이 지난 뒤 정리한다.
  child.stdout.on("data", (d) => { out += d; if (!late && /"type":"turn\.completed"/.test(out)) late = setTimeout(() => child.kill(), 4000); }); child.stderr.on("data", (d) => (err += d));
  const guard = setTimeout(() => child.kill(), 50_000), code = await new Promise((ok) => child.on("close", ok)); clearTimeout(guard); clearTimeout(late); const total = performance.now() - t0;
  await new Promise((r) => setTimeout(r, 900)); writeFileSync(join(dir, "stdout.jsonl"), out); writeFileSync(join(dir, "stderr.txt"), err);
  const o = readOtlp(dir), ms = o.logs.filter((l) => l.name === "hook_execution_complete").map((l) => Number(l.attrs.total_duration_ms)); // Claude: 훅 실행마다 1건
  const hist = {}; for (const m of o.metrics.filter((m) => m.name === "codex.hooks.run.duration_ms")) hist[JSON.stringify(m.attrs)] = m.value; // Codex: 누적 히스토그램이라 마지막 값만
  const h = Object.values(hist).reduce((a, v) => ({ n: a.n + Number(v.count), s: a.s + v.sum }), { n: 0, s: 0 });
  for (const s of [sink, ingest, probe]) { s.close(); s.closeAllConnections(); } otlp.close(); mock.close();
  const spooled = readJsonl(spool); for (const e of spooled) seen(e.hook_event_name ?? KIND[e.kind]); // 수집기가 꺼진 동안 모아 둔 이벤트도 유실은 아니다
  const want = expected(variant), lost = Object.entries(want).filter(([e, n]) => (got[e] ?? 0) !== n).map(([e, n]) => `${e} ${got[e] ?? 0}/${n}`);
  if (!claude) tidy(join(RAW, "homes", name));
  return { variant, visible, code, steps: api.length, perCall: (api.at(-1) - api[0]) / N, total, startup: api[0] - t0, teardown: t0 + total - api.at(-1) - DELAY, ms, h, got: Object.values(got).reduce((a, b) => a + b, 0), want: Object.values(want).reduce((a, b) => a + b, 0), lost };
}

const rows = {}; for (let r = 1; r <= ROUNDS; r++) for (const v of r % 2 ? VARIANTS : [...VARIANTS].reverse()) (rows[v] ??= []).push(await once(v, r));
const mid = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; }, p95 = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] : NaN; };
const broken = VARIANTS.filter((v) => rows[v].some((x) => x.steps !== N + 1)); if (broken.length) { console.error(`측정 실패: 모델 요청이 ${N + 1}번이어야 하는데 다름 (${broken.join(", ")}). runs/bench_*/stderr.txt 확인`); process.exit(1); }
const baseline = rows.none ? mid(rows.none.map((x) => x.perCall)) : NaN;
console.log(`${bin}: 도구 ${N}회 × ${ROUNDS}회 반복`);
console.table(VARIANTS.map((v) => { const x = rows[v], ms = x.flatMap((y) => y.ms), h = x.reduce((a, y) => ({ n: a.n + y.h.n, s: a.s + y.h.s }), { n: 0, s: 0 }); return { 방식: v, "호출당(ms)": Math.round(mid(x.map((y) => y.perCall))), "늘어난 시간": Math.round(mid(x.map((y) => y.perCall)) - baseline), "훅 1회 p50": ms.length ? Math.round(mid(ms)) : h.n ? `평균 ${Math.round(h.s / h.n)}` : "-", "훅 1회 p95": ms.length ? Math.round(p95(ms)) : "-", 훅실행: ms.length || h.n, 수신: v === "none" ? "-" : x.map((y) => `${y.got}/${y.want}`).join(" "), 빠진이벤트: v === "none" ? "" : [...new Set(x.flatMap((y) => y.lost))].join(", "), "시작→첫요청(초)": x.map((y) => (y.startup / 1000).toFixed(1)).join(" "), "끝응답→종료(초)": x.map((y) => (y.teardown / 1000).toFixed(1)).join(" "), 모델에보임: v.startsWith("mcp") ? x[0].visible : "-", 종료: x.map((y) => `${y.code}/${y.steps}`).join(" ") }; }));
mkdirSync(join(RAW, "view"), { recursive: true }); appendFileSync(join(RAW, "view", "bench.jsonl"), JSON.stringify({ at: Date.now(), bin, N, ROUNDS, baseline, rows }) + "\n"); process.exit(0);
