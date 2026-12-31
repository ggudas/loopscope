import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, test } from "vitest";
import type { CleanEvent } from "../src/events.ts";
import { union } from "../src/measure.ts";
import { Reader } from "../src/query.ts";
import { Store } from "../src/store.ts";
import { A, C, PROJECT, R, SESSION, T, T0, demo, event, project, tempDir } from "./helpers.ts";

const DAY = 86_400_000, OTHER = "p_00000002", S = (n: number) => `s_${n.toString(16).padStart(16, "0")}`;
const closing: { close: () => void }[] = []; afterAll(() => { for (const x of closing) try { x.close(); } catch { /* 이미 닫았다 */ } });
// 저장소와, 같은 파일을 읽기 전용으로 연 조회
const lab = (events: CleanEvent[] = [], now = T0 + 60_000) => {
  let at = now; const file = join(tempDir(), "q.db"), s = new Store(file, () => at); s.syncProjects([project(), project({ id: OTHER, alias: "비공개-beta", created_at: 2 })]);
  const db = new DatabaseSync(file, { readOnly: true }), q = new Reader(db, () => at); closing.push(db, s); s.append(events);
  return { s, q, db, file, go: (t: number) => { at = t; } };
};
const turn = (at: number, n: number, more: Partial<CleanEvent> = {}) => [event("turn.started", at, { turn: T(n), trigger: "user", ...more }), event("turn.ended", at + 1000, { turn: T(n), outcome: "completed", ...more })];
const tool = (at: number, ms: number, n: number, more: Partial<CleanEvent> = {}) => [event("tool.started", at, { turn: T(1), call: C(n), tool: "Bash", ...more }), event("tool.finished", at + ms, { source: "otel", turn: T(1), call: C(n), tool: "Bash", outcome: "success", duration_ms: ms, evidence: "otel.tool_result", ...more })];
const MINE = [PROJECT], TURN = { limit: 50 };

describe("턴 하나", () => {
  test("설계 문서의 예시: S-42의 둘째 턴은 12.4초, 3회 중 2회 실패, 마지막은 성공, 실패한 구간은 8.4초", () => {
    const { q } = lab([...Array.from({ length: 41 }, (_, i) => event("session.started", T0 - DAY + i * 1000, { session: S(i + 1) })), ...turn(T0 - 60_000, 1, { client: "codex", session: S(42) }), ...demo({ session: S(42) })]);
    const [item] = q.sessions(MINE, { search: "S-42", limit: 20 }).items, t = q.turn(MINE, item!.id, "latest", TURN)!;
    expect(item).toMatchObject({ id: S(42), number: 42, alias: "alpha", client: "codex", version: "0.175.0", turns: 2, tool_calls: 3, tool_errors: 2, latest: { id: T(2), number: 2, outcome: "completed" } });
    expect(t.turn).toMatchObject({ number: 2, outcome: "completed", tool_calls: 3, tool_errors: 2, input_tokens: 800, cache_read_tokens: 4000, output_tokens: 160 });
    expect(t.turn.ended_at! - t.turn.started_at).toBe(12_400); expect([t.range.from, t.range.to]).toEqual([T0, T0 + 12_400]);
    const tools = t.calls.filter((c) => c.type === "tool");
    expect(tools.map((c) => [c.name, c.outcome, c.duration_ms, c.repeat])).toEqual([["mcp__docs__search", "error", 4200, 1], ["mcp__docs__search", "error", 4200, 2], ["mcp__docs__search", "success", 800, 3]]);
    expect(t.time).toEqual({ tools: 9200, models: 2000, errors: 8400 }); expect(t.count).toEqual({ all: 7, tools: 3, models: 4, errors: 2 });
    expect(t.failed_tools).toEqual([{ name: "mcp__docs__search", command: null, calls: 3, errors: 2, error_ms: 8400, last: { id: tools[2]!.id, outcome: "success" } }]);
    expect(t.calls.map((c) => c.started_at)).toEqual(t.calls.map((c) => c.started_at).sort((a, b) => a! - b!));
    expect(q.session(MINE, S(42))!.turns.map((x) => [x.number, x.id])).toEqual([[1, T(1)], [2, T(2)]]);
  });
  test("겹친 구간은 한 번만 세고, 모르는 구간은 세지 않고 따로 알린다", () => {
    expect(union([[0, 4], [2, 6]])).toBe(6); expect(union([[2, 3], [0, 10], [5, 7]])).toBe(10); expect(union([[5, 6], [0, 1]])).toBe(2); expect(union([])).toBe(0);
    const { q } = lab([event("turn.started", T0, { turn: T(1), trigger: "user" }), ...tool(T0, 4000, 1), ...tool(T0 + 2000, 4000, 2), event("tool.finished", T0 + 7000, { turn: T(1), call: C(3), tool: "Read", outcome: "success", evidence: "PostToolUse" }), event("turn.ended", T0 + 9000, { turn: T(1), outcome: "completed" })]);
    const t = q.turn(MINE, SESSION, T(1), TURN)!; expect(t.time.tools).toBe(6000); expect(t.unknown).toMatchObject({ intervals: 1, hook_timed: 1 });
    expect(t.calls.find((c) => c.name === "Read")).toMatchObject({ started_at: null, ended_at: T0 + 7000 });
  });
  test("진행 중이면 축과 실행 중인 호출이 지금까지 이어진다", () => {
    const { q, go } = lab([event("turn.started", T0, { turn: T(1), trigger: "user" }), event("tool.started", T0 + 1000, { turn: T(1), call: C(1), tool: "Bash" })], T0 + 5000), read = () => q.turn(MINE, SESSION, "latest", TURN)!;
    expect(read()).toMatchObject({ range: { from: T0, to: T0 + 5000 }, time: { tools: 4000 }, turn: { outcome: "running", ended_at: null } }); go(T0 + 9000); expect(read()).toMatchObject({ range: { to: T0 + 9000 }, time: { tools: 8000 } });
  });
  test("백그라운드 명령은 축을 늘리지 않고 기다린 시간에도 넣지 않는다", () => {
    const { q } = lab([event("turn.started", T0, { turn: T(1), trigger: "user" }), event("tool.started", T0 + 100, { turn: T(1), call: C(1), tool: "Bash" }), event("tool.finished", T0 + 120, { turn: T(1), call: C(1), tool: "Bash", outcome: "background" }), event("turn.ended", T0 + 500, { turn: T(1), outcome: "completed" }), event("tool.background_ended", T0 + 50_000, { turn: T(2), call: C(1), outcome: "success", evidence: "task-notification" })]);
    expect(q.turn(MINE, SESSION, T(1), TURN)).toMatchObject({ range: { to: T0 + 500 }, time: { tools: 0 }, calls: [{ background: true, ended_at: T0 + 50_000 }] });
  });
  test("호출이 많으면 마지막 부분부터 주고, 앞부분과 실패한 호출을 찾아갈 수 있다", () => {
    const events = [event("turn.started", T0, { turn: T(1), trigger: "user" }), ...Array.from({ length: 120 }, (_, i) => tool(T0 + i * 100, 50, i, i % 50 === 7 ? { outcome: "error" } : {})).flat(), event("model.finished", T0 + 11_990, { source: "otel", turn: T(1), request: R(1), outcome: "failed", duration_ms: 5 })];
    const { q } = lab(events), at = (o: object) => q.turn(MINE, SESSION, T(1), { limit: 50, ...o })!, all = at({ limit: 500 });
    expect([at({}).offset, at({}).total, at({}).calls.length, at({}).calls.at(-1)!.type]).toEqual([71, 121, 50, "model"]); expect(at({ offset: 0 }).calls.map((c) => c.id)).toEqual(all.calls.slice(0, 50).map((c) => c.id)); expect(at({ offset: 100 }).calls).toHaveLength(21); expect(at({ offset: 999 }).calls).toEqual([]);
    expect(all.failures.map((f) => [all.calls[f.offset]!.id === f.id, f.at])).toEqual([[true, T0 + 700], [true, T0 + 5700], [true, T0 + 10_700], [true, T0 + 11_985]]);
    const errors = at({ show: "errors" }); expect([errors.total, errors.calls.map((c) => c.outcome)]).toEqual([4, ["error", "error", "error", "error"]]); expect(at({ show: "tools" }).total).toBe(120); expect(errors.count).toEqual(all.count);
    const near = (n: number, more = {}) => { const r = at({ around: all.calls[n]!.id, ...more }); return [r.offset, r.calls.length, r.calls.some((c) => c.id === all.calls[n]!.id)]; };
    expect([near(60), near(3), near(119), near(57, { show: "errors" })]).toEqual([[35, 50, true], [0, 50, true], [71, 50, true], [0, 4, true]]); expect(at({ around: C(999) }).offset).toBe(71); expect(at({ around: C(60), offset: 5 }).offset).toBe(5);
  });
  test("실패한 도구를 명령 종류별로 나누어, 겹친 시간은 한 번만 세고 마지막 결과와 함께 준다", () => {
    const { q } = lab([event("turn.started", T0, { turn: T(1), trigger: "user" }),
      ...tool(T0, 1000, 1, { command: "test", outcome: "error" }), ...tool(T0 + 500, 1000, 2, { command: "test", outcome: "error" }), ...tool(T0 + 3000, 1000, 3, { command: "test" }), // 1.5초 동안 겹쳐서 실패한 뒤 성공
      ...tool(T0 + 5000, 100, 4, { command: "git" }), ...tool(T0 + 6000, 200, 5, { tool: "Read" }), ...tool(T0 + 7000, 300, 6, { tool: "Read", outcome: "error" }), event("tool.started", T0 + 8000, { turn: T(1), call: C(7), tool: "Read" })]);
    expect(q.turn(MINE, SESSION, T(1), TURN)!.failed_tools).toEqual([
      { name: "Bash", command: "test", calls: 3, errors: 2, error_ms: 1500, last: { id: C(3), outcome: "success" } },
      { name: "Read", command: null, calls: 3, errors: 1, error_ms: 300, last: { id: C(7), outcome: "running" } },
    ]);
  });
  test("수집기가 꺼져 있던 구간은 겹치는 턴에만 붙는다", () => {
    const { s, q } = lab([...turn(T0, 1), ...turn(T0 + 20_000, 2)]); s.addGap(T0 + 500, T0 + 700); s.addGap(T0 + 30_000, T0 + 31_000, 3);
    expect(q.turn(MINE, SESSION, T(1), TURN)!.gaps).toEqual([{ started_at: T0 + 500, ended_at: T0 + 700, dropped: 0 }]); expect(q.turn(MINE, SESSION, T(2), TURN)!.gaps).toEqual([]);
  });
});

describe("볼 수 있는 범위", () => {
  test("다른 프로젝트의 ID, 없는 ID, 형식이 틀린 ID에 똑같이 답한다", () => {
    const { q } = lab([...demo({ session: S(1) }), ...demo({ session: S(2), project: OTHER })]);
    for (const id of [S(2), S(99), "S-1", "", "' OR 1=1 --", `${S(1)} `]) { expect(q.session(MINE, id)).toBeNull(); expect(q.turn(MINE, id, "latest", TURN)).toBeNull(); expect(q.turn(MINE, id, T(2), TURN)).toBeNull(); }
    for (const t of [T(99), "", "LATEST"]) expect(q.turn(MINE, S(1), t, TURN)).toBeNull();
    expect(q.turn([], S(1), "latest", TURN)).toBeNull(); expect(q.turn([OTHER], S(2), "latest", TURN)).not.toBeNull();
  });
  test("목록과 통계에도 범위 밖의 기록이 섞이지 않는다", () => {
    const { q } = lab([...demo({ session: S(1) }), ...demo({ session: S(2), project: OTHER })]);
    expect(q.sessions(MINE, { limit: 20 }).items.map((s) => s.id)).toEqual([S(1)]); expect(q.sessions(MINE, { search: "beta", limit: 20 }).items).toEqual([]); expect(JSON.stringify(q.tools(MINE, { days: 7 }))).not.toMatch(/beta|p_00000002/);
    expect(q.tools(MINE, { days: 7 }).rows[0]!.calls).toBe(3); expect(q.tools([PROJECT, OTHER], { days: 7 }).rows[0]!.calls).toBe(6); expect(q.tools([], { days: 7 })).toMatchObject({ rows: [], projects: [] });
  });
});

describe("세션 목록", () => {
  test("마지막 활동 순서로 나누어 준다", () => {
    const { q } = lab(Array.from({ length: 25 }, (_, i) => turn(T0 + Math.floor(i / 2) * 1000, 1, { session: S(i + 1) })).flat()), seen: string[] = []; // 활동 시각이 같은 세션이 둘씩 있다
    let before: string | null | undefined; do { const page = q.sessions(MINE, { limit: 4, ...(before && { before }) }); seen.push(...page.items.map((s) => s.id)); before = page.next; } while (before);
    expect(seen).toHaveLength(25); expect(new Set(seen).size).toBe(25); expect(seen).toEqual(q.sessions(MINE, { limit: 100 }).items.map((s) => s.id)); expect(q.sessions(MINE, { limit: 25 }).next).toBeNull();
  });
  test("별칭과 번호, 제품으로 찾는다", () => {
    const { q } = lab([...turn(T0, 1, { session: S(1) }), ...turn(T0 + 1, 1, { session: S(2), client: "codex" }), ...turn(T0 + 2, 1, { session: S(3), project: OTHER })]), find = (search: string, more = {}) => q.sessions([PROJECT, OTHER], { search, limit: 20, ...more }).items.map((s) => `${s.alias} ${s.number}`);
    expect(find("ALPHA")).toEqual(["alpha 2", "alpha 1"]); expect(find("비공개")).toEqual(["비공개-beta 1"]); expect(find("s-1")).toEqual(["비공개-beta 1", "alpha 1"]); expect(find("2")).toEqual(["alpha 2"]); expect(find("", { client: "codex" })).toEqual(["alpha 2"]); expect(find("%")).toEqual([]);
  });
  test("하위 에이전트의 턴은 사용자의 턴 번호에 넣지 않지만 도구 수에는 넣는다", () => {
    const x = { client: "codex" as const }, { q } = lab([...turn(T0, 1, x), event("turn.started", T0 + 100, { ...x, turn: T(9), trigger: "user" }), event("agent.started", T0 + 101, { ...x, turn: T(9), agent: A(1), agent_type: "worker" }), ...tool(T0 + 110, 10, 1, { ...x, turn: T(9) }), ...turn(T0 + 5000, 2, x), event("tool.finished", T0 + 7000, { ...x, call: C(8), tool: "Bash", outcome: "error" })]);
    expect(q.sessions(MINE, { limit: 5 }).items[0]).toMatchObject({ turns: 2, tool_calls: 2, tool_errors: 1, latest: { id: T(2), number: 2 } }); // 어느 턴인지 모르는 호출도 센다
    expect(q.session(MINE, SESSION)!.turns.map((t) => [t.number, t.agent])).toEqual([[1, null], [1, A(1)], [2, null]]);
  });
});

// 0.4.1까지 쓰던 형식으로 되돌린다
const V2 = `DROP TABLE alerts; DROP TABLE notices; DROP TABLE steps; ${["cost_usd_micros", "completed", "measured"].map((c) => `ALTER TABLE daily_totals DROP COLUMN ${c};`).join(" ")} UPDATE meta SET value = 3 WHERE name = 'rules'; PRAGMA user_version = 2;`;

describe("세션 번호", () => {
  const numbers = (s: Store) => s.db.prepare("SELECT key, number FROM sessions ORDER BY key").all().map((r) => [r.key, r.number]);
  test("프로젝트마다 따로 매기고, 다시 계산하거나 지운 뒤에도 바뀌거나 겹치지 않는다", () => {
    const { s, go } = lab([...turn(T0, 1, { session: S(5) }), ...turn(T0, 1, { session: S(4), project: OTHER })]); s.append(turn(T0 + 5 * DAY - DAY * 5 + 1, 1, { session: S(3) }));
    expect(numbers(s)).toEqual([[S(3), 2], [S(4), 1], [S(5), 1]]); s.rebuild(); expect(numbers(s)).toEqual([[S(3), 2], [S(4), 1], [S(5), 1]]);
    go(T0 + 20 * DAY); s.purge(); expect(numbers(s)).toEqual([]); s.append(turn(T0 + 20 * DAY, 1, { session: S(6) })); expect(numbers(s)).toEqual([[S(6), 3]]);
  });
  test("번호가 없던 이전 저장소를 열면 시작한 순서로 매기고, 새로 만든 저장소와 형식이 같다", () => {
    const { s, file, db } = lab([...turn(T0 + 2, 1, { session: S(1) }), ...turn(T0 + 1, 1, { session: S(2) }), ...demo({ session: S(3), project: OTHER })]), shape = (d: DatabaseSync) => ["projects", "sessions", "calls", "events", "daily_totals", "alerts", "notices", "steps"].map((t) => [d.prepare(`PRAGMA table_info(${t})`).all().map((r) => ({ ...r })), (d.prepare(`PRAGMA index_list(${t})`).all() as { name: string; unique: number }[]).map((i) => [i.name, i.unique]).sort()]);
    const want = shape(s.db), before = s.db.prepare("SELECT * FROM turns ORDER BY session, key").all().map((r) => ({ ...r })); db.close();
    s.db.exec(`${V2} DROP INDEX calls_time; CREATE INDEX calls_name ON calls(project, type, name, ended_at); DROP INDEX events_kind; DROP INDEX events_call; CREATE INDEX events_call ON events(session, call); DROP INDEX sessions_number; ALTER TABLE sessions DROP COLUMN number; ALTER TABLE projects DROP COLUMN last_number; PRAGMA user_version = 1`); s.close();
    const again = new Store(file, () => T0 + 60_000); closing.push(again);
    expect(shape(again.db)).toEqual(want); expect(numbers(again)).toEqual([[S(1), 2], [S(2), 1], [S(3), 1]]); expect(again.db.prepare("SELECT * FROM turns ORDER BY session, key").all().map((r) => ({ ...r }))).toEqual(before);
    again.syncProjects([project()]); again.append(turn(T0 + 9, 1, { session: S(9) })); expect(numbers(again).at(-1)).toEqual([S(9), 3]);
  });
});

describe("도구 통계", () => {
  const noon = (shift = 0) => { const d = new Date(T0); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + shift, 12).getTime(); };
  test("결과별 건수, 가운데값, 가장 긴 호출", () => {
    const at = noon(), more = { client: "codex" as const, session: S(2) }, { q } = lab([
      ...tool(at, 100, 1), ...tool(at + 200, 300, 2, { outcome: "error" }), ...tool(at + 600, 900, 3), ...tool(at, 50, 4, { ...more, tool: "x" }), ...tool(at, 70, 5, { ...more, tool: "x" }),
      event("tool.started", at + 10, { turn: T(1), call: C(6), tool: "Bash" }), event("tool.decision", at + 20, { source: "otel", turn: T(1), call: C(6), decision: "reject" }), event("tool.started", at + 30, { turn: T(1), call: C(7), tool: "Bash" }),
      event("tool.started", at, { turn: T(1), call: C(8), tool: "Bash" }), event("tool.finished", at + 1, { turn: T(1), call: C(8), tool: "Bash", outcome: "background" }), event("tool.background_ended", at + 60_000, { turn: T(3), call: C(8), outcome: "success" }),
    ], at + 120_000), [bash, x] = q.tools(MINE, { days: 7 }).rows;
    expect(bash).toMatchObject({ client: "claude", name: "Bash", calls: 6, success: 3, error: 1, denied: 1, unfinished: 1, unknown: 0, folded: 0, median_ms: 300, total_ms: 1300, longest: { ms: 900, session: SESSION, turn: T(1), call: C(3) } });
    expect(x).toMatchObject({ client: "codex", calls: 2, median_ms: 60, longest: { ms: 70, call: C(5) } }); expect(q.tools(MINE, { days: 7, client: "codex" }).rows).toHaveLength(1);
  });
  test("P95는 시간을 아는 호출이 20번부터 나오고, 순서와 상관없이 100번 중 95번째다", () => {
    const at = noon(), p95 = (times: number[], more: CleanEvent[] = []) => lab([...times.flatMap((ms, i) => tool(at + i * 1000, ms, i + 1)), ...more], at + 600_000).q.tools(MINE, { days: 7 }).rows[0]!.p95_ms, upTo = (n: number) => Array.from({ length: n }, (_, i) => (i + 1) * 10);
    expect([p95(upTo(19)), p95(upTo(20)), p95(upTo(20).reverse()), p95(upTo(100)), p95(upTo(101))]).toEqual([null, 190, 190, 950, 960]);
    expect(p95(upTo(19), [event("tool.started", at, { turn: T(1), call: C(900), tool: "Bash" })])).toBeNull(); // 끝을 모르는 호출은 세지 않는다
  });
  test("사용자 시간대의 자정에서 자르고, 날짜별 합은 표의 합과 같다", () => {
    const start = new Date(noon()); start.setHours(0, 0, 0, 0); const zero = start.getTime(), { q } = lab([...tool(zero - 100, 99, 1), ...tool(zero - 100, 100, 2, { outcome: "error" }), ...tool(zero + 5 * 3_600_000, 10, 3)], noon());
    const today = q.tools(MINE, { days: 1 }), week = q.tools(MINE, { days: 7 }), total = (l: { calls: number }[]) => l.reduce((n, b) => n + b.calls, 0);
    expect([today.from, today.rows[0]!.calls, today.rows[0]!.error]).toEqual([zero, 2, 1]); expect(today.buckets.length).toBeGreaterThanOrEqual(23); expect(today.buckets.filter((b) => b.calls).map((b) => [b.from - zero, b.calls, b.errors])).toEqual([[0, 1, 1], [5 * 3_600_000, 1, 0]]);
    expect(week.buckets.map((b) => b.calls)).toEqual([0, 0, 0, 0, 0, 1, 2]); expect(total(week.buckets)).toBe(total(week.rows)); expect(week.buckets.every((b, i) => i === 0 || b.from === week.buckets[i - 1]!.to)).toBe(true);
  });
  test("보존 기간이 지난 기록은 횟수와 실패만 이어서 센다", () => {
    const { s, q, go } = lab([...tool(noon(), 100, 1), ...tool(noon() + 200, 300, 2, { outcome: "error" }), event("turn.ended", noon() + 1000, { turn: T(1), outcome: "completed" })], noon() + 5000); go(noon(20)); s.purge(); s.append(tool(noon(20), 40, 3, { session: S(7), turn: T(7) })); go(noon(20) + 1000);
    const long = q.tools(MINE, { days: 90 }); expect(long.rows).toHaveLength(1); expect(long.rows[0]).toMatchObject({ calls: 3, folded: 2, success: 1, error: 1, median_ms: 40, longest: { ms: 40 } });
    expect(long.buckets.filter((b) => b.calls).map((b) => [b.calls, b.errors])).toEqual([[2, 1], [1, 0]]); expect(long.buckets).toHaveLength(90); expect(q.tools(MINE, { days: 7 }).rows[0]).toMatchObject({ calls: 1, folded: 0 }); expect(long.detail_from).toBe(noon(20) + 1000 - 14 * DAY);
  });
});
