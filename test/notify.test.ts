// 휴대폰 알림: 무엇을 언제 보내는지, 같은 일을 두 번 보내지 않는지, EchoLoop이 답하지 않을 때도 괜찮은지
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import type { NotifyChoice } from "../src/api.ts";
import { HEADER, addProject, createConfig, paths, readConfig, writeConfig, type Config, type Notify } from "../src/config.ts";
import { deliver, findEchoLoop, type Delivery } from "../src/echoloop.ts";
import type { CleanEvent } from "../src/events.ts";
import { createNotifier, letter } from "../src/notify.ts";
import { Store } from "../src/store.ts";
import { C, R, T, event, tempDir, until } from "./helpers.ts";
import { lab as collectorLab } from "./lab.ts";

const MIN = 60_000, FAKE = join(import.meta.dirname, "fixtures/fake-echoloop.mjs"), S = (n: number) => `s_${n.toString(16).padStart(16, "0")}`;
const closing: { close: () => unknown }[] = []; afterAll(async () => { for (const x of closing.reverse()) await x.close(); });
const NOON = new Date(2026, 11, 31, 12, 0).getTime(); // 목요일
const NONE: NotifyChoice = { findings: false, done: null, tokens: null, daily: null, weekly: null };

// 시각을 마음대로 옮기는 알림. sent에는 보낸 문장이 쌓인다
function lab(choice: Partial<NotifyChoice>, { now = NOON, on_at = now - 60 * MIN } = {}) {
  const home = join(tempDir(), "home"), config = createConfig(21_000), alpha = addProject(config, tempDir(), "alpha"), beta = addProject(config, tempDir(), "beta"); alpha.created_at = beta.created_at = now - 40 * 86_400_000;
  config.notify = { ...NONE, ...choice, on_at, echoloop: FAKE }; writeConfig(home, config);
  const x = { t: now, answer: "sent" as Delivery | (() => Promise<Delivery>), sent: [] as string[], logs: [] as string[] }, store = new Store(paths(home).db, () => x.t); store.syncProjects(config.projects);
  const make = () => createNotifier({ home, store, config: () => config, now: () => x.t, log: (l) => x.logs.push(l), send: async (text) => { const a = x.answer, r = typeof a === "function" ? await a() : a; if (r === "sent" || r === "unknown") x.sent.push(text); return r; } });
  let notifier = make(); closing.push({ close: async () => { await notifier.close(0); store.close(); } });
  const go = async (ms = 0) => { x.t += ms; await notifier.tick(); return x.sent.splice(0); };
  return { ...x, get x() { return x; }, store, config, alpha, beta, go, notify: config.notify as Notify, restart: async () => { await notifier.close(0); notifier = make(); }, close: () => notifier.close(0), notifier: () => notifier, at: () => x.t };
}
type Lab = ReturnType<typeof lab>;
let n = 0;
// 턴 하나: 시작과, 도구 결과들. open이면 끝나지 않았다
const turn = (L: Lab, at: number, { tools = [], session = 1, ms = 60_000, open = false, outcome = "completed", project = L.alpha.id, client = "claude", tokens = 0, more = {} }: { tools?: ["success" | "error", string][]; session?: number; ms?: number; open?: boolean; outcome?: "completed" | "error" | "interrupted"; project?: string; client?: "claude" | "codex"; tokens?: number; more?: Partial<CleanEvent> } = {}) => {
  const who = { session: S(session), turn: T(++n), project, client }, list = [event("turn.started", at, { ...who, trigger: "user", ...more })];
  tools.forEach(([result, tool], i) => { const call = { ...who, call: C(n * 100 + i), tool }; list.push(event("tool.started", at + 1000 * (i + 1), call), event("tool.finished", at + 1000 * (i + 1) + 300, { ...call, outcome: result, evidence: "hook", ...(result === "error" && { error_type: "tool_error" }) })); });
  if (tokens) list.push(event("model.finished", at + 900, { ...who, source: "otel", request: R(n), model: "opus", outcome: "completed", duration_ms: 800, input_tokens: tokens, cached_tokens: 0, output_tokens: 0 }));
  if (!open) list.push(event("turn.ended", at + ms, { ...who, outcome, ...(outcome === "error" && { error_type: "rate_limit" }) }));
  L.store.append(list); return who;
};
const bad = (name: string, times: number) => Array.from({ length: times }, () => ["error", name] as ["error", string]);

describe("이상 징후", () => {
  test("한 번만 보내고, 어느 대화의 무엇인지만 적는다", async () => {
    const L = lab({ findings: true }); expect(await L.go()).toEqual([]); turn(L, L.at() - 20_000, { tools: bad("mcp__docs__search", 3), open: true });
    expect(await L.go()).toEqual(["**LoopScope · 이상 징후**\n- 연속 실패: docs 서버 3번\n  alpha S-1 · 턴 1 (Claude Code)"]); for (let i = 0; i < 30; i++) expect(await L.go(MIN)).toEqual([]);
    await L.restart(); expect(await L.go()).toEqual([]); expect(L.notifier().status()).toEqual({ sent_at: NOON, failed_at: null });
  });
  test("여러 건은 한 메시지로 묶고, 많으면 줄인다", async () => {
    const L = lab({ findings: true }); for (let i = 1; i <= 11; i++) turn(L, L.at() - 60_000 + i, { tools: bad(`mcp__s${i}__x`, 3), session: i, open: true, ...(i > 6 && { project: L.beta.id, client: "codex" as const }) });
    const [text, ...rest] = await L.go(); expect(rest).toEqual([]); expect(text!.split("\n")[0]).toBe("**LoopScope · 이상 징후 11건**"); expect(text!.match(/^- /gm)).toHaveLength(9); expect(text).toMatch(/- 그 밖에 3건$/); expect(text).toContain("beta S-1 · 턴 1 (Codex)"); expect(await L.go(6 * MIN)).toEqual([]);
  });
  test("5분 안에 또 생기면 기다렸다가 묶어 보낸다", async () => {
    const L = lab({ findings: true }); turn(L, L.at() - 20_000, { tools: bad("mcp__a__x", 3), open: true }); expect(await L.go()).toHaveLength(1);
    for (const i of [2, 3]) { turn(L, L.at() + MIN - 10_000, { tools: bad(`mcp__b${i}__x`, 3), session: i, open: true }); expect(await L.go(MIN)).toEqual([]); }
    const [text] = await L.go(3 * MIN); expect(text).toContain("이상 징후 2건"); expect(text).toContain("b2 서버"); expect(text).toContain("b3 서버");
  });
  test("같은 대화에서 같은 것이 되풀이되면 한 시간 동안은 다시 보내지 않는다", async () => {
    const L = lab({ findings: true }), again = () => turn(L, L.at() - 20_000, { tools: bad("mcp__a__x", 3), open: true }); again(); expect(await L.go()).toHaveLength(1);
    for (let i = 0; i < 5; i++) { L.x.t += 10 * MIN; again(); expect(await L.go()).toEqual([]); } L.x.t += 11 * MIN; expect(await L.go()).toEqual([]); again(); expect(await L.go()).toHaveLength(1);
  });
  test("지난 일과 켜기 전의 일은 보내지 않는다", async () => {
    const L = lab({ findings: true }, { on_at: NOON - 5 * MIN }); turn(L, NOON - 6 * MIN, { tools: bad("mcp__a__x", 3), open: true }); turn(L, NOON - 30 * MIN, { tools: bad("mcp__b__x", 3), session: 2, open: true }); expect(await L.go()).toEqual([]);
    turn(L, NOON + MIN, { tools: bad("mcp__c__x", 3), session: 3, open: true }); expect(await L.go(12 * MIN)).toEqual([]); // 절전에서 깼을 때
  });
  test("기다림은 지금도 이어질 때만 알린다", async () => {
    const L = lab({ findings: true }), wait = (session: number, call: string) => { const who = turn(L, L.at(), { session, open: true }); L.store.append([event("tool.started", L.at() + 1000, { ...who, call, tool: "AskUserQuestion" })]); return who; };
    const a = wait(1, C(9001)), b = wait(2, C(9002)); L.x.t += 5 * MIN + 2_000; L.store.append([event("tool.finished", L.at() - 500, { ...a, call: C(9001), tool: "AskUserQuestion", outcome: "success", evidence: "hook" })]); L.store.recheck(); void b;
    const [text] = await L.go(); expect(text).toBe("**LoopScope · 이상 징후**\n- 오래 기다림: AskUserQuestion 5분 1초째\n  alpha S-2 · 턴 1 (Claude Code)");
  });
  test("끄거나 멈춘 프로젝트, 고르지 않은 것은 보내지 않는다", async () => {
    const L = lab({ findings: true }), fail = (project: string, session: number) => turn(L, L.at() - 20_000, { tools: bad("mcp__a__x", 3), session, project, open: true }); L.alpha.off_at = NOON - 1; fail(L.alpha.id, 1); expect(await L.go()).toEqual([]); L.alpha.off_at = null;
    (L.config as Config).paused_at = NOON - 1; expect(await L.go()).toEqual([]); (L.config as Config).paused_at = null; L.notify.findings = false; expect(await L.go()).toEqual([]); L.notify.on_at = null; L.notify.findings = true; expect(await L.go()).toEqual([]);
    L.notify.on_at = NOON - 60 * MIN; expect(await L.go()).toHaveLength(1); delete (L.config as Config).notify; fail(L.beta.id, 2); expect(await L.go(6 * MIN)).toEqual([]);
  });
});

describe("작업 끝남", () => {
  test("정한 시간 넘게 걸린 내 요청만, 끝난 뒤 한 번 보낸다", async () => {
    const L = lab({ done: 30 }); turn(L, NOON - 31 * MIN, { tools: [["success", "Read"], ["error", "Bash"]], ms: 31 * MIN - 5_000, tokens: 12_345, client: "codex" }); turn(L, NOON - 20 * MIN, { session: 2, ms: 19 * MIN }); turn(L, NOON - 40 * MIN, { session: 3, ms: 39 * MIN, more: { trigger: "hook" } }); turn(L, NOON - 40 * MIN, { session: 4, ms: 39 * MIN, outcome: "interrupted" });
    expect(await L.go()).toEqual([]); expect(await L.go(10_000)).toEqual(["**LoopScope · 작업이 끝났습니다**\n- alpha S-1 · 턴 1 (Codex)\n- 30분 55초, 도구 2회 (실패 1회), 토큰 12,345"]); expect(await L.go(MIN)).toEqual([]);
  });
  test("오류로 끝난 작업은 이상 징후로 또 보내지 않는다", async () => {
    const L = lab({ done: 1, findings: true }); turn(L, NOON - 3 * MIN, { ms: 2 * MIN, outcome: "error" }); expect(await L.go()).toEqual(["**LoopScope · 작업이 오류로 끝났습니다**\n- alpha S-1 · 턴 1 (Claude Code)\n- 2분, 도구 0회\n- 사용량 제한"]); expect(await L.go(6 * MIN)).toEqual([]);
    turn(L, L.at() - 40_000, { session: 2, ms: 20_000, outcome: "error" }); expect(await L.go()).toEqual(["**LoopScope · 이상 징후**\n- 오류로 끝난 턴: 사용량 제한\n  alpha S-2 · 턴 1 (Claude Code)"]);
  });
});

describe("토큰 한도와 보고서", () => {
  test("하루 한도는 하루에 한 번만 알리고, 한도를 올리면 다시 센다", async () => {
    const L = lab({ tokens: 1_000_000 }); turn(L, NOON - 5 * MIN, { tokens: 900_000 }); expect(await L.go()).toEqual([]); turn(L, NOON, { tokens: 200_000, project: L.beta.id, session: 2 }); expect(await L.go(2 * MIN)).toEqual(["**LoopScope · 오늘 토큰이 정해 둔 한도를 넘었습니다**\n- 지금까지 1,100,000, 한도 1,000,000"]);
    turn(L, L.at(), { tokens: 900_000 }); expect(await L.go(2 * MIN)).toEqual([]); L.notify.tokens = 1_500_000; expect(await L.go(2 * MIN)).toHaveLength(1); L.x.t += 13 * 3_600_000; expect(await L.go()).toEqual([]); turn(L, L.at(), { tokens: 2_000_000 }); expect(await L.go(2 * MIN)).toHaveLength(1);
  });
  test("하루 보고는 정한 시각이 지나면 그날 것을 한 번 보낸다", async () => {
    const L = lab({ daily: "21:00" }); turn(L, NOON - 5 * MIN, { tokens: 5_000, tools: bad("mcp__a__x", 3) }); turn(L, NOON - 4 * MIN, { tokens: 2_000, session: 2, project: L.beta.id }); expect(await L.go(9 * 3_600_000 - MIN)).toEqual([]);
    const [text, ...rest] = await L.go(MIN); expect(rest).toEqual([]); expect(text).toBe("**LoopScope · 하루 보고 · 12월 31일 21:00까지**\n- 내 요청 2회, 모델 요청 2회, 도구 3회 (실패 3회)\n- 토큰 7,000\n- 프로젝트별 토큰: alpha 5,000, beta 2,000\n\n**이상 징후 1건**\n- 연속 실패: a 서버 3번\n  alpha S-1 · 턴 1 (Claude Code)"); expect(await L.go(2 * 3_600_000)).toEqual([]); expect(await L.go(21 * 3_600_000)).toEqual([]);
  });
  test("정한 시각에 PC가 꺼져 있었으면 다음에 켰을 때 그날 것만 보낸다. 켠 뒤에 처음 오는 시각부터 센다", async () => {
    const L = lab({ daily: "21:00" }); turn(L, NOON, { tokens: 5_000 }); L.x.t = new Date(2027, 0, 1, 8, 30).getTime(); turn(L, L.at() - 10 * MIN, { tokens: 9_999, session: 2 }); const [text] = await L.go(); expect(text).toContain("하루 보고 · 12월 31일**"); expect(text).toContain("내 요청 1회"); expect(text).toContain("토큰 5,000"); expect(text).not.toContain("9,999"); expect(await L.go(MIN)).toEqual([]);
    const M = lab({ daily: "11:00", weekly: "11:00" }, { on_at: NOON - MIN }); turn(M, NOON - 5 * MIN, { tokens: 5_000 }); expect(await M.go()).toEqual([]);
  });
  test("오전에 받는 하루 보고는 전날 것이고, 기록이 없는 날은 보내지 않는다", async () => {
    const L = lab({ daily: "09:00" }); turn(L, NOON, { tokens: 5_000 }); expect(await L.go(6 * 3_600_000)).toEqual([]); L.x.t = new Date(2027, 0, 1, 9, 0).getTime(); turn(L, L.at() - MIN, { tokens: 7_777, session: 2 }); const [text] = await L.go(); expect(text).toMatch(/^\*\*LoopScope · 하루 보고 · 12월 31일\*\*\n- 내 요청 1회/); expect(text).not.toContain("7,777");
    L.x.t = new Date(2027, 0, 5, 9, 0).getTime(); expect(await L.go()).toEqual([]);
  });
  test("주간 보고는 월요일에 지난 월요일부터 일요일까지를 보낸다", async () => {
    const monday = new Date(2027, 0, 4, 9, 0).getTime(), L = lab({ weekly: "09:00" }, { on_at: NOON - MIN }); for (const [d, tokens] of [[27, 1], [28, 10], [31, 100]] as const) turn(L, new Date(2026, 11, d, 10).getTime(), { tokens, session: d }); turn(L, monday - 30 * MIN, { tokens: 1_000, session: 40 });
    L.x.t = monday - MIN; expect(await L.go()).toEqual([]); const [text] = await L.go(MIN); expect(text).toContain("주간 보고 · 12월 28일~1월 3일 (7일)"); expect(text).toContain("토큰 110"); expect(await L.go(MIN)).toEqual([]); L.x.t += 6 * 86_400_000; expect(await L.go()).toEqual([]);
  });
});

describe("보내지 못할 때", () => {
  test("분명히 실패하면 간격을 늘리며 다시 하고, 그사이 끝난 일은 잊는다", async () => {
    const L = lab({ findings: true }); turn(L, NOON - 20_000, { tools: bad("mcp__a__x", 3), open: true }); L.x.answer = "failed"; let tries = 0; L.x.answer = async () => { tries++; return "failed"; };
    await L.go(); expect(tries).toBe(1); await L.go(15_000); expect(tries).toBe(1); await L.go(15_000); expect(tries).toBe(2); await L.go(45_000); expect(tries).toBe(2); await L.go(15_000); expect(tries).toBe(3); expect(L.notifier().status().failed_at).toBe(L.at()); L.x.answer = "sent"; expect(await L.go(2 * MIN)).toHaveLength(1); expect(L.x.logs.every((l) => l === "알림: EchoLoop이 보내지 못함")).toBe(true);
    turn(L, L.at(), { tools: bad("mcp__b__x", 3), session: 2, open: true }); L.x.answer = "missing"; await L.go(6 * MIN); L.x.answer = "sent"; expect(await L.go(20 * MIN)).toEqual([]); expect(L.x.logs.at(-1)).toBe("알림: EchoLoop을 찾지 못함");
  });
  test("보냈는지 모르면 다시 보내지 않는다", async () => { const L = lab({ findings: true }); turn(L, NOON - 20_000, { tools: bad("mcp__a__x", 3), open: true }); L.x.answer = "unknown"; expect(await L.go()).toHaveLength(1); expect(L.notifier().status()).toEqual({ sent_at: null, failed_at: NOON }); L.x.answer = "sent"; expect(await L.go(MIN)).toEqual([]); });
  test("보내는 동안 겹쳐 부르거나 닫아도 괜찮다", async () => {
    const L = lab({ findings: true }); turn(L, NOON - 20_000, { tools: bad("mcp__a__x", 3), open: true }); let done = (_: Delivery) => {}; L.x.answer = () => new Promise((ok) => { done = ok; }); const first = L.notifier().tick(), second = L.notifier().tick(); expect(first).toBe(second);
    const closed = L.close(); await closed; done("sent"); await first; expect(L.store.noticed("x")).toBe(false); await L.notifier().tick(); // 닫은 뒤에는 아무것도 하지 않는다
  });
  test("설정에 잘못 적은 값은 고르지 않은 것으로 읽는다", () => {
    const home = tempDir(), config = createConfig(21_000), write = (notify: unknown) => { writeConfig(home, { ...config, notify } as Config); return readConfig(home)!.notify; };
    expect(write({ on_at: 5, echoloop: "x", findings: "yes", done: "30", tokens: -1, daily: "25:00", weekly: "9:00" })).toEqual({ on_at: 5, echoloop: "x", ...NONE }); expect(write({ on_at: null, echoloop: "x", findings: true, done: 30, tokens: 5, daily: "21:00", weekly: "09:00" })).toEqual({ on_at: null, echoloop: "x", findings: true, done: 30, tokens: 5, daily: "21:00", weekly: "09:00" }); expect(write(undefined)).toBeUndefined();
  });
  test("설정이 망가져 있어도 수집기를 멈추지 않는다", async () => { const L = lab({ daily: "아무 때나" as never, findings: "?" as never, done: "x" as never }); turn(L, NOON - 20_000, { tools: bad("mcp__a__x", 3), open: true }); await L.go(); await L.go(MIN); });
});

describe("EchoLoop에 맡기기", () => {
  const env = (how: string, out = join(tempDir(), "out.ndjson")) => { process.env.FAKE_ECHOLOOP_HOW = how; process.env.FAKE_ECHOLOOP_OUT = out; return () => existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { text: string; cwd: string }) : []; };
  const safe = process.env.LOOPSCOPE_ECHOLOOP; // 시험 설정이 정해 둔 가짜. 이 PC에 깔린 진짜로 보내지 않는다
  afterEach(() => { for (const k of ["FAKE_ECHOLOOP_HOW", "FAKE_ECHOLOOP_OUT"]) delete process.env[k]; process.env.LOOPSCOPE_ECHOLOOP = safe; });
  test.each([["ok", "sent", 1], ["noise", "sent", 1], ["fail", "failed", 1], ["timeout", "unknown", 1], ["quit", "unknown", 1], ["dead", "failed", 0]] as const)("%s이면 %s", async (how, result, times) => {
    const got = env(how), cwd = tempDir(), text = letter([{ title: "이상 징후", lines: ["- 따옴표 \" 와 역슬래시 \\ 와 😀"] }]); expect(await deliver(FAKE, text, { cwd, waitMs: 8_000 })).toBe(result); expect(got().map((x) => x.text)).toEqual(Array(times).fill(text));
  });
  test("답하지 않으면 기다리다 그만둔다. 파일이 없으면 없다고 한다", async () => {
    env("hang"); let told = "";
    for (const waitMs of [1_500, 6_000, 20_000]) { const t = Date.now(); told = await deliver(FAKE, "x", { cwd: tempDir(), waitMs }); expect(Date.now() - t).toBeLessThan(waitMs + 10_000); if (told !== "failed") break; } expect(told).toBe("unknown"); // 느린 PC에서는 묻기도 전에 시간이 다 되기도 한다. 그때는 더 기다려 본다
    expect(await deliver(null, "x", { cwd: tempDir() })).toBe("missing"); expect(await deliver(join(tempDir(), "없음.mjs"), "x", { cwd: tempDir(), waitMs: 5_000 })).toBe("failed");
  });
  test("전역 설치에서 찾고, 옮겨졌으면 새 위치를 쓴다", () => {
    const root = tempDir(), appData = process.env.APPDATA, dir = join(root, "npm/node_modules/echoloop-mcp"); mkdirSync(join(dir, "dist"), { recursive: true }); writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "echoloop-mcp", bin: { echoloop: "scripts/x.mjs", "echoloop-mcp": "dist/index.js" } })); writeFileSync(join(dir, "dist/index.js"), "");
    const known = join(dirname(process.execPath), "node_modules/echoloop-mcp"); process.env.APPDATA = root; delete process.env.LOOPSCOPE_ECHOLOOP; try { expect(findEchoLoop(join(root, "옛-위치.js"))).toBe(existsSync(known) ? join(known, "dist/index.js") : join(dir, "dist/index.js")); expect(findEchoLoop(join(dir, "dist/index.js"))).toBe(join(dir, "dist/index.js")); process.env.LOOPSCOPE_ECHOLOOP = FAKE; expect(findEchoLoop(join(dir, "dist/index.js"))).toBe(FAKE); process.env.LOOPSCOPE_ECHOLOOP = join(root, "없음.js"); expect(findEchoLoop(join(dir, "dist/index.js"))).toBeNull(); } finally { if (appData === undefined) delete process.env.APPDATA; else process.env.APPDATA = appData; }
  });
  test("수집기가 알아서 보내고, 원문과 경로와 채팅 ID는 어디에도 남기지 않는다", async () => {
    const got = env("ok"), L = await collectorLab(); writeConfig(L.home, { ...readConfig(L.home)!, notify: { ...NONE, findings: true, on_at: Date.now() - 1, echoloop: FAKE } }); const logs: string[] = [], c = await L.start({ notifyMs: 100, log: (l: string) => logs.push(l) }), s = L.session("one"); s.hook({ hook_event_name: "UserPromptSubmit", prompt: "비밀-요청" });
    for (let i = 0; i < 3; i++) { s.hook({ hook_event_name: "PreToolUse", tool_use_id: `k${i}`, tool_name: "mcp__docs__find", tool_input: { q: `비밀-인자${i}` } }); s.hook({ hook_event_name: "PostToolUseFailure", tool_use_id: `k${i}`, tool_name: "mcp__docs__find", error: "비밀-오류" }); }
    await until(() => got().length === 1, 10_000); expect(got()[0]!.text).toBe("**LoopScope · 이상 징후**\n- 연속 실패: docs 서버 3번\n  alpha S-1 · 턴 1 (Claude Code)"); expect(got()[0]!.cwd.toLowerCase()).toBe(L.home.toLowerCase()); await until(() => c.notifier.status().sent_at !== null);
    expect(await (await fetch(`http://127.0.0.1:${L.config.port}/v1/status`, { headers: { [HEADER]: L.config.key } })).json()).toMatchObject({ notify: { sent_at: expect.any(Number), failed_at: null } }); await new Promise((ok) => setTimeout(ok, 400)); expect(got()).toHaveLength(1); expect(logs.join("\n")).not.toMatch(/987654321|비밀|docs/); await c.stop();
  });
});
