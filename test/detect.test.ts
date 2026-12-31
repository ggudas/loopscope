import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { CleanEvent } from "../src/events.ts";
import { Store } from "../src/store.ts";
import { A, C, R, SESSION, T, T0, event, project, tempDir } from "./helpers.ts";

const MIN = 60_000, opened: Store[] = []; afterAll(() => { for (const s of opened) s.close(); });
const open = (now: number) => { let at = now; const s = new Store(join(tempDir(), "d.db"), () => at); opened.push(s); s.syncProjects([project()]); return { s, go: (t: number) => { at = t; } }; };
const alerts = (s: Store) => (s.db.prepare("SELECT rule, name, command, count, call, started_at, at, ended_at FROM alerts ORDER BY at, rule").all() as Record<string, string | number | null>[]).map((r) => ({ ...r }));
// 규칙, 이름, 횟수, 시작·기준을 넘은 때·끝(시작한 시각부터의 분). 이어지고 있으면 끝은 null
const found = (s: Store) => alerts(s).map((a) => [a.rule, `${a.name}${a.command ? `/${a.command}` : ""}`, a.count, ...[a.started_at, a.at, a.ended_at].map((v) => v === null ? null : Number((((v as number) - T0) / MIN).toFixed(2)))]);
const seen = (events: CleanEvent[], now = T0 + 5 * 3_600_000) => { const { s } = open(now); s.append(events); return found(s); };
const start = event("turn.started", T0, { turn: T(1), trigger: "user" }), end = (at: number, more: Partial<CleanEvent> = {}) => event("turn.ended", at, { turn: T(1), outcome: "completed", ...more });
// 호출 하나. i번째 초에 시작해 0.5초 걸린다
const call = (i: number, tool: string, outcome: "success" | "error" | "denied" = "success", more: Partial<CleanEvent> = {}) => { const at = T0 + i * 1000, of = { turn: T(1), call: C(i), tool, ...more }; return outcome === "denied" ? [event("tool.started", at, of), event("tool.decision", at + 100, { ...of, source: "otel", decision: "reject" })] : [event("tool.started", at, of), event("tool.finished", at + 500, { ...of, source: "otel", outcome, duration_ms: 500, evidence: "otel.tool_result" })]; };
const names = (list: ReturnType<typeof seen>) => list.map(([rule, name, count]) => [rule, name, count]);

describe("연달아 실패", () => {
  test("MCP는 서버째로 세 번, 다른 도구는 다섯 번부터다", () => {
    const mcp = (n: number) => [start, ...Array.from({ length: n }, (_, i) => call(i + 1, `mcp__docs__${i % 2 ? "read" : "search"}`, "error")).flat(), end(T0 + 60_000)];
    expect(seen(mcp(2))).toEqual([]); expect(seen(mcp(3))).toEqual([["failing", "mcp__docs", 3, 0.02, 0.06, 0.06]]); expect(names(seen(mcp(7)))).toEqual([["failing", "mcp__docs", 7]]);
    const shell = (n: number) => [start, ...Array.from({ length: n }, (_, i) => call(i + 1, "Bash", "error", { command: "test" })).flat(), end(T0 + 60_000)];
    expect(seen(shell(4))).toEqual([]); expect(names(seen(shell(5)))).toEqual([["failing", "Bash/test", 5]]);
  });
  test("성공하면 처음부터 다시 세고, 거절이나 다른 도구의 성공은 세는 데 끼지 않는다", () => {
    const s = "mcp__docs__search";
    expect(seen([start, ...call(1, s, "error"), ...call(2, s, "error"), ...call(3, s), ...call(4, s, "error"), ...call(5, s, "error"), end(T0 + 60_000)])).toEqual([]);
    expect(names(seen([start, ...call(1, s, "error"), ...call(2, "Read"), ...call(3, s, "denied"), ...call(4, s, "error"), ...call(5, "mcp__shop__find"), ...call(6, s, "error"), end(T0 + 60_000)]))).toEqual([["failing", "mcp__docs", 3]]);
  });
  test("하위 에이전트가 나란히 실패한 것은 이어진 것으로 세지 않는다", () => {
    const s = "mcp__docs__search", by = (n: number) => ({ agent: A(n) });
    expect(seen([start, ...call(1, s, "error", by(1)), ...call(2, s, "error", by(2)), ...call(3, s, "error"), end(T0 + 60_000)])).toEqual([]); expect(names(seen([start, ...[1, 3, 5].flatMap((i) => [...call(i, s, "error", by(1)), ...call(i + 1, s, "success", by(2))]), end(T0 + 60_000)]))).toEqual([["failing", "mcp__docs", 3]]);
  });
  test("진행 중인 턴에서 끊기지 않았으면 이어지는 것이고, 성공하면 끝난 것이다", () => {
    const { s } = open(T0 + 20_000), tool = "mcp__docs__search"; s.append([start, ...[1, 2, 3].flatMap((i) => call(i, tool, "error"))]); expect(alerts(s)[0]).toMatchObject({ count: 3, call: C(3), ended_at: null });
    s.append(call(4, tool)); expect(alerts(s)).toMatchObject([{ rule: "failing", count: 3, at: T0 + 3500, ended_at: T0 + 3500 }]);
  });
});

describe("같은 입력 되풀이", () => {
  const again = (i: number, tool: string, repeat: number) => call(i, tool, "success", { repeat });
  test("같은 도구를 같은 입력으로 다섯 번 이어서 부르면 걸린다", () => {
    const poll = (n: number, from = 1) => [start, ...Array.from({ length: n }, (_, i) => again(i + 1, "Read", from + i)).flat(), end(T0 + 60_000)];
    expect(seen(poll(4))).toEqual([]); expect(seen(poll(5))).toEqual([["repeating", "Read", 5, 0.02, 0.09, 0.09]]); expect(names(seen(poll(12, 7)))).toEqual([["repeating", "Read", 12]]); // 앞선 턴에서 이미 여섯 번 불렀다
  });
  test("사이에 다른 일을 했거나 입력이 다르면 걸리지 않는다", () => {
    expect(seen([start, ...[1, 2, 3, 4, 5, 6].flatMap((n) => [...again(n * 2, "Bash", n), ...again(n * 2 + 1, "Edit", 1)]), end(T0 + 60_000)])).toEqual([]); // 고치고 시험하기를 되풀이
    expect(seen([start, ...[1, 2, 3, 4, 5, 6].flatMap((n) => again(n, "Read", 1)), end(T0 + 60_000)])).toEqual([]); expect(seen([start, ...[1, 2, 3, 4, 5, 6].flatMap((n) => call(n, "Read")), end(T0 + 60_000)])).toEqual([]); // 반복 횟수를 모른다
  });
  test("둘이나 셋을 번갈아 되풀이한 것도 찾고, 되풀이한 횟수로 센다", () => {
    const turns = (list: string[], n: number) => [start, ...Array.from({ length: n * list.length }, (_, i) => again(i + 1, list[i % list.length]!, Math.floor(i / list.length) + 1)).flat(), end(T0 + 60_000)];
    expect(names(seen(turns(["Read", "Grep"], 5)))).toEqual([["repeating", "Read", 5]]); expect(names(seen(turns(["Read", "Grep", "Glob"], 6)))).toEqual([["repeating", "Read", 6]]); expect(seen(turns(["Read", "Grep"], 4))).toEqual([]);
  });
});

describe("기다림과 긴 실행", () => {
  const begun = (tool: string, at = 0) => event("tool.started", T0 + at, { turn: T(1), call: C(1), tool }), done = (tool: string, from: number, to: number) => event("tool.finished", T0 + to, { source: "otel", turn: T(1), call: C(1), tool, outcome: "success", duration_ms: to - from, evidence: "otel.tool_result" });
  const asked = event("permission.requested", T0 + 1000, { turn: T(1), tool: "Bash" }), accepted = event("tool.decision", T0 + 2000, { source: "otel", turn: T(1), call: C(1), decision: "accept" });
  test("답하지 않은 승인 요청은 5분부터 걸리고, 답하면 풀린다", () => {
    const { s, go } = open(T0 + 4 * MIN); s.append([start, begun("Bash"), asked]); expect(found(s)).toEqual([]); go(T0 + 5 * MIN); expect(s.recheck()).toEqual([]); go(T0 + 5 * MIN + 1000); expect(s.recheck()).toEqual([SESSION]);
    expect(found(s)).toEqual([["waiting", "Bash", null, 0.02, 5.02, null]]); go(T0 + 7 * MIN); expect(s.recheck()).toEqual([]); // 이미 알린 것은 새것이 아니다
    s.append([event("tool.decision", T0 + 7 * MIN, { source: "otel", turn: T(1), call: C(1), decision: "accept" })]); expect(found(s)).toEqual([]);
    s.append([done("Bash", 7 * MIN, 7 * MIN + 500)]); expect(found(s)).toEqual([["waiting", "Bash", null, 0.02, 5.02, 7]]); // 실행 시각을 알게 되면 기다린 시간도 안다
  });
  test("바로 승인한 명령은 오래 실행돼도 기다린 것이 아니다", () => { const { s, go } = open(T0 + 3000); s.append([start, begun("Bash"), asked, accepted]); go(T0 + 9 * MIN); s.recheck(); expect(found(s)).toEqual([]); go(T0 + 11 * MIN); s.recheck(); expect(found(s)).toEqual([["long_call", "Bash", null, 0, 10, null]]); });
  test("사람에게 묻는 도구는 느린 도구로 보지 않는다", () => { for (const tool of ["AskUserQuestion", "mcp__echoloop__ask"]) expect(seen([start, begun(tool), done(tool, 0, 30 * MIN), end(T0 + 31 * MIN)])).toEqual([["waiting", tool, null, 0, 5, 30]]); });
  test("10분 넘게 실행된 도구를 찾되, 하위 에이전트와 백그라운드 명령은 뺀다", () => {
    expect(seen([start, begun("Bash"), done("Bash", 0, 12 * MIN), end(T0 + 13 * MIN)])).toEqual([["long_call", "Bash", null, 0, 10, 12]]); expect(seen([start, begun("Bash"), done("Bash", 0, 9 * MIN), end(T0 + 13 * MIN)])).toEqual([]); expect(seen([start, begun("Agent"), done("Agent", 0, 30 * MIN), end(T0 + 31 * MIN)])).toEqual([]);
    expect(seen([start, begun("Bash"), event("tool.finished", T0 + 100, { turn: T(1), call: C(1), tool: "Bash", outcome: "background" }), end(T0 + 200), event("tool.background_ended", T0 + 40 * MIN, { turn: T(2), call: C(1), outcome: "success" }), event("turn.ended", T0 + 40 * MIN + 100, { turn: T(2), outcome: "completed" })])).toEqual([]);
  });
});

describe("끊긴 신호와 긴 턴", () => {
  const model = (from: number, to: number) => event("model.finished", T0 + to, { source: "otel", turn: T(1), request: R(1), outcome: "completed", duration_ms: to - from });
  test("실행 중인 것이 없는데 10분 동안 신호가 없으면 걸리고, 다시 오면 끝난 구간으로 남는다", () => {
    const { s, go } = open(T0 + 2000); s.append([start, ...call(1, "Read")]); go(T0 + 10 * MIN); expect(s.recheck()).toEqual([]); go(T0 + 10 * MIN + 2000); expect(s.recheck()).toEqual([SESSION]); expect(found(s)).toEqual([["silent", "", null, 0.03, 10.03, null]]); expect(alerts(s)[0]!.call).toBe(C(1));
    go(T0 + 15 * MIN); s.append([event("tool.started", T0 + 15 * MIN, { turn: T(1), call: C(2), tool: "Read" })]); expect(found(s)).toEqual([["silent", "", null, 0.03, 10.03, 15]]);
  });
  test("도구나 모델 요청이 실행 중이면 끊긴 것이 아니다", () => {
    const { s, go } = open(T0 + 2000); s.append([start, event("tool.started", T0 + 1000, { turn: T(1), call: C(1), tool: "Agent" })]); go(T0 + 40 * MIN); s.recheck(); expect(found(s)).toEqual([]);
    const late = open(T0 + 2000); late.s.append([start]); late.go(T0 + 14 * MIN); late.s.recheck(); expect(found(late.s)).toHaveLength(1); late.s.append([model(500, 13 * MIN), ...call(781, "Read")]); expect(found(late.s)).toEqual([]); // Claude는 모델 요청을 끝난 뒤에야 알려 준다
  });
  test("끝난 턴과 세션이 닫힌 턴은 그 뒤의 시간을 세지 않는다", () => { expect(seen([start, ...call(1, "Read"), end(T0 + 3000), event("tool.background_ended", T0 + 50 * MIN, { turn: T(1), call: C(9), outcome: "success" })])).toEqual([]); expect(seen([start, ...call(1, "Read"), event("session.closed", T0 + 2000, { source: "collector" })])).toEqual([]); });
  test("한 시간 넘게 일한 턴을 찾되, 신호가 없는 시간은 일한 것으로 보지 않는다", () => {
    const busy = (minutes: number) => [start, ...Array.from({ length: minutes }, (_, i) => call(i * 60 + 1, "Read")).flat()];
    expect(seen([...busy(70), end(T0 + 70 * MIN)])).toEqual([["long_turn", "", null, 0, 60, 70]]); expect(seen([...busy(50), end(T0 + 50 * MIN)])).toEqual([]);
    const sub = [event("agent.started", T0 + 1, { turn: T(1), agent_type: "worker" }), ...busy(70), end(T0 + 70 * MIN)].map((e) => ({ ...e, client: "codex" as const, agent: A(1) })); expect(seen(sub)).toEqual([]); // 하위 에이전트의 턴이 길면 그 일을 시킨 턴도 길다. 한 번만 알린다
    const { s, go } = open(T0 + 50 * MIN); s.append(busy(50)); go(T0 + 90 * MIN); s.recheck(); expect(found(s).map(([rule]) => rule)).toEqual(["silent"]);
  });
  test("오류로 끝난 턴은 오류 종류와 함께 남긴다", () => expect(seen([start, end(T0 + 5 * MIN, { outcome: "error", error_type: "rate_limit" })])).toEqual([["turn_failed", "rate_limit", null, 5, 5, 5]]));
  test("오래 조용한 턴은 하루가 지나면 다시 보지 않는다", () => { const { s, go } = open(T0 + 2000); s.append([start, event("tool.started", T0 + 1000, { turn: T(1), call: C(1), tool: "Bash" })]); go(T0 + 26 * 3_600_000); expect(s.recheck()).toEqual([]); expect(found(s)).toEqual([]); });
});
