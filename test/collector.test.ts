import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { startCollector } from "../src/collector.ts";
import { HEADER, addProject, paths, readConfig, watchConfig, writeConfig, type Config, type Project } from "../src/config.ts";
import { createFilter } from "../src/filter.ts";
import { createIntake } from "../src/intake.ts";
import { Outbox } from "../src/outbox.ts";
import { tempDir, until } from "./helpers.ts";
import { boxes, count, lab, otlp, running, turnOf, type Collector } from "./lab.ts";

describe("주소 보호", () => {
  let L: Awaited<ReturnType<typeof lab>>, c: Collector;
  beforeAll(async () => { L = await lab(); c = await L.start(); });
  test.concurrent("키가 없거나 틀리면 401, 브라우저가 보낸 요청과 다른 이름의 Host는 403", async () => {
    for (const path of ["/ingest", "/otlp/v1/logs", "/v1/stop", "/v1/delete", "/없는-주소"]) {
      expect((await L.post(path, {}, { [HEADER]: "" })).status).toBe(401); expect((await L.post(path, {}, { [HEADER]: "0".repeat(32) })).status).toBe(401);
      expect((await L.post(path, {}, { origin: "http://localhost:3000" })).status).toBe(403); expect((await L.post(path, {}, { origin: "null" })).status).toBe(403);
    }
    const http = await import("node:http"), status = await new Promise((ok) => http.request({ host: "127.0.0.1", port: L.config.port, path: "/v1/status", headers: { host: "evil.example", [HEADER]: L.config.key } }, (r) => { r.resume(); ok(r.statusCode); }).end()); expect(status).toBe(403);
  });
  test.concurrent("형식이 틀린 이벤트와 모르는 프로젝트는 저장하지 않는다", async () => {
    const f = createFilter({ secret: Buffer.from(L.config.secret, "hex") }), [e] = f.hook("claude", Date.now(), { session_id: "s", prompt_id: "t", hook_event_name: "Stop" });
    const body = (events: unknown[]) => ({ intake: "0".repeat(16), client: "claude", sessions: [], events });
    expect(await (await L.post("/ingest", body([{ ...e, project: "p_ffffffff" }, { ...e, project: L.project.id, kind: "x" }, null, "x", { ...e, project: L.project.id, source: "otel" }]))).json()).toMatchObject({ stored: 0 });
    expect((await L.post("/ingest", { events: [] })).status).toBe(400); expect((await L.post("/ingest", "x")).status).toBe(400); expect(count(c, "events")).toBe(0);
  });
});

test.concurrent("훅 이벤트가 저장되고 보관 파일은 비워지며, 연결이 끊기면 세션 종료로 기록한다", async () => {
  const L = await lab(), c = await L.start(), s = L.session("one"); for (const e of turnOf(3)) s.hook(e);
  await until(() => count(c, "turns", "outcome = 'completed'") === 1); expect(count(c, "calls")).toBe(3); await until(() => L.files().length === 0);
  expect(c.store.db.prepare("SELECT client_version, surface, closed_at FROM sessions").get()).toMatchObject({ client_version: "2.1.337", surface: "cli", closed_at: null });
  await s.box.close(); await until(() => count(c, "sessions", "closed_at IS NOT NULL") === 1);
});
// 수집기 앞에 중계를 두고 세션은 살려 둔 채 연결만 끊는다.
async function relayed(L: Awaited<ReturnType<typeof lab>>, c: Collector, retryMs?: number) {
  const sockets = new Set<Socket>(), relay = createServer((from) => { const to = connect(L.config.port, "127.0.0.1"); sockets.add(from); from.pipe(to).pipe(from); for (const x of [from, to]) x.on("error", () => {}).on("close", () => { from.destroy(); to.destroy(); }); });
  const port = await new Promise<number>((ok) => relay.listen(0, "127.0.0.1", () => ok((relay.address() as AddressInfo).port)));
  const read = watchConfig(L.home), intake = createIntake({ client: "claude", config: read, startDir: L.folder }), box = new Outbox({ dir: paths(L.home).outbox, port: () => port, key: () => L.config.key, hello: () => ({ client: "claude", sessions: intake.sessions() }), ...(retryMs && { retryMs }) }); boxes.push(box);
  box.add(intake.accept({ key: L.config.key, session_id: "one", prompt_id: "t", hook_event_name: "UserPromptSubmit" })); await until(() => count(c, "turns", "outcome = 'running'") === 1);
  return { made: () => sockets.size, cut: () => { for (const x of sockets) x.destroy(); }, finish: async () => { await box.close(); await until(() => count(c, "turns", "outcome = 'unclosed'") === 1); relay.close(); } };
}
const stillOpen = (c: Collector) => { expect(count(c, "events", "kind = 'session.closed'")).toBe(0); expect(count(c, "turns", "outcome = 'running'")).toBe(1); };
test.concurrent("세션은 살아 있는데 연결만 끊기면 종료로 기록하지 않는다", async () => {
  const L = await lab(), c = await startCollector({ home: L.home, batchMs: 5 }); running.push(c); const link = await relayed(L, c); // 기다리는 시간은 실제 값을 쓴다
  for (let i = 0; i < 2; i++) { const before = link.made(); link.cut(); await until(() => link.made() > before); }
  await new Promise((r) => setTimeout(r, 3_500)); stillOpen(c); await link.finish();
});
test.concurrent("수집기가 멈춰 있던 사이에 다시 연결한 세션도 종료로 기록하지 않는다", async () => {
  const L = await lab(), c = await L.start({ closeMs: 400 }), link = await relayed(L, c, 50); link.cut(); await until(() => c.stats().links === 0);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 430); // 기다리는 시간이 막 지날 때까지 아무 일도 못 한다
  await new Promise((r) => setTimeout(r, 900)); stillOpen(c); await link.finish();
});
test.concurrent("보내는 도중에 재연결 시각이 지나도 그 전송이 실패하면 다시 보낸다", async () => {
  // 한 번에 500건씩 보낸다. 첫 묶음의 연결이 닫히는 순간 둘째 묶음은 이미 다른 연결로 가는 중이다.
  let n = 0; const server = http.createServer((req, res) => void req.resume().on("end", () => { n++; if (n === 1) res.writeHead(200, { connection: "close" }).end('{"stored":500,"held":0}'); else if (n === 2) setTimeout(() => res.destroy(), 300); else res.destroy(); }));
  const port = await new Promise<number>((ok) => server.listen(0, "127.0.0.1", () => ok((server.address() as AddressInfo).port))), box = new Outbox({ dir: tempDir(), port: () => port, key: () => "k", hello: () => ({ client: "claude", sessions: [] }), retryMs: 50 }); boxes.push(box);
  box.add(Array.from({ length: 501 }, () => ({}) as never)); await until(() => n >= 3); server.close(); expect(n).toBeGreaterThanOrEqual(3);
});
test.concurrent("다시 연결하는 간격은 실패 한 번에 두 배씩만 늘어난다", async () => {
  let tries = 0; const refuse = createServer((s) => { tries++; s.destroy(); }), port = await new Promise<number>((ok) => refuse.listen(0, "127.0.0.1", () => ok((refuse.address() as AddressInfo).port)));
  const box = new Outbox({ dir: tempDir(), port: () => port, key: () => "k", hello: () => ({ client: "claude", sessions: [] }), retryMs: 20 }); boxes.push(box); box.connect();
  await until(() => tries >= 7, 8_000); refuse.close(); expect(tries).toBeGreaterThanOrEqual(7); // 20ms부터 두 배씩이면 1.3초, 네 배씩이면 10초가 넘는다
});
test.concurrent("수집기가 꺼져 있던 동안의 훅 이벤트는 켜면 모두 들어온다", async () => {
  const L = await lab(), s = L.session("one"); for (const e of turnOf(20)) s.hook(e); expect(L.files().length).toBeGreaterThan(0);
  const c = await L.start(); await until(() => count(c, "calls") === 20); expect(count(c, "events", "kind = 'tool.started'")).toBe(20); await until(() => L.files().length === 0);
});
test.concurrent("다른 프로그램이 같은 포트에서 200으로 답해도 보관 파일을 지우지 않는다", async () => {
  const http = await import("node:http"), L = await lab(); let asked = 0; const other = http.createServer((q, r) => { asked++; q.resume(); r.end("ok"); }); await new Promise<void>((ok) => other.listen(L.config.port, "127.0.0.1", ok));
  const s = L.session("one"); for (const e of turnOf(3)) s.hook(e); await until(() => asked >= 2); expect(L.files().length).toBe(1);
  other.closeAllConnections(); await new Promise((ok) => other.close(ok)); const c = await L.start(); await until(() => count(c, "calls") === 3); await until(() => L.files().length === 0); expect(count(c, "turns", "outcome = 'completed'")).toBe(1);
});
test.concurrent("수집용 서버가 보내지 못하고 죽어도 파일에서 읽어 온다", async () => {
  const L = await lab(), s = L.session("one"); for (const e of turnOf(5)) s.hook(e); await s.box.close(1); expect(L.files().length).toBe(1);
  writeFileSync(join(paths(L.home).outbox, L.files()[0]!), readFileSync(join(paths(L.home).outbox, L.files()[0]!), "utf8") + '{"v":1,"id":"e_12'); // 쓰다 만 마지막 줄
  const c = await L.start(); await until(() => count(c, "calls") === 5); await until(() => L.files().length === 0); // 저장했다는 답을 받은 뒤에 파일을 지운다
});
test.concurrent("수집기를 껐다 켜도 빠지거나 두 번 세지 않고, 꺼진 구간을 남긴다", async () => {
  const L = await lab(), s = L.session("one"); let c = await L.start(), sent = 0;
  const send = () => { for (let i = 0; i < 10; i++) s.hook({ hook_event_name: "PreToolUse", tool_use_id: `x${sent++}`, tool_name: "Read", tool_input: {} }); };
  for (let round = 0; round < 3; round++) { send(); await c.stop(); send(); c = await L.start(); send(); }
  await until(() => count(c, "events", "kind = 'tool.started'") === sent); expect(count(c, "calls")).toBe(sent);
});
test.concurrent("수집기가 꺼진 사이에 턴 도중 끝난 세션은 실행 중으로 남지 않고, 살아 있는 세션은 닫지 않는다", async () => {
  const L = await lab(), first = await L.start({ closeMs: 60_000 }), dead = L.session("dead"), alive = L.session("alive"), // 느린 PC에서 연결이 잠깐 끊겨도 첫 수집기가 닫지 않게 하고, 둘째 수집기는 살아 있는 세션이 다시 연결할 때까지(Windows에서 2초쯤) 넉넉히 기다린다
    open = { hook_event_name: "PreToolUse", tool_use_id: "x", tool_name: "Read", tool_input: {} };
  for (const s of [dead, alive]) { s.hook({ hook_event_name: "UserPromptSubmit" }); s.hook(open); } await until(() => count(first, "calls", "outcome = 'running'") === 2);
  await first.stop(); await dead.box.close(1); const c = await L.start({ unseenMs: 5_000 }), key = { dead: dead.intake.sessions()[0]!, alive: alive.intake.sessions()[0]! };
  const of = (name: keyof typeof key, column: string, table = "sessions") => (c.store.db.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${table === "sessions" ? "key" : "session"} = ?`).get(key[name]) as { v: unknown }).v;
  await until(() => of("dead", "closed_at") !== null); expect(of("dead", "closed_at")).toBe(of("dead", "last_at")); expect(of("dead", "outcome", "turns")).toBe("unclosed"); expect(of("dead", "outcome", "calls")).toBe("unclosed");
  await new Promise((r) => setTimeout(r, 700)); expect(of("alive", "closed_at")).toBe(null); expect(of("alive", "outcome", "turns")).toBe("running"); expect(count(c, "events", "kind = 'session.closed'")).toBe(1);
  dead.box.add(dead.intake.accept({ key: L.config.key, session_id: "dead", prompt_id: "dead-turn", hook_event_name: "PostToolUse", tool_use_id: "x", tool_name: "Read" })); // 잘못 닫았던 것이라면 다음 훅이 되돌린다
  await until(() => of("dead", "outcome", "calls") === "success"); expect(of("dead", "outcome", "turns")).toBe("running"); expect(of("dead", "closed_at")).toBe(null);
});
test.concurrent("오래 꺼져 있으면 한도를 넘은 만큼 오래된 것부터 버리고 건수를 남긴다", async () => {
  const L = await lab(), s = L.session("one", "claude", 2_000, 10_000); for (let i = 0; i < 200; i++) s.hook({ hook_event_name: "PreToolUse", tool_use_id: `x${i}`, tool_name: "Read", tool_input: {} });
  const c = await L.start(); await until(() => L.files().length === 0 && count(c, "gaps", "dropped > 0") > 0); const lost = (c.store.db.prepare("SELECT sum(dropped) AS n FROM gaps").get() as { n: number }).n;
  await until(() => count(c, "events") + lost === 201); expect(lost).toBeGreaterThan(100); // 세션 연결 이벤트 1건 포함
  expect(count(c, "events", `call = '${createFilter({ secret: Buffer.from(L.config.secret, "hex") }).id("c", "x199")}'`)).toBe(1); // 최근 것이 남는다
});

describe("OTel", () => {
  const result = (session: string, call: string) => otlp("codex_exec", "codex.tool_result", { "conversation.id": session, call_id: call, tool_name: "exec_command", success: "true", duration_ms: "5", output: "비밀", arguments: "비밀", originator: "codex_exec" });
  test.concurrent("훅보다 먼저 온 기록은 세션이 확인될 때까지 메모리에서만 기다린다", async () => {
    const L = await lab(), c = await L.start(), s = L.session("one", "codex"); await L.post("/otlp/v1/logs", result("one", "c0")); expect(count(c, "events")).toBe(0); expect(c.stats().held).toBeGreaterThan(0);
    for (const e of turnOf(1)) s.hook(e); await until(() => count(c, "calls", "outcome = 'success' AND duration_ms = 5") === 1); expect(c.stats().held).toBe(0);
    expect(c.store.db.prepare("SELECT surface FROM sessions").get()).toEqual({ surface: "exec" });
  });
  test.concurrent("Claude의 기록은 서비스 이름이 아니라 이벤트 이름으로 알아본다", async () => {
    const L = await lab(), c = await L.start(), send = (service: string, name: string, title: string) => L.post("/otlp/v1/logs", otlp(service, "api_request", { "session.id": name, "prompt.id": `${name}-turn`, request_id: `r-${name}`, model: "m", input_tokens: "7", output_tokens: "3" }, Date.now(), title));
    const places = { terminal: "claude-code", app: "claude-code-desktop", renamed: "my-team" }; for (const name of [...Object.keys(places), "stranger"]) for (const e of turnOf(0)) L.session(name).hook(e); await until(() => count(c, "sessions") === 4);
    for (const [name, service] of Object.entries(places)) await send(service, name, "claude_code.api_request"); await send("claude-code", "stranger", "other.api_request");
    await until(() => count(c, "turns", "requests = 1 AND input_tokens = 7") === 3); expect(count(c, "turns", "requests = 0")).toBe(1);
  });
  test.concurrent("허용하지 않은 세션의 기록은 저장하지 않는다", async () => { const L = await lab(), c = await L.start(); await L.post("/otlp/v1/logs", result("stranger", "c0")); await new Promise((r) => setTimeout(r, 200)); expect(count(c, "events")).toBe(0); });
  test.concurrent("Codex 하위 에이전트의 기록은 부모 세션에 붙는다", async () => {
    const L = await lab(), c = await L.start(), s = L.session("one", "codex"); await L.post("/otlp/v1/logs", result("child", "c9"));
    s.hook({ hook_event_name: "UserPromptSubmit" }); s.hook({ hook_event_name: "SubagentStart", turn_id: "sub", agent_id: "child", agent_type: "worker" }); s.hook({ hook_event_name: "PreToolUse", turn_id: "sub", tool_use_id: "c9", tool_name: "Bash", tool_input: { command: "ls" } });
    await until(() => count(c, "calls", "outcome = 'success' AND agent IS NOT NULL AND command = 'read'") === 1); expect(count(c, "sessions")).toBe(1); expect(count(c, "turns", "trigger = 'agent'")).toBe(1);
  });
  test.concurrent("다시 전송된 기록은 한 번만 센다", async () => { const L = await lab(), c = await L.start(), s = L.session("one", "codex"); for (const e of turnOf(1)) s.hook(e); await until(() => count(c, "calls") === 1); const body = result("one", "c0"); for (let i = 0; i < 5; i++) await L.post("/otlp/v1/logs", body); expect(count(c, "events", "kind = 'tool.finished' AND source = 'otel'")).toBe(1); });
});

describe("켜고 끄기", () => {
  const change = (L: { home: string }, edit: (c: Config, p: Project) => void) => { const c = readConfig(L.home)!; edit(c, c.projects[0]!); writeConfig(L.home, c); };
  test.concurrent("끄면 열려 있던 세션도 바로 멈추고, 켜면 다시 기록한다", async () => {
    const L = await lab(), c = await L.start(), s = L.session("one", "codex"), pre = (id: string, turn_id = "one-turn") => s.hook({ hook_event_name: "PreToolUse", prompt_id: turn_id, turn_id, tool_use_id: id, tool_name: "Read", tool_input: {} });
    expect(pre("a")).toHaveLength(2); await until(() => count(c, "calls") === 1);
    change(L, (_, p) => { p.off_at = Date.now(); }); await new Promise((r) => setTimeout(r, 5)); expect(pre("b")).toEqual([]);
    await L.post("/otlp/v1/logs", otlp("codex_exec", "codex.tool_result", { "conversation.id": "one", call_id: "b", tool_name: "x", success: "true", duration_ms: "1" })); expect(count(c, "calls")).toBe(1);
    await until(() => count(c, "calls", "outcome = 'unclosed'") === 1); expect(count(c, "sessions", "closed_at IS NOT NULL")).toBe(1); // 끈 뒤는 볼 수 없으므로 실행 중으로 남기지 않는다
    change(L, (_, p) => { p.off_at = null; }); expect(pre("c", "later").map((e) => e.kind)).toEqual(["session.attached", "tool.started"]); await until(() => count(c, "calls") === 2);
    expect(count(c, "turns", "trigger IS NULL")).toBe(2); expect(pre("e", "later")).toHaveLength(1); // 꺼 둔 사이에 시작한 턴이므로 입력이 없었다고 하지 않는다
    change(L, (x) => { x.paused_at = Date.now(); }); await new Promise((r) => setTimeout(r, 5)); expect(pre("d")).toEqual([]);
  });
  test.concurrent("세션을 연 뒤에 허용해도 그때부터 기록한다", async () => { const L = await lab(), s = L.session("one"); change(L, (c) => { c.projects = []; }); expect(s.hook({ hook_event_name: "Stop" })).toEqual([]); change(L, (c) => { addProject(c, L.folder, "alpha"); }); expect(s.hook({ hook_event_name: "Stop" })).toHaveLength(2); });
  test.concurrent("등록하기 전이나 꺼 둔 동안에 일어난 OTel은 기다리고 있었거나 켠 뒤에 도착해도 저장하지 않는다", async () => {
    const L = await lab(), c = await L.start(), stored = () => count(c, "events", "source = 'otel' AND kind = 'tool.finished'"), tick = async () => { const at = Date.now(); await new Promise((r) => setTimeout(r, 5)); return at; };
    const send = (session: string, call: string, at = Date.now()) => L.post("/otlp/v1/logs", otlp("codex_exec", "codex.tool_result", { "conversation.id": session, call_id: call, tool_name: "x", success: "true", duration_ms: "1" }, at));
    const open = async (name: string) => { expect(L.session(name, "codex").hook({ hook_event_name: "UserPromptSubmit" })).toHaveLength(2); await until(() => c.stats().held === 0); };
    change(L, (x) => { x.projects = []; }); await send("one", "waiting"); expect(c.stats().held).toBeGreaterThan(0); const before = await tick();
    change(L, (x) => { addProject(x, L.folder, "alpha"); }); await open("one"); await send("one", "late", before); expect(stored()).toBe(0); await send("one", "recorded"); expect(stored()).toBe(1);
    const on = await tick(); change(L, (_, p) => { p.off_at = Date.now(); }); await send("two", "waiting-off"); const off = await tick();
    change(L, (_, p) => { p.was_off = [p.off_at!, Date.now()]; p.off_at = null; }); await open("two"); await send("one", "late-off", off); expect(stored()).toBe(1); await send("one", "late-on", on); expect(stored()).toBe(2); // 끄기 전에 일어난 것은 늦게 와도 받는다
    const paused = await tick(); await tick(); change(L, (x) => { x.was_paused = [paused, Date.now()]; }); await send("one", "late-pause", paused); expect(stored()).toBe(2); await send("two", "resumed"); expect(stored()).toBe(3);
    change(L, (_, p) => { p.created_at = Date.now() + 3_600_000; }); await send("one", "clock"); expect(stored()).toBe(4); // PC 시계가 뒤로 맞춰져도 기록은 이어진다
  });
  test.concurrent("설정이 사라지면 기록하지 않는다", async () => { const L = await lab(), s = L.session("one"); expect(s.hook({ hook_event_name: "Stop" })).toHaveLength(2); rmSync(paths(L.home).config); expect(s.hook({ hook_event_name: "Stop" })).toEqual([]); });
  test.concurrent("프로젝트를 지우면 보관 파일에 있던 것까지 사라진다", async () => {
    const L = await lab(), c = await L.start(), s = L.session("one"); for (const e of turnOf(2)) s.hook(e); await until(() => count(c, "calls") === 2);
    expect((await L.post("/v1/delete", { project: L.project.id })).status).toBe(409); change(L, (x) => { x.projects = []; });
    mkdirSync(paths(L.home).outbox, { recursive: true }); expect(await (await L.post("/v1/delete", { project: L.project.id })).json()).toMatchObject({ events: expect.any(Number) });
    for (const t of ["events", "calls", "turns", "sessions", "projects"]) expect(count(c, t)).toBe(0); s.hook({ hook_event_name: "Stop" }); await new Promise((r) => setTimeout(r, 200)); expect(count(c, "events")).toBe(0);
  });
});

test.concurrent("수집용 서버: 키가 틀린 입력은 버리고, 같은 입력의 반복을 센다", async () => {
  const L = await lab(), { intake } = L.session("one"), base = { key: L.config.key, session_id: "one", prompt_id: "t", hook_event_name: "PreToolUse", tool_name: "Bash" };
  expect(intake.accept({ ...base, key: "x", tool_use_id: "0" })).toEqual([]); expect(intake.accept(undefined)).toEqual([]);
  const times = (input: unknown, more = {}) => intake.accept({ ...base, tool_use_id: "1", tool_input: input, ...more }).at(-1)!.repeat;
  expect(times('{"command":"npm test","description":"a"}')).toBe(1); expect(times('{"command":"npm test","description":"b"}')).toBe(2); expect(times('{"command":"npm test -- x"}')).toBe(1); // 설명만 다르면 같은 명령이다
  expect(times({ a: 1, b: { c: 2, d: 3 } }, { tool_name: "mcp__x__y" })).toBe(1); expect(times({ b: { d: 3, c: 2 }, a: 1 }, { tool_name: "mcp__x__y" })).toBe(2); expect(times({ a: 1, b: { c: 2, d: 3 } }, { tool_name: "mcp__x__z" })).toBe(1);
  expect(times('{"command":"npm test"}', { session_id: "two" })).toBe(1); // 세션이 다르면 따로 센다
});
