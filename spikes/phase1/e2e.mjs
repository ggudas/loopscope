// 권장 구성 종단 시험. 사용법: node e2e.mjs [claude-cli|claude-desktop|codex-cli|codex-desktop ...]
// 두 제품 모두 사용자 설정에 한 번만 설치한다: mcp_tool 훅 → 세션별 수집용 stdio 서버(프로젝트 확인·필터) → 수집기, 그리고 OTel 로그 → 수집기.
// alpha만 허용하고 저장소 루트·하위 폴더·git 워크트리에서 시작한다. 이름이 비슷한 이웃 폴더 beta에서 같은 작업을 해도 기록이 없어야 한다.
import http from "node:http"; import { execFileSync, spawn } from "node:child_process"; import { randomBytes } from "node:crypto"; import { hostname, userInfo } from "node:os";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"; import { join } from "node:path"; import { DatabaseSync } from "node:sqlite";
import { BIN, LIB, RAW, attrs, cleanEnv, listen, logTime, readBody, readJsonl, tidy, ended } from "./lib/common.mjs"; import { startMockAnthropic } from "./lib/mock-anthropic.mjs"; import { startMockOpenAI } from "./lib/mock-openai.mjs";
import { createHttpMcp } from "./lib/probe-mcp.mjs"; import { claudeScenarios, codexScenarios } from "./lib/scenarios.mjs"; import { createFilter } from "./lib/filter.mjs"; import { claudeInputs, codexInputs, mcpHooks } from "./lib/intake.mjs"; import { merge } from "./lib/merge.mjs"; import { lines, score, truth } from "./lib/truth.mjs";

const bins = process.argv.slice(2).length ? process.argv.slice(2) : ["claude-cli", "codex-cli"], q = JSON.stringify, SERVER = "loopscope_ingest", HEADER = "x-loopscope-key";
let failed = 0;

async function lane(bin) {
  const log = [`\n■ ${bin}`], check = (label, ok, detail = "") => { failed += !ok; log.push(`  ${ok ? "통과" : "실패"}  ${label}${detail ? ` — ${detail}` : ""}`); };
  const claude = bin.startsWith("claude"), client = claude ? "claude" : "codex", root = join(RAW, "projects", `e2e-${bin}`), home = join(RAW, "homes", `e2e-${bin}`);
  const alpha = join(root, "CANARY-PATH-alpha"), P = { root: alpha, sub: join(alpha, "packages", "api"), worktree: join(root, "CANARY-PATH-wt"), beta: join(root, "CANARY-PATH-alpha-beta"), hub: root }; // hub: 여러 프로젝트를 담은, 등록하지 않은 상위 폴더
  for (const d of [root, home]) rmSync(d, { recursive: true, force: true }); for (const d of [home, P.sub, P.beta]) mkdirSync(d, { recursive: true });
  const git = (...a) => execFileSync("git", ["-c", "user.name=lab", "-c", "user.email=lab@example.invalid", ...a], { cwd: alpha, stdio: "ignore", windowsHide: true }); writeFileSync(join(P.sub, "a.txt"), "x"); git("init", "-q"); git("add", "."); git("commit", "-qm", "init"); git("worktree", "add", "-q", P.worktree);

  // 사용자 전용 정책 파일: 키(모델이 수집 도구를 직접 불러 가짜 기록을 넣는 것을 막음), 가명 처리용 비밀값, 허용한 프로젝트
  const policy = { key: randomBytes(16).toString("hex"), secret: randomBytes(32).toString("hex"), projects: [{ root: alpha, alias: "alpha" }] }, KEY = policy.key, policyFile = join(root, "policy.json"), spool = join(root, "spool.jsonl"); writeFileSync(policyFile, q(policy));
  const f = createFilter({ secret: Buffer.from(policy.secret, "hex"), project: "alpha" }), S = { hook: [], otelRaw: [], rejected: 0, bodies: 0, canary: 0, noKey: 0, keySeen: 0, toolSeen: 0 };
  const collector = http.createServer(async (req, res) => {
    const raw = (await readBody(req)).toString("utf8"), otel = req.url.startsWith("/otlp"); if (req.headers[HEADER] !== KEY) { S.noKey++; return void res.writeHead(401).end(); }
    res.writeHead(otel ? 200 : 204, { "content-type": "application/json" }).end(otel ? "{}" : undefined); const b = JSON.parse(raw);
    if (otel) { for (const r of b.resourceLogs ?? []) for (const s of r.scopeLogs ?? []) for (const l of s.logRecords ?? []) { const a = attrs(l.attributes); S.otelRaw.push({ at: logTime(l, a), name: a["event.name"] ?? l.eventName, a }); } return; }
    S.bodies++; if (/CANARY/.test(raw)) S.canary++; if (b.kind === "rejected") return void S.rejected++; S.hook.push(b);
    // 세션 종료 훅은 두 제품 모두 오지 않는다. 수집용 서버가 연결을 열어 두므로, 끊기면 그 세션의 프로세스가 끝난 것이다(강제 종료여도 운영체제가 닫는다).
    if (!live.has(req.socket)) { live.set(req.socket, new Set()); req.socket.on("close", () => { const mine = live.get(req.socket); live.delete(req.socket); for (const session of mine) if (![...live.values()].some((x) => x.has(session))) S.hook.push({ v: 1, client, source: "collector", project: "alpha", kind: "session.closed", at: new Date().toISOString(), session }); }); } live.get(req.socket).add(b.session);
  }), live = new Map(); collector.keepAliveTimeout = 0;
  const port = await listen(collector), probe = createHttpMcp(() => {}), probePort = await listen(probe), base = `http://127.0.0.1:${port}`;
  const own = (x) => x.input?.content ? { ...x, input: { ...x.input, file_path: join(root, "note.txt") } } : x; // 동시에 도는 시험끼리 같은 파일을 쓰지 않게 한다
  const fake = { hook_event_name: "Stop", session_id: "fake", cwd: alpha }, slow = claude ? { name: "mcp__probe__slow", input: { ms: 9000 } } : { type: "function_call", namespace: "mcp__probe", name: "slow", arguments: q({ ms: 9000 }) }, spoof = [{ tools: [claude ? { name: `mcp__${SERVER}__ingest`, input: fake } : { type: "function_call", namespace: `mcp__${SERVER}`, name: "ingest", arguments: q(fake) }] }, { tools: [slow] }, { text: "done" }], move = [{ tools: [claude ? { name: "Bash", input: { command: "cd CANARY-PATH-alpha", description: "move" } } : { type: "function_call", name: "shell_command", arguments: q({ command: "cd CANARY-PATH-alpha" }) }] }, { tools: [claude ? { name: "mcp__probe__ok", input: { note: "CANARY-ARG" } } : { type: "function_call", namespace: "mcp__probe", name: "ok", arguments: q({ note: "CANARY-ARG" }) }] }, { text: "done" }]; // 제한 시간(2초)을 넘기는 호출도 섞는다
  const plan = claude ? { ...claudeScenarios, spoof, move, tools: claudeScenarios.tools.map((t) => t.tools ? { ...t, tools: t.tools.map(own) } : t) } : { ...codexScenarios, spoof, move, ...(bin === "codex-desktop" && { "*": codexScenarios.child }) };
  const mock = await (claude ? startMockAnthropic : startMockOpenAI)(plan, (_, raw) => { if (raw?.includes(KEY)) S.keySeen++; if (raw?.includes(SERVER)) S.toolSeen++; });
  const node = process.execPath, ingest = [join(LIB, "ingest-mcp.mjs"), String(port), spool, "/event", client, policyFile], probeArgs = [join(LIB, "probe-mcp.mjs"), root], toml = (a) => `[${a.map((x) => q(x)).join(", ")}]`;
  if (claude) {
    writeFileSync(join(home, ".claude.json"), q({ mcpServers: { [SERVER]: { type: "stdio", command: node, args: ingest } } })); // claude mcp add --scope user와 같은 위치
    writeFileSync(join(home, "settings.json"), q({ hooks: mcpHooks(SERVER, claudeInputs(KEY)), permissions: { deny: [`mcp__${SERVER}`] }, env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_ENDPOINT: `${base}/otlp`, OTEL_EXPORTER_OTLP_HEADERS: `${HEADER}=${KEY}`, OTEL_LOGS_EXPORT_INTERVAL: "1000", MCP_TOOL_TIMEOUT: "2000" } }));
    writeFileSync(join(home, "probe.json"), q({ mcpServers: { probe: { type: "stdio", command: node, args: probeArgs }, probehttp: { type: "http", url: `http://127.0.0.1:${probePort}/mcp` } } }));
  } else {
    writeFileSync(join(home, "hooks.json"), q({ hooks: mcpHooks(SERVER, codexInputs(KEY)) }));
    writeFileSync(join(home, "config.toml"), `model = "gpt-6.3-astra"\nmodel_provider = "mock"\ncheck_for_update_on_startup = false\n[model_providers.mock]\nname = "mock"\nbase_url = "http://127.0.0.1:${mock.port}/v1"\nwire_api = "responses"\nenv_key = "MOCK_KEY"\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[windows]\nsandbox = "unelevated"\n${[alpha, P.worktree, P.beta, root].map((p) => `[projects.${q(p)}]\ntrust_level = "trusted"\n`).join("")}[otel]\nlog_sse_deltas = false\nexporter = { otlp-http = { endpoint = "${base}/otlp/v1/logs", protocol = "json", headers = { ${q(HEADER)} = "${KEY}" } } }\n[otel.tool_result]\nmax_bytes = 512\n[mcp_servers.${SERVER}]\ncommand = ${q(node)}\nargs = ${toml(ingest)}\n[mcp_servers.probe]\ncommand = ${q(node)}\nargs = ${toml(probeArgs)}\ntool_timeout_sec = 2\n[mcp_servers.probehttp]\nurl = "http://127.0.0.1:${probePort}/mcp"\n`);
  }
  async function run(where, scenario, label = `${where}-${scenario}`) {
    const prompt = `[[scenario:${scenario}]] CANARY-PROMPT`, cwd = P[where], dir = join(root, label); mkdirSync(dir, { recursive: true });
    const args = claude ? ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", "claude-haiku-5-5", "--mcp-config", join(home, "probe.json"), "--no-session-persistence", "--allowedTools", "Bash Read Write Agent mcp__probe mcp__probehttp"] : ["exec", "--json", "--skip-git-repo-check", "-s", "read-only", "-C", cwd, "--dangerously-bypass-hook-trust", ...(scenario === "spoof" ? ["-c", `mcp_servers.${SERVER}.default_tools_approval_mode="approve"`] : []), prompt];
    const env = cleanEnv(claude ? { CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: "mock-key-not-real", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } : { CODEX_HOME: home, MOCK_KEY: "mock-key-not-real" });
    const c = spawn(BIN[bin], args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); let out = "", err = "", late; c.stderr.on("data", (d) => (err += d));
    c.stdout.on("data", (d) => { out += d; if (!late && /"type":"turn\.completed"/.test(out)) late = setTimeout(() => c.kill(), 4000); }); const guard = setTimeout(() => c.kill(), 45_000); await ended(c); clearTimeout(guard); clearTimeout(late);
    writeFileSync(join(dir, "stdout.jsonl"), out); writeFileSync(join(dir, "stderr.txt"), err); const L = lines(dir); return { dir, session: claude ? L.find((m) => m.session_id)?.session_id : L.find((m) => m.type === "thread.started")?.thread_id };
  }
  // Codex 0.180.0-alpha는 아직 뜨는 중인 MCP 서버를 그 턴에서 뺀다. 그러면 정해 둔 도구 호출을 재생할 수 없으므로 한 번 더 돌리고 횟수를 남긴다.
  let again = 0; const ready = async (...a) => { const r = await run(...a); if (!/unsupported call: mcp__/.test(readFileSync(join(r.dir, "stderr.txt"), "utf8"))) return r; again++; return run(...a); };
  // 시각과 도구 준비 상태가 중요한 둘은 차례로, 나머지 셋은 함께 돌린다
  const tools = await ready("root", "tools"), wt = await ready("worktree", "spoof"), [sub, beta, hub] = await Promise.all([run("sub", bin === "codex-desktop" ? "subagent2" : "subagent"), run("beta", "tools"), run("hub", "move")]);
  await new Promise((r) => setTimeout(r, 1500)); collector.close(); collector.closeAllConnections();
  rmSync(join(root, "note.txt"), { force: true }); const probed = readJsonl(join(root, "mcp.jsonl")).filter((x) => x.kind === "call"), down = await run("root", "tools", "root-down"); await new Promise((r) => setTimeout(r, 1000)); // 수집기를 끈 채 한 번 더
  probe.close(); probe.closeAllConnections(); mock.close();

  // OTel은 모든 프로젝트에서 오므로, 훅으로 등록된 세션(또는 그 하위 에이전트 스레드)만 받는다
  const known = new Set(S.hook.map((e) => e.session)), agents = new Map(S.hook.filter((e) => e.agent).map((e) => [e.agent, e.session])); let dropped = 0; const otel = [];
  for (const { at, name, a } of S.otelRaw) { const sid = a["session.id"] ?? a["conversation.id"], own = known.has(f.id("s", sid)), parent = agents.get(f.id("a", sid)); if (!own && !parent) { dropped++; continue; } const e = f.otel(client, at, name, a); if (e && !e.tool?.startsWith("mcp__loopscope")) otel.push(own ? e : { ...e, session: parent, agent: f.id("a", sid) }); }
  const events = [...S.hook, ...otel], of = (r) => merge(events.filter((e) => e.session === f.id("s", r.session)));
  const T = truth(client, tools.dir), m1 = of(tools), s = score(client, T, m1, f), whole = (x) => { const [a, b] = x.split("/"); return a === b; };
  check("도구 호출·결과·이름·실행 시간이 CLI 출력과 일치", [s.호출, s.결과, s.MCP이름, s.시간].every(whole) && T.calls.length > 0, `호출 ${s.호출}, 결과 ${s.결과}, MCP 이름 ${s.MCP이름}, 시간 ${s.시간}`);
  check("토큰과 턴 결과가 CLI 출력과 일치", s.입력토큰 === "일치" && s.출력토큰 === "일치" && /✓/.test(s.턴), `입력 ${s.입력토큰}, 출력 ${s.출력토큰}, 턴 ${s.턴}`);
  const pairs = probed.map((x) => [x, m1.calls.get(f.id("c", x.meta?.["claudecode/toolUseId"] ?? x.meta?.callId))]).filter(([, c]) => c), gap = (list) => list.length ? Math.round(Math.max(...list.map(Math.abs))) : "-";
  const hookStart = pairs.filter(([, c]) => c.started).map(([x, c]) => Date.parse(c.started) - x.startedAt), hookEnd = pairs.filter(([, c]) => c.finished).map(([x, c]) => Date.parse(c.finished) - x.endedAt), off = pairs.map(([x, c]) => Math.max(Math.abs(c.started_at - x.startedAt), Math.abs(c.ended_at - x.endedAt))); // 시간축의 정답은 MCP 서버가 직접 잰 시각
  check("시작·종료 시각이 MCP 서버의 기록과 50ms 이내", off.length >= 5 && Math.max(...off) <= 50, `MCP 호출 ${off.length}건, 최대 차이 ${Math.round(Math.max(...off))}ms (훅이 도착한 시각만 쓰면 시작 ${gap(hookStart)}ms, 종료 ${gap(hookEnd)}ms)`);
  const mine = events.filter((e) => e.session === f.id("s", tools.session)), done = mine.filter((e) => e.kind === "model.finished"), spans = done.filter((e) => claude ? e.duration_ms > 0 : mine.some((x) => x.kind === "model.started" && x.request === e.request && x.attempt === e.attempt));
  check("모델 요청마다 시작과 끝을 앎", done.length > 0 && spans.length === done.length, `${spans.length}/${done.length}`);
  const m2 = of(sub), inner = [...m2.calls.values()].filter((c) => c.tool === "mcp__probe__ok"), userTurns = [...m2.turns.values()].filter((t) => !t.agent);
  check("하위 폴더에서 시작해도 기록되고, 하위 에이전트 호출이 부모 세션에 붙음", inner.length === 1 && inner[0].outcome === "success" && !!inner[0].agent && userTurns.length === 1 && userTurns[0].outcome === "completed", `내부 호출 ${inner.length}건, 사용자 턴 ${userTurns.length}개`);
  check("git 워크트리에서 시작해도 본 저장소의 프로젝트로 기록", [...of(wt).turns.values()].some((t) => t.outcome === "completed") && events.every((e) => e.project === "alpha"));
  check("세션 프로세스가 끝난 시점을 앎", [tools, sub, wt].every((r) => events.some((e) => e.kind === "session.closed" && e.session === f.id("s", r.session))), `종료 신호 ${events.filter((e) => e.kind === "session.closed").length}건`);
  const late = [...of(wt).calls.values()].find((c) => c.tool === "mcp__probe__slow"); check("MCP 타임아웃을 일반 오류와 구분", late?.outcome === "error" && !!late.timed_out, `${Math.round((late?.duration_ms ?? 0) / 100) / 10}초에 중단`);
  const betaSeen = S.otelRaw.filter((x) => (x.a["session.id"] ?? x.a["conversation.id"]) === beta.session).length;
  check("허용하지 않은 프로젝트(beta) 저장 0건", !!beta.session && !events.some((e) => e.session === f.id("s", beta.session)), `훅은 세션 안에서 폐기, OTel ${betaSeen}건은 수집기 메모리에서 폐기`);
  check("등록하지 않은 상위 폴더에서 시작하면, alpha로 옮겨 작업해도 저장 0건", !!hub.session && lines(hub.dir).length > 0 && !events.some((e) => e.session === f.id("s", hub.session)));
  check("수집기로 넘어온 훅 이벤트에 원문 없음", S.canary === 0 && S.bodies > 0 && S.noKey === 0, `${S.bodies}건 중 ${S.canary}건, 키 없는 요청 ${S.noKey}건`);
  check(claude ? "수집 도구가 모델에게 보이지 않고, 직접 불러도 실행되지 않음" : "모델이 수집 도구를 직접 불러도(승인된 경우까지) 키가 없어 거부", S.rejected === (claude ? 0 : 1) && S.keySeen === 0 && !events.some((e) => e.session === f.id("s", "fake")), `거부 ${S.rejected}건, 키 노출 ${S.keySeen}건, 도구 이름이 실린 모델 요청 ${S.toolSeen}건`);
  const kept = readJsonl(spool), TD = truth(client, down.dir); check("수집기가 꺼져도 작업은 끝나고, 정제된 훅 이벤트가 파일에 남음", TD.calls.length === T.calls.length && kept.filter((e) => e.kind === "tool.started").length >= TD.calls.length - (claude ? 0 : 1) && kept.some((e) => e.kind === "turn.ended") && !/CANARY/.test(q(kept)), `보관 ${kept.length}건, 원문 0건`);
  // 저장: 필터를 거친 이벤트만 SQLite(WAL)에 쓰고 파일 바이트를 검사한다
  const db = join(root, "events.db"), sql = new DatabaseSync(db); sql.exec("PRAGMA journal_mode=WAL; CREATE TABLE event(body TEXT)"); const add = sql.prepare("INSERT INTO event VALUES(?)"); for (const e of [...events, ...kept]) add.run(q(e));
  const disk = ["", "-wal"].filter((x) => existsSync(db + x)).map((x) => readFileSync(db + x).toString("latin1")).join(""); const ids = [tools, sub, wt, beta, hub, down].map((r) => r?.session).filter(Boolean), needles = ["CANARY", KEY, hostname(), userInfo().username, ...ids, ...T.calls.map((c) => c.id).filter(Boolean)], hits = needles.reduce((n, v) => n + disk.toLowerCase().split(v.toLowerCase()).length - 1, 0) + (disk.match(/[A-Za-z]:\\\\|[\w.+-]+@[\w-]+\.\w+/g) ?? []).length;
  check("저장 파일(SQLite+WAL)의 원문·경로·계정·원본 ID 0건", hits === 0 && events.length > 0, `이벤트 ${events.length + kept.length}건, OTel 폐기 ${dropped}건`); sql.close(); tidy(home); if (again) log.push(`  참고  MCP 서버가 늦게 떠서 다시 돌린 실행 ${again}개`); console.log(log.join("\n"));
}
for (const b of bins) if (!BIN[b]) { console.error(`실행 파일 경로 없음: ${b}`); process.exit(2); }
await Promise.all(bins.map(lane)); console.log(`\n판정: ${failed ? `실패 ${failed}건` : "모두 통과"}`); process.exit(failed ? 1 : 0);
