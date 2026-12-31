import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, test } from "vitest";
import type { CleanEvent } from "../src/events.ts";
import { tokens } from "../src/measure.ts";
import { Reader } from "../src/query.ts";
import { Store } from "../src/store.ts";
import { A, C, PROJECT, R, SESSION, T, T0, event, project, tempDir } from "./helpers.ts";

const DAY = 86_400_000, HOUR = 3_600_000, OTHER = "p_00000002", S = (n: number) => `s_${n.toString(16).padStart(16, "0")}`, ALL = [PROJECT, OTHER];
const closing: { close: () => void }[] = []; afterAll(() => { for (const x of closing) try { x.close(); } catch { /* 이미 닫았다 */ } });
const day = (n: number, hour = 12) => { const d = new Date(T0); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, hour).getTime(); }; // n일 뒤의 몇 시
const lab = (now: number, projects = [project(), project({ id: OTHER, alias: "beta", created_at: 2 })]) => {
  let at = now; const file = join(tempDir(), "u.db"), s = new Store(file, () => at); s.syncProjects(projects); const db = new DatabaseSync(file, { readOnly: true }), q = new Reader(db, () => at); closing.push(db, s);
  return { s, q, go: (t: number) => { at = t; } };
};
let n = 0; // 요청 하나가 든 턴 하나. 입력 100, 캐시 읽기 1000, 출력 10
const ask = (at: number, more: Partial<CleanEvent> = {}, of: Partial<CleanEvent> = {}) => { const turn = T(1000 + ++n), who = { turn, session: S(500), ...of }; return [event("turn.started", at, { ...who, trigger: "user" }), event("model.finished", at + 1000, { ...who, source: "otel", request: R(n), model: "opus", outcome: "completed", duration_ms: 900, input_tokens: 100, cached_tokens: 1000, output_tokens: 10, cost_usd_micros: 500, ...more }), event("turn.ended", at + 2000, { ...who, outcome: "completed" })]; };
const codex = (at: number, more: Partial<CleanEvent> = {}) => ask(at, { model: "gpt", input_tokens: 1100, ...more, cost_usd_micros: null }, { client: "codex", session: S(600) }); // Codex의 입력에는 캐시가 들어 있고 비용은 없다
const sum = (u: Parameters<typeof tokens>[0]) => tokens(u)?.total ?? null;

describe("모델 사용량", () => {
  test("모델과 프로젝트로 나눈 합이 전체와 같고, 토큰이 많은 순서다", () => {
    const { s, q } = lab(day(0, 15)); s.append([...ask(day(0, 9)), ...ask(day(0, 10)), ...ask(day(0, 11), { model: "haiku" }), ...codex(day(0, 11)), ...ask(day(0, 12), { input_tokens: 5000 }, { project: OTHER, session: S(7) })]); const u = q.usage(ALL, { days: 1 });
    expect(u.total).toEqual({ requests: 5, completed: 5, measured: 5, input_tokens: 5400, cache_read_tokens: 5000, cache_write_tokens: null, output_tokens: 50, reasoning_tokens: null, cost_usd_micros: 2000 }); expect(u.asked).toBe(5);
    expect(u.models.map((m) => [m.client, m.name, m.requests, sum(m), m.cost_usd_micros])).toEqual([["claude", "opus", 3, 8230, 1500], ["claude", "haiku", 1, 1110, 500], ["codex", "gpt", 1, 1110, null]]); expect(u.projects.map((p) => [p.alias, sum(p), p.asked])).toEqual([["beta", 6010, 1], ["alpha", 4440, 4]]);
    for (const list of [u.models, u.projects, u.buckets]) expect(list.reduce((n, x) => n + (sum(x) ?? 0), 0)).toBe(sum(u.total)); expect(u.buckets.filter((b) => b.requests).map((b) => [new Date(b.from).getHours(), b.requests])).toEqual([[9, 1], [10, 1], [11, 2], [12, 1]]);
    expect(q.usage(ALL, { days: 1, client: "codex" })).toMatchObject({ total: { requests: 1, cost_usd_micros: null }, asked: 1 }); expect(q.usage([PROJECT], { days: 1 }).projects.map((p) => p.alias)).toEqual(["alpha"]); expect(JSON.stringify(q.usage([PROJECT], { days: 1 }))).not.toMatch(/beta|p_00000002/);
  });
  test("토큰을 알려 주지 않은 요청이 있으면 센 것과 완료된 것의 수가 다르고, 하나도 없으면 값을 비운다", () => {
    const { s, q } = lab(day(0, 15)), empty = { input_tokens: null, cached_tokens: null, output_tokens: null, cost_usd_micros: null }; s.append([...ask(day(0, 9)), ...ask(day(0, 10), empty), ...ask(day(0, 11), { ...empty, outcome: "failed" }), ...ask(day(0, 11), { ...empty, model: "haiku" })]);
    const u = q.usage(ALL, { days: 1 }); expect(u.total).toMatchObject({ requests: 4, completed: 3, measured: 1, input_tokens: 100 }); expect(tokens(u.models.find((m) => m.name === "haiku")!)).toBeNull(); expect(sum(q.usage(ALL, { days: 1, client: "codex" }).total)).toBeNull();
  });
  test("보존 기간이 지난 날도 합계에서 이어서 세고, 접기 전과 같다", () => {
    const { s, q, go } = lab(day(0, 15)); s.append([...ask(day(0)), ...ask(day(0, 13)), ...codex(day(0)), ...ask(day(0), { input_tokens: null, cached_tokens: null, output_tokens: null })]); go(day(13, 11)); s.append(ask(day(13, 10)));
    const pick = () => { const u = q.usage(ALL, { days: 30 }); return { total: u.total, asked: u.asked, models: u.models, projects: u.projects, days: u.buckets.map((b) => sum(b)) }; }, kept = pick(); expect(kept.total).toMatchObject({ requests: 5, completed: 5, measured: 4 }); expect(kept.days.filter((x) => x !== null)).toEqual([3330, 1110]);
    go(day(13, 23)); expect(s.purge().turns).toBe(0); s.db.exec("UPDATE projects SET retention_days = 5"); s.syncProjects([project({ retention_days: 5 }), project({ id: OTHER, alias: "beta", created_at: 2 })]); expect(s.purge().turns).toBe(4); expect(pick()).toEqual(kept);
  });
  test("바로 앞의 같은 길이와, 그 기간의 같은 시각까지 견준다", () => {
    const { s, q } = lab(day(0, 15)), at = (d: number, h: number) => ask(day(d, h)); s.append([...at(0, 9), ...at(0, 14), ...at(-1, 9), ...at(-1, 16), ...at(-2, 9)]); // 어제 16시는 아직 지나지 않은 시각이다
    const u = q.usage(ALL, { days: 1 }); expect([u.before!.from, u.before!.to]).toEqual([day(-1, 0), day(-1, 15) + 1]); expect([u.before!.now.requests, u.before!.total.requests]).toEqual([2, 1]); const week = q.usage(ALL, { days: 2 }); expect([week.total.requests, week.before!.total.requests]).toEqual([4, 1]);
  });
  test("그때 아직 기록하지 않던 프로젝트는 견주지 않는다", () => {
    const list = [project({ created_at: day(-5) }), project({ id: OTHER, alias: "beta", created_at: day(-1, 8) })], { s, q } = lab(day(0, 15), list); s.append([...ask(day(0, 9)), ...ask(day(-1, 9)), ...ask(day(0, 9), {}, { project: OTHER, session: S(7) }), ...ask(day(-1, 9), {}, { project: OTHER, session: S(7) })]);
    const u = q.usage(ALL, { days: 1 }); expect(u.total.requests).toBe(2); expect(u.before).toMatchObject({ projects: [PROJECT], now: { requests: 1 }, total: { requests: 1 } }); expect(q.usage(ALL, { days: 7 }).before).toBeNull(); expect(q.usage([OTHER], { days: 1 }).before).toBeNull();
  });
  test("토큰을 많이 쓴 턴을 세션과 턴의 번호로 찾아갈 수 있다", () => {
    const { s, q } = lab(day(0, 15)); s.append([...ask(day(0, 9)), ...ask(day(0, 10), { input_tokens: 9000 }), ...codex(day(0, 11)), ...ask(day(-1, 10), { input_tokens: 99_000 })]);
    expect(q.usage(ALL, { days: 1 }).heaviest.map((t) => [t.alias, t.number, t.turn_number, sum(t), t.started_at])).toEqual([["alpha", 1, 3, 10_010, day(0, 10)], ["alpha", 1, 2, 1110, day(0, 9)], ["alpha", 2, 1, 1110, day(0, 11)]]); expect(q.session(ALL, S(500))!.usage).toMatchObject({ requests: 3, measured: 3, input_tokens: 108_100, cost_usd_micros: 1500 });
  });
});

describe("이상 징후 목록", () => {
  const fail = (at: number, i: number, more: Partial<CleanEvent> = {}) => event("tool.finished", at + i * 1000, { source: "otel", turn: T(1), call: C(i), tool: "mcp__docs__search", outcome: "error", duration_ms: 500, ...more }), three = (at: number, more: Partial<CleanEvent> = {}) => [event("turn.started", at, { turn: T(1), trigger: "user", ...more }), ...[1, 2, 3].map((i) => fail(at, i, more)), event("turn.ended", at + 9_000, { turn: T(1), outcome: "completed", ...more })];
  test("기간과 범위 안의 것을 가까운 순서로 주고, 이어지고 있으면 오래된 것도 준다", () => {
    const { s, q } = lab(day(0, 15)); s.append([...three(day(0, 9)), ...three(day(-3), { session: S(2) }), ...three(day(0, 10), { session: S(3), project: OTHER })]); const list = (days: number, scope = ALL, limit = 50) => { const p = q.alerts(scope, { days, limit }); return [p.counts.failing, p.items.map((a) => [a.alias, a.number, a.turn_number, a.rule, a.name, a.count, a.call])]; };
    expect(list(1)).toEqual([2, [["beta", 1, 1, "failing", "mcp__docs", 3, C(3)], ["alpha", 1, 1, "failing", "mcp__docs", 3, C(3)]]]); expect(list(7)[0]).toBe(3); expect(list(7, ALL, 1)).toEqual([3, [["beta", 1, 1, "failing", "mcp__docs", 3, C(3)]]]); expect(list(7, [PROJECT])[0]).toBe(2); expect(q.alerts(ALL, { days: 1, limit: 9, client: "codex" }).counts).toEqual({});
    expect(q.turn(ALL, SESSION, "latest", { limit: 5 })!.alerts).toMatchObject([{ rule: "failing", name: "mcp__docs", count: 3 }]); const late = lab(day(0, 0) + HOUR / 2); late.s.append([event("turn.started", day(-1, 22), { turn: T(1), trigger: "user" })]); expect(late.q.alerts(ALL, { days: 1, limit: 9 }).items).toMatchObject([{ rule: "silent", ended_at: null }]);
  });
  test("하위 에이전트의 턴도 가리킨다", () => { const { s, q } = lab(day(0, 15)), x = { client: "codex" as const }; s.append([...three(day(0, 9), x), event("agent.started", day(0, 9), { ...x, turn: T(1), agent: A(1) })]); expect(q.alerts(ALL, { days: 1, limit: 9 }).items).toMatchObject([{ agent: A(1), turn_number: 1 }]); });
});

describe("평소와 다른 오늘", () => {
  const calls = (at: number, count: number, ms: number, tool = "mcp__docs__search") => Array.from({ length: count }, (_, i) => event("tool.finished", at + i * 60_000, { source: "otel", turn: T(1), call: C(++n + 5000), tool, outcome: "success", duration_ms: ms })), trends = (list: CleanEvent[]) => { const { s, q } = lab(day(0, 15)); s.append(list); return q.alerts(ALL, { days: 1, limit: 1 }).trends; };
  test("가운데값이 두 배 넘게 느려진 도구를 찾고, 기록이 적거나 셸 명령이면 말하지 않는다", () => {
    expect(trends([...calls(day(-2), 20, 1000), ...calls(day(0), 5, 2500)])).toEqual([{ rule: "slower", client: "claude", name: "mcp__docs__search", calls: 5, median_ms: 2500, usual_ms: 1000 }]);
    for (const list of [[...calls(day(-2), 19, 1000), ...calls(day(0), 5, 2500)], [...calls(day(-2), 20, 1000), ...calls(day(0), 4, 2500)], [...calls(day(-2), 20, 1000), ...calls(day(0), 5, 1900)], [...calls(day(-2), 20, 10), ...calls(day(0), 5, 900)], [...calls(day(-2), 20, 1000, "Bash"), ...calls(day(0), 5, 9000, "Bash")]]) expect(trends(list)).toEqual([]);
  });
  test("오늘 쓴 토큰이 일한 날의 가운데값보다 세 배 넘게 많으면 알린다", () => {
    const usual = (days: number) => Array.from({ length: days }, (_, i) => ask(day(-1 - i * 2))).flat(), today = (count: number) => Array.from({ length: count }, (_, i) => ask(day(0, 9) + i * 60_000)).flat(); // 이틀에 한 번 일했다
    expect(trends([...usual(5), ...today(3)])).toEqual([{ rule: "token_surge", tokens: 3330, usual: 1110, days: 5 }]); expect(trends([...usual(5), ...today(2)])).toEqual([]); expect(trends([...usual(4), ...today(9)])).toEqual([]);
  });
});

describe("직접 만든 서버의 내부 단계", () => {
  const step = (i: number, call: string | null, name: string, ms: number, more = {}) => ({ step: `i_${i.toString(16).padStart(24, "0")}`, project: PROJECT, call, name, at: day(0) + i, duration_ms: ms, outcome: "success" as const, ...more });
  const setup = () => { const { s, q } = lab(day(0, 15)); s.append([event("turn.started", day(0), { turn: T(1), trigger: "user" }), ...[1, 2].map((i) => event("tool.finished", day(0) + i * 1000, { source: "otel", turn: T(1), call: C(i), tool: "mcp__shop__find", outcome: "success", duration_ms: 500 }))]); return { s, q }; };
  test("호출 ID가 같은 호출 아래에 시작한 순서로 붙고, 다른 프로젝트의 것은 붙지 않는다", () => {
    const { s, q } = setup(), top = step(1, C(1), "handler", 400); s.addSteps([step(2, C(1), "query", 300, { parent: top.step }), top, step(3, C(2), "query", 100, { outcome: "error", error_type: "TimeoutError" }), step(4, C(1), "secret", 1, { project: OTHER })]);
    const [a, b] = q.turn(ALL, SESSION, T(1), { limit: 9 })!.calls; expect(a!.steps).toEqual([{ id: top.step, under: null, name: "handler", started_at: day(0) + 1, duration_ms: 400, outcome: "success", error_type: null }, { id: expect.any(String), under: top.step, name: "query", started_at: day(0) + 2, duration_ms: 300, outcome: "success", error_type: null }]); expect(b!.steps).toMatchObject([{ name: "query", error_type: "TimeoutError" }]);
  });
  test("통계는 도구마다 단계별로 묶고, 이을 호출이 없는 기록은 따로 센다", () => {
    const { s, q } = setup(); s.addSteps([step(1, C(1), "query", 300), step(2, C(2), "query", 100, { outcome: "error" }), step(3, C(9), "query", 50), step(4, null, "warm", 20), step(5, C(1), "render", 10)]);
    expect(q.tools(ALL, { days: 1 }).steps.map((r) => [r.client, r.tool, r.name, r.calls, r.errors, r.median_ms, r.longest?.call ?? null])).toEqual([["claude", "mcp__shop__find", "query", 2, 1, 200, C(1)], [null, null, "query", 1, 0, 50, null], [null, null, "warm", 1, 0, 20, null], ["claude", "mcp__shop__find", "render", 1, 0, 10, C(1)]]);
    expect(q.tools(ALL, { days: 1, client: "claude" }).steps).toHaveLength(2); expect(q.tools([OTHER], { days: 1 }).steps).toEqual([]);
  });
});
