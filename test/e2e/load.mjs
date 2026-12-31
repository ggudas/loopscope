// 부하와 장애 복구 시험. 사용법: node test/e2e/load.mjs [--seconds=60] [--rate=100]
// 이름(steady, crash, burst, giant)을 적으면 그것만 돌린다.
// 제품 대신 이 스크립트가 실제 수집용 서버(intake.js)에 훅 호출을, 수집기에 OTel 기록을 보낸다. 네 가지를 서로 다른 수집기에서 함께 돌린다.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { RAW, cleanEnv, sleep, until } from "./lib/common.mjs";
import { freePort, report, verdict } from "./lib/lab.mjs";
import { HEADER, addProject, createConfig, writeConfig } from "../../dist/config.js";
import { COLUMNS } from "../../dist/events.js";

const opt = (k, d) => Number(process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d), SECONDS = opt("seconds", 60), RATE = opt("rate", 100), DIST = resolve("dist");
const pct = (list, p) => { const s = [...list].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)] ?? NaN; }, ms = (n) => `${n < 10 ? n.toFixed(1) : Math.round(n)}ms`;
const usage = (pids) => { const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-Process -Id ${pids.join(",")} | Select-Object Id,CPU,PrivateMemorySize64 | ConvertTo-Json -Compress`], { encoding: "utf8", windowsHide: true }); return new Map([JSON.parse(r.stdout)].flat().map((p) => [p.Id, { cpu: p.CPU, mb: Math.round(p.PrivateMemorySize64 / 1048576) }])); };

class Bench {
  constructor(name) { this.name = name; this.root = join(RAW, "load", name); this.home = join(this.root, "home"); this.folder = join(this.root, "alpha"); this.answers = []; this.sent = { hook: 0, otel: 0, failed: 0 }; this.sessions = []; this.calls = new Map(); }
  async start() { rmSync(this.root, { recursive: true, force: true }); mkdirSync(this.folder, { recursive: true }); this.config = createConfig(await freePort()); addProject(this.config, this.folder, "alpha"); writeConfig(this.home, this.config); await this.up(); }
  async up() { this.child = spawn(process.execPath, [join(DIST, "collector.js"), this.home], { env: cleanEnv(), stdio: "ignore", windowsHide: true }); this.child.unref(); if (!await until(async () => await this.status(), 10_000)) throw new Error("수집기가 켜지지 않음"); }
  async status() { try { const r = await fetch(`http://127.0.0.1:${this.config.port}/v1/status`, { headers: { [HEADER]: this.config.key } }); return r.ok ? await r.json() : null; } catch { return null; } }
  query(sql, ...a) { const db = new DatabaseSync(join(this.home, "loopscope.db"), { readOnly: true, timeout: 5000 }); try { return db.prepare(sql).all(...a); } finally { db.close(); } }
  // 세션 하나: 수집용 서버 프로세스를 띄우고 제품처럼 tools/call을 보낸다
  open(client, n) {
    const child = spawn(process.execPath, [join(DIST, "intake.js"), client, this.home], { env: cleanEnv({ CLAUDE_PROJECT_DIR: this.folder }), cwd: this.folder, stdio: ["pipe", "pipe", "ignore"], windowsHide: true }), wait = new Map(); let id = 0;
    createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); wait.get(m.id)?.(); wait.delete(m.id); });
    const call = (method, params) => new Promise((ok) => { const t = performance.now(); wait.set(++id, () => ok(performance.now() - t)); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
    child.once("exit", (code, signal) => { if (wait.size) { console.log(`수집용 서버가 응답 전에 끝남: ${code ?? signal}, 남은 요청 ${wait.size}개`); process.exit(1); } });
    const s = { client, name: `${this.name}-${n}`, child, hook: async (e) => { this.sent.hook++; const t = await call("tools/call", { name: "ingest", arguments: { key: this.config.key, session_id: s.name, cwd: this.folder, ...e } }); this.answers.push(t); } }; this.sessions.push(s);
    return call("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "bench", version: client === "claude" ? "2.1.337" : "0.175.0" } }).then(() => s);
  }
  async otel(s, attrs) {
    const now = Date.now(), body = { resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: s.client === "claude" ? "claude-code" : "codex_exec" } }] }, scopeLogs: [{ logRecords: [{ observedTimeUnixNano: String(now * 1e6), ...(s.client === "claude" && { body: { stringValue: `claude_code.${attrs["event.name"]}` } }), attributes: Object.entries(attrs).map(([key, v]) => ({ key, value: { stringValue: String(v) } })) }] }] }] };
    this.sent.otel++; try { const r = await fetch(`http://127.0.0.1:${this.config.port}/otlp/v1/logs`, { method: "POST", headers: { "content-type": "application/json", [HEADER]: this.config.key }, body: JSON.stringify(body) }); if (!r.ok) throw 0; await r.arrayBuffer(); } catch { this.sent.failed++; }
  }
  // 한 세션이 하는 일을 순서대로 낸다. 열 번 중 한 번은 실패한다.
  *work(s, perTurn = 20) {
    const claude = s.client === "claude"; for (let i = 0, turn = 0; ; turn++) {
      const who = claude ? { prompt_id: `${s.name}-t${turn}` } : { turn_id: `${s.name}-t${turn}` }; yield () => s.hook({ hook_event_name: "UserPromptSubmit", ...who, ...(claude && { prompt: "CANARY-PROMPT" }) });
      for (let c = 0; c < perTurn; c++, i++) {
        const id = `${s.name}-c${i}`, bad = i % 10 === 3, tool = { tool_use_id: id, tool_name: i % 3 ? "mcp__docs__search" : "Bash" }, input = { command: "npm test # CANARY-CMD", q: "CANARY-ARG" }; this.calls.set(id, bad ? "error" : "success");
        yield () => s.hook({ hook_event_name: "PreToolUse", ...who, ...tool, tool_input: claude ? JSON.stringify(input) : input }); yield () => s.hook(claude && bad ? { hook_event_name: "PostToolUseFailure", ...who, ...tool, duration_ms: 12, error: "CANARY-ERR" } : { hook_event_name: "PostToolUse", ...who, ...tool, ...(claude && { duration_ms: 12 }) });
        yield () => this.otel(s, claude ? { "event.name": "tool_result", "session.id": s.name, "prompt.id": who.prompt_id, tool_use_id: id, tool_name: "mcp_tool", success: String(!bad), duration_ms: 12, ...(bad && { error_type: "McpToolCallError", error: "CANARY-ERR" }) } : { "event.name": "codex.tool_result", "conversation.id": s.name, call_id: id, mcp_server: "docs", tool_name: "search", success: String(!bad), duration_ms: 12, output: "CANARY-OUT", arguments: "CANARY-ARG" });
      }
      yield () => s.hook({ hook_event_name: "Stop", ...who }); if (s.stop) return;
    }
  }
  // 정한 속도로 seconds초 동안 보내고, 각 세션이 하던 턴을 끝낸다
  async pace(jobs, rate, seconds) {
    const pending = [], t0 = performance.now(); let n = 0; for (const end = t0 + seconds * 1000; performance.now() < end; await sleep(5)) for (; n < (performance.now() - t0) * rate / 1000; n++) pending.push(jobs[n % jobs.length].next().value());
    return { sent: n, seconds: (performance.now() - t0) / 1000, done: async () => { await Promise.all(pending); for (const s of this.sessions) s.stop = true; await Promise.all(jobs.map(async (j) => { for (const step of j) await step(); })); } };
  }
  drained = () => until(async () => { const s = await this.status(); return s?.held === 0 && readdirSync(join(this.home, "outbox")).length === 0; }, 20_000);
  verify(check, { otel }) {
    const n = (sql) => this.query(sql)[0].n, hook = n("SELECT count(*) AS n FROM events WHERE source = 'hook' AND kind NOT LIKE 'session.%'"), logs = n("SELECT count(*) AS n FROM events WHERE source = 'otel' AND kind = 'tool.finished'"), rows = this.query("SELECT outcome, count(*) AS n FROM calls GROUP BY outcome"), of = (o) => rows.find((r) => r.outcome === o)?.n ?? 0, want = (o) => [...this.calls.values()].filter((x) => x === o).length;
    check("훅 이벤트 유실과 중복 0건", hook === this.sent.hook, `${hook}/${this.sent.hook}`); if (otel) check("OTel 유실 0건", logs === this.sent.otel && this.sent.failed === 0, `${logs}/${this.sent.otel}`);
    if (otel) check("호출별 성공과 실패가 보낸 것과 같음", of("success") === want("success") && of("error") === want("error") && rows.length === 2, `성공 ${of("success")}/${want("success")}, 실패 ${of("error")}/${want("error")}`); else check("호출 수가 보낸 것과 같음", rows.reduce((a, r) => a + r.n, 0) === this.calls.size, `${rows.reduce((a, r) => a + r.n, 0)}/${this.calls.size}`);
    const raw = readdirSync(this.home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== "config.json").reduce((a, e) => a + readFileSync(join(e.parentPath, e.name)).toString("latin1").split("CANARY").length - 1, 0); check("보낸 원문이 저장 폴더에 0건", raw === 0, `${raw}건`);
    check("턴이 모두 완료로 끝남", this.query("SELECT DISTINCT outcome FROM turns").map((r) => r.outcome).join() === "completed", `${n("SELECT count(*) AS n FROM turns")}개`);
  }
  async stop() { for (const s of this.sessions) s.child.stdin.end(); await sleep(300); this.child.kill(); await sleep(200); if (!process.argv.includes("--keep")) try { rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 다음 실행에서 지운다 */ } }
}
const CLIENTS = ["claude", "claude", "codex", "claude", "codex"];

async function steady() {
  const b = new Bench("steady"), { check, note, print } = report(`초당 ${RATE}건을 ${SECONDS}초 동안`); await b.start(); const s = await Promise.all(CLIENTS.map((c, i) => b.open(c, i))), pids = [b.child.pid, ...s.map((x) => x.child.pid)];
  await sleep(1000); const before = usage(pids), run = await b.pace(s.map((x) => b.work(x)), RATE, SECONDS), after = usage(pids); await run.done(); await b.drained(); b.verify(check, { otel: true });
  const delay = b.query("SELECT received_at - at AS d FROM events WHERE source = 'hook'").map((r) => r.d), cpu = (pid) => (after.get(pid).cpu - before.get(pid).cpu) / run.seconds * 100;
  check("저장까지 걸린 시간 P95 2초 이내", pct(delay, 0.95) < 2000, `P50 ${ms(pct(delay, 0.5))}, P95 ${ms(pct(delay, 0.95))}, 최대 ${ms(Math.max(...delay))}`); note(`실제 속도 초당 ${(run.sent / run.seconds).toFixed(0)}건, 훅 응답 P50 ${ms(pct(b.answers, 0.5))}, P95 ${ms(pct(b.answers, 0.95))}`);
  note(`수집기 CPU 코어 하나의 ${cpu(pids[0]).toFixed(1)}%, 메모리 ${after.get(pids[0]).mb}MB / 수집용 서버 하나 평균 CPU ${(pids.slice(1).reduce((a, p) => a + cpu(p), 0) / s.length).toFixed(1)}%, 메모리 ${Math.round(pids.slice(1).reduce((a, p) => a + after.get(p).mb, 0) / s.length)}MB`); await b.stop(); return print();
}
async function crash() {
  const b = new Bench("crash"), { check, note, print } = report(`같은 부하에서 수집기를 강제 종료 (${Math.floor((SECONDS - 5) / 10)}번)`); await b.start(); const s = await Promise.all(CLIENTS.map((c, i) => b.open(c, i))); let kills = 0;
  const chaos = (async () => { for (let i = 0; i < Math.floor((SECONDS - 5) / 10); i++) { await sleep(8000); b.child.kill("SIGKILL"); kills++; await sleep(2000); await b.up(); } })(), run = await b.pace(s.map((x) => b.work(x)), RATE, SECONDS); await chaos; await run.done(); await b.drained(); b.verify(check, { otel: false });
  check("저장소가 손상되지 않음", b.query("PRAGMA quick_check")[0].quick_check === "ok"); note(`강제 종료 ${kills}번, 그동안 전달되지 못한 OTel ${b.sent.failed}/${b.sent.otel}건 (꺼져 있던 동안의 OTel은 되살릴 수 없음)`); await b.stop(); return print();
}
async function burst() {
  const b = new Bench("burst"), { check, note, print } = report("1만 건을 한꺼번에"), PER = 1250; await b.start(); const s = await Promise.all(Array.from({ length: 8 }, (_, i) => b.open(i % 2 ? "codex" : "claude", i))), t0 = performance.now();
  await Promise.all(s.map(async (x) => { let n = 0; for (const step of b.work(x)) { if (/otel/.test(step.toString())) continue; await step(); if (++n >= PER) break; } })); const sent = performance.now() - t0; await b.drained(); const stored = performance.now() - t0, n = () => b.query("SELECT count(*) AS n FROM events")[0].n, all = n();
  check("1만 건이 모두 한 번씩 저장됨", b.sent.hook === 10_000 && all === 10_000 + s.length, `${all - s.length}/10000`); note(`보내는 데 ${(sent / 1000).toFixed(1)}초, 저장까지 ${(stored / 1000).toFixed(1)}초 (초당 ${Math.round(1e7 / stored)}건)`);
  // 저장된 이벤트를 뒤섞어 수집기에 다시 보낸다
  const rows = b.query(`SELECT ${COLUMNS.join(", ")} FROM events WHERE source = 'hook'`).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null))).sort(() => Math.random() - 0.5), state = () => JSON.stringify([b.query("SELECT * FROM calls ORDER BY session, key"), b.query("SELECT * FROM turns ORDER BY session, key")]), before = state(); 
  await Promise.all([0, 1, 2, 3].map(async (k) => { for (let i = k * 500; i < rows.length; i += 2000) { const r = await fetch(`http://127.0.0.1:${b.config.port}/ingest`, { method: "POST", headers: { "content-type": "application/json", [HEADER]: b.config.key }, body: JSON.stringify({ intake: "f".repeat(16), client: "claude", sessions: [], events: rows.slice(i, i + 500) }) }); if (!r.ok) throw new Error(`응답 ${r.status}`); await r.arrayBuffer(); } }));
  check("같은 1만 건을 뒤섞어 다시 보내도 저장과 집계가 그대로임", n() === all && state() === before, `다시 보낸 이벤트 ${rows.length}건`); await b.stop(); return print();
}
async function giant() {
  const b = new Bench("giant"), { check, note, print } = report("호출이 2,000번인 턴 하나"); await b.start(); const s = await b.open("claude", 0), job = b.work(s, 1e9); let logs = []; for (let i = 0; i < 1 + 2000 * 3; i++) { const step = job.next().value(), sent = step; if (i % 3 === 0 && i) { logs.push(sent); if (logs.length === 200) { await Promise.all(logs); logs = []; } } else await sent; } await Promise.all(logs); await b.drained(); const mark = b.query("SELECT max(seq) AS n FROM events")[0].n;
  const before = usage([b.child.pid]).get(b.child.pid), t0 = performance.now(), run = await b.pace([job], 30, 15), cpu = (usage([b.child.pid]).get(b.child.pid).cpu - before.cpu) / ((performance.now() - t0) / 1000) * 100; await sleep(2500); void run;
  const delay = b.query("SELECT received_at - at AS d FROM events WHERE source = 'hook' AND seq > ?", mark).map((r) => r.d); check("큰 턴에 이어지는 이벤트도 저장까지 P95 2초 이내", delay.length > 200 && pct(delay, 0.95) < 2000, `P50 ${ms(pct(delay, 0.5))}, P95 ${ms(pct(delay, 0.95))}, 최대 ${ms(Math.max(...delay))}`); note(`그동안 수집기 CPU 코어 하나의 ${cpu.toFixed(0)}% (초당 30건)`);
  check("호출 수가 맞음", b.query("SELECT tool_calls AS n FROM turns")[0].n === b.calls.size, `${b.query("SELECT tool_calls AS n FROM turns")[0].n}/${b.calls.size}`); await b.stop(); return print();
}
// 시험끼리 서로 막지 않도록 하나씩 별도 프로세스에서 돌린다
const all = { steady, crash, burst, giant }, picked = process.argv.slice(2).filter((a) => !a.startsWith("--")), names = picked.length ? picked : Object.keys(all);
if (names.length === 1) process.exit(await all[names[0]]() ? 1 : 0);
const codes = await Promise.all(names.map((n) => new Promise((ok) => { const c = spawn(process.execPath, [import.meta.filename, n, ...process.argv.slice(2).filter((a) => a.startsWith("--"))], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); let out = ""; for (const x of [c.stdout, c.stderr]) x.on("data", (d) => (out += d)); c.on("close", (code) => { console.log(out.trimEnd()); ok(code); }); })));
verdict(codes.filter(Boolean).length);
