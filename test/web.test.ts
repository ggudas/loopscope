import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import type { AlertPage, Change, Connection, SessionPage, ToolStats, TurnDetail, UsageStats } from "../src/api.ts";
import { HEADER, addProject, readConfig, writeConfig } from "../src/config.ts";
import { VIEW_HEADER, viewKey } from "../src/web.ts";
import { tempDir, until } from "./helpers.ts";
import { lab, otlp, turnOf, type Collector } from "./lab.ts";

const webDir = join(tempDir(), "web"); mkdirSync(join(webDir, "assets"), { recursive: true });
writeFileSync(join(webDir, "index.html"), "<!doctype html><title>LoopScope</title>"); writeFileSync(join(webDir, "assets", "index-AbC_12-x.js"), "1"); writeFileSync(join(webDir, "..", "secret.txt"), "비밀");

async function web(more = {}) {
  const L = await lab(), c = await L.start({ webDir, ...more }), base = `http://127.0.0.1:${L.config.port}`, key = viewKey(L.config.secret);
  const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers: { [VIEW_HEADER]: key, ...headers } });
  const json = async <T>(path: string) => await (await get(path)).json() as T;
  // 브라우저가 스스로 붙이는 헤더(Host, Sec-Fetch-Site)는 fetch로 넣을 수 없어 직접 보낸다.
  const raw = (path: string, headers: Record<string, string>, method = "GET") => new Promise<{ status: number; body: string }>((ok) => { http.request({ host: "127.0.0.1", port: L.config.port, path, method, headers: { [VIEW_HEADER]: key, ...headers } }, (r) => { let body = ""; r.setEncoding("utf8").on("data", (d: string) => { body += d; if (path === "/v1/changes") r.destroy(); }).on("close", () => ok({ status: r.statusCode!, body })); }).end(); });
  const listen = async (headers = {}) => { const r = await get("/v1/changes", headers), seen: Change[] = [], state = { ended: false }; void (async () => { let rest = ""; try { for await (const part of r.body!.pipeThrough(new TextDecoderStream())) { rest += part; const lines = rest.split("\n\n"); rest = lines.pop()!; for (const l of lines) if (l.startsWith("data: ")) seen.push(JSON.parse(l.slice(6)) as Change); } } catch { /* 끊겼다 */ } state.ended = true; })(); return { r, seen, state }; };
  return { L, c, base, key, get, json, raw, listen };
}
const VIEWS = ["/v1/sessions", "/v1/sessions/s_0000000000000000", "/v1/sessions/s_0000000000000000/turns/latest", "/v1/tools", "/v1/usage", "/v1/alerts", "/v1/connection", "/v1/changes"];

describe("누가 볼 수 있나", () => {
  let W: Awaited<ReturnType<typeof web>>;
  beforeAll(async () => { W = await web(); });
  test("화면 키와 수집용 키는 서로의 주소에서 통하지 않는다", async () => {
    for (const path of VIEWS) { expect((await W.get(path, { [VIEW_HEADER]: "" })).status, path).toBe(401); expect((await W.get(path, { [VIEW_HEADER]: W.L.config.key, [HEADER]: W.L.config.key })).status, path).toBe(401); }
    for (const path of ["/v1/stop", "/v1/delete", "/v1/invite", "/ingest", "/otlp/v1/logs"]) expect((await W.L.post(path, {}, { [HEADER]: W.key, [VIEW_HEADER]: W.key })).status, path).toBe(401);
    expect((await W.get("/v1/status")).status).toBe(401); expect(W.key).not.toBe(W.L.config.key); expect((await W.get("/v1/connection")).status).toBe(200);
  });
  test("다른 웹페이지에서 온 요청은 키가 맞아도 거절하고, 우리 화면에서 온 요청은 받는다", async () => {
    const own = `127.0.0.1:${W.L.config.port}`, status = async (path: string, headers: Record<string, string>) => (await W.raw(path, headers)).status;
    for (const path of ["/v1/sessions", "/", "/assets/index-AbC_12-x.js"]) {
      expect(await status(path, { origin: "http://localhost:3000" })).toBe(403); expect(await status(path, { origin: "null" })).toBe(403); expect(await status(path, { host: "evil.example" })).toBe(403); expect(await status(path, { host: `evil.example:${W.L.config.port}`, origin: `http://evil.example:${W.L.config.port}` })).toBe(403);
      expect(await status(path, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" })).toBe(403); expect(await status(path, { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" })).toBe(403); // 포트만 다른 주소도 same-site다
      expect(await status(path, { host: own, origin: `http://${own}`, "sec-fetch-site": "same-origin" })).toBe(200);
    }
    expect(await status("/", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" })).toBe(200); expect(await status("/v1/sessions", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" })).toBe(403);
  });
  test("일회용 코드는 한 번만, 2분 안에만 통한다", async () => {
    let at = Date.now(); const T = await web({ now: () => at }), invite = async () => (await (await T.L.post("/v1/invite", {})).json() as { code: string }).code;
    const enter = async (code: unknown, headers = {}) => { const r = await fetch(`${T.base}/v1/enter`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ code }) }); return [r.status, r.ok ? (await r.json() as { key: string }).key : null]; };
    const code = await invite(); expect(await enter("틀린코드")).toEqual([403, null]); expect(await enter(undefined)).toEqual([403, null]); expect(await enter(code, { origin: "http://localhost:3000" })).toEqual([403, null]);
    expect(await enter(code, { origin: T.base })).toEqual([200, T.key]); expect(await enter(code)).toEqual([403, null]); const late = await invite(); at += 121_000; expect(await enter(late)).toEqual([403, null]);
  });
  test("화면 파일은 정해진 폴더 안의 것만, 다른 곳의 스크립트를 막는 머리말과 함께 준다", async () => {
    const r = await W.get("/", { [VIEW_HEADER]: "" }); expect([r.status, r.headers.get("content-type"), r.headers.get("cache-control")]).toEqual([200, "text/html; charset=utf-8", "no-cache"]); expect(r.headers.get("content-security-policy")).toMatch(/default-src 'none'.*script-src 'self'.*frame-ancestors 'none'/); expect(r.headers.get("content-security-policy")).not.toMatch(/unsafe|http/);
    const js = await W.get("/assets/index-AbC_12-x.js"); expect([js.status, js.headers.get("content-type"), await js.text()]).toEqual([200, "text/javascript; charset=utf-8", "1"]);
    for (const path of ["/assets/..%2f..%2fsecret.txt", "/assets/%2e%2e", "/assets/..%5c..%5csecret.txt", "/assets/none.js", "/assets/", "/assets/a/b.js"]) { const x = await W.raw(path, {}); expect([401, 404], path).toContain(x.status); expect(x.body).not.toContain("비밀"); }
    const empty = await web({ webDir: join(webDir, "없음") }), no = await empty.get("/"); expect([no.status, await no.text()]).toEqual([404, "화면 파일이 없습니다. LoopScope를 다시 빌드하세요."]);
  });
});

test("조회 결과가 저장한 기록과 맞고, 원문과 경로, 원본 ID가 없다", async () => {
  const W = await web(), s = W.L.session("원본-세션-이름"), at = Date.now();
  s.hook({ hook_event_name: "SessionStart", source: "startup", model: "claude-opus-5-6" }); for (const e of turnOf(3)) s.hook({ ...e, transcript_path: join(W.L.folder, "대화.jsonl") });
  await W.L.post("/otlp/v1/logs", otlp("claude-code", "api_request", { "session.id": "원본-세션-이름", "prompt.id": "원본-세션-이름-turn", model: "claude-opus-5-6", input_tokens: 10, output_tokens: 5, duration_ms: 40, request_id: "req_1", query_source: "repl_main_thread" }, at, "claude_code.api_request"));
  await until(async () => (await W.json<SessionPage>("/v1/sessions")).items[0]?.latest?.outcome === "completed" && (await W.json<UsageStats>("/v1/usage?days=1")).total.requests === 1); // OTel은 훅과 따로 온다
  const page = await W.json<SessionPage>("/v1/sessions"), id = page.items[0]!.id; expect(page.items[0]).toMatchObject({ number: 1, alias: "alpha", client: "claude", turns: 1, tool_calls: 3 });
  const turn = await W.json<TurnDetail>(`/v1/sessions/${id}/turns/latest?show=tools`), tools = await W.json<ToolStats>("/v1/tools?days=1"), about = await W.json<Connection>("/v1/connection"), usage = await W.json<UsageStats>("/v1/usage?days=1"), alerts = await W.json<AlertPage>("/v1/alerts?days=1");
  expect(usage).toMatchObject({ days: 1, asked: 1, total: { requests: 1, input_tokens: 10, output_tokens: 5 }, models: [{ client: "claude", name: "claude-opus-5-6" }], projects: [{ alias: "alpha" }], heaviest: [{ session: id, number: 1, turn_number: 1 }] }); expect(alerts).toMatchObject({ days: 1, items: [], trends: [] });
  expect(turn).toMatchObject({ total: 3, show: "tools", count: { tools: 3 }, turn: { tool_calls: 3 } }); expect(turn.calls.map((c) => [c.name, c.command])).toEqual([["Bash", "test"], ["Bash", "test"], ["Bash", "test"]]); expect(tools.rows).toMatchObject([{ name: "Bash", calls: 3 }]);
  expect(about).toMatchObject({ collector: { sessions_open: 1 }, clients: [{ client: "claude", connected: false, hook_at: expect.any(Number) }, { client: "codex", hook_at: null }], projects: [{ alias: "alpha", recording: true, retention_days: 14, calls: 3 }] });
  const all = JSON.stringify([page, turn, tools, about, usage, alerts, await W.json(`/v1/sessions/${id}`)]);
  for (const secret of ["비밀", "npm test", "원본", "대화", W.L.folder, W.L.home, W.L.folder.split(/[\\/]/).at(-1)!, W.L.config.key, W.L.config.secret, W.key]) expect(all.includes(secret) || all.includes(JSON.stringify(secret).slice(1, -1)), secret).toBe(false);
});
test("휴대폰 알림의 상태와 하루 한도를 주되, EchoLoop의 위치는 주지 않는다", async () => {
  const W = await web(), about = async () => (await W.json<Connection>("/v1/connection")).notify, limit = async (more = "") => (await W.json<UsageStats>(`/v1/usage?days=1${more}`)).limit; expect(await about()).toBeNull(); expect(await limit()).toBeUndefined();
  const set = (on_at: number | null) => writeConfig(W.L.home, { ...readConfig(W.L.home)!, notify: { on_at, echoloop: join(W.L.home, "비밀-위치.js"), findings: false, done: null, tokens: 5_000, daily: "21:00", weekly: null } }); set(Date.now());
  expect(await about()).toEqual({ on: true, findings: false, done: null, tokens: 5_000, daily: "21:00", weekly: null, sent_at: null, failed_at: null }); expect(await limit()).toBe(5_000); expect(await limit("&client=claude")).toBeUndefined(); expect((await W.json<UsageStats>("/v1/usage?days=7")).limit).toBeUndefined();
  const other = readConfig(W.L.home)!; addProject(other, W.L.home, "beta"); writeConfig(W.L.home, other); expect(await limit(`&project=${W.L.project.id}`)).toBeUndefined(); expect(await limit()).toBe(5_000); set(null); expect((await about())!.on).toBe(false); expect(await limit()).toBeUndefined();
});
test("없는 ID, 등록하지 않은 프로젝트, 형식이 틀린 값에 오류를 내지 않는다", async () => {
  const W = await web(), missing = async (path: string) => { const r = await W.get(path); return [r.status, await r.text()]; };
  for (const path of ["/v1/sessions/s_0000000000000000", "/v1/sessions/x/turns/y", "/v1/sessions?project=p_ffffffff", "/v1/tools?project=x", "/v1/usage?project=x", "/v1/alerts?project=p_ffffffff"]) expect(await missing(path), path).toEqual([404, ""]);
  for (const path of ["/v1/sessions?limit=-5&before=x&client=other&q=%25", "/v1/tools?days=abc", "/v1/tools?days=99999&client=codex", "/v1/usage?days=abc&client=other", "/v1/usage?days=99999&client=codex", "/v1/alerts?days=-1&limit=1e9", "/v1/alerts?limit=x&client=claude", `/v1/sessions?project=${W.L.project.id}&limit=1e9`, "/v1/sessions?q=a&q=b"]) expect((await W.get(path)).status, path).toBe(200);
  for (const path of ["tools", "usage", "alerts"]) expect((await W.json<ToolStats>(`/v1/${path}?days=99999`)).days, path).toBe(400);
});

describe("바뀐 것 알리기", () => {
  test("저장하고 나서 바뀐 세션을 알리고, 이어진 변화는 모아 보낸다", async () => {
    const W = await web(), { r, seen } = await W.listen(), s = W.L.session("one"); expect(r.headers.get("content-type")).toContain("text/event-stream");
    const from = Date.now(); for (const e of turnOf(30)) { s.hook(e); await new Promise((ok) => setTimeout(ok, 5)); }
    const id = await until(async () => { const [x] = (await W.json<SessionPage>("/v1/sessions")).items; return x?.latest?.outcome === "completed" && x.id; }); await until(() => seen.length > 0);
    await new Promise((ok) => setTimeout(ok, 300)); expect(seen.length).toBeLessThanOrEqual(2 + Math.ceil((Date.now() - from) / 150)); expect(new Set(seen.flatMap((c) => c.sessions))).toEqual(new Set([id])); // 이벤트 62건
    const before = seen.length; writeConfig(W.L.home, { ...readConfig(W.L.home)!, paused_at: Date.now() }); await until(() => seen.slice(before).some((c) => c.sessions === "all")); // 기록을 멈춘 것도 화면에 반영한다
  });
  test("새 신호 없이 시간만 지나서 걸린 이상 징후도 저장하고 알린다", async () => {
    let ahead = 0; const W = await web({ now: () => Date.now() + ahead, recheckMs: 50 }), s = W.L.session("one"), page = () => W.json<AlertPage>("/v1/alerts?days=1"); s.hook({ hook_event_name: "UserPromptSubmit" });
    await until(async () => (await W.json<SessionPage>("/v1/sessions")).items[0]?.latest?.outcome === "running"); await new Promise((ok) => setTimeout(ok, 200)); expect((await page()).items).toEqual([]);
    const { seen } = await W.listen(); ahead = 11 * 60_000; const [found] = await until(async () => { const { items } = await page(); return items.length && items; }); expect(found).toMatchObject({ rule: "silent", alias: "alpha", number: 1, turn_number: 1, ended_at: null });
    await until(() => seen.some((c) => c.sessions !== "all" && c.sessions.includes(found!.session))); const before = seen.length; await new Promise((ok) => setTimeout(ok, 400)); expect(seen.length).toBe(before); // 달라진 것이 없으면 다시 알리지 않는다
  });
  test("화면을 닫으면 자리를 비우고, 수집기가 꺼지면 연결이 끊긴다", async () => {
    const W = await web(), stop = new AbortController(), first = fetch(`${W.base}/v1/changes`, { headers: { [VIEW_HEADER]: W.key }, signal: stop.signal }); await first; const { state } = await W.listen();
    const many = await Promise.all(Array.from({ length: 14 }, () => W.listen())); expect(many.every((m) => m.r.status === 200)).toBe(true); expect((await W.get("/v1/changes")).status).toBe(503);
    stop.abort(); const again = await until(async () => { const r = await W.get("/v1/changes"); return r.status === 200 && r; }); expect(again.status).toBe(200); await W.c.stop(); await until(() => state.ended);
  });
});
