// 화면에서 쓰는 계산. 브라우저 없이 확인할 수 있는 것만 여기서 본다.
import { describe, expect, test } from "vitest";
import type { Call } from "../src/api.ts";
import { failureRate, tokens, turnLength, waited } from "../src/measure.ts";
import { axisOf, place, ticks, windowAxis } from "../web/src/axis.ts";
import { approval, dollars, finding, findingLine, mark, outcome, percent, place as placeOf, short, span, toolName, trigger, turnStart, versus } from "../web/src/format.ts";
import { href, parse, type Route } from "../web/src/route.ts";

const call = (more: Partial<Call>): Call => ({
  id: "c_1", type: "tool", name: "Bash", agent: null, command: null, repeat: null, purpose: null, attempt: null, outcome: "success", error_type: null, exit_code: null, status_code: null, evidence: null, conflict: false,
  decision: null, decided_by: null, approval_at: null, background: false, started_at: null, ended_at: null, duration_ms: null, ttft_ms: null, time_source: null,
  input_tokens: null, cache_read_tokens: null, cache_write_tokens: null, output_tokens: null, reasoning_tokens: null, cost_usd_micros: null, ...more,
});

describe("숫자와 말", () => {
  test("걸린 시간은 단위가 바뀌는 곳에서도 60초나 60분으로 적히지 않는다", () => {
    expect([0, 420, 999.6, 1000, 12_400, 59_949, 59_950, 60_000, 192_000, 3_599_400, 3_599_600, 7_500_000, 7_199_999].map(span)).toEqual(["0ms", "420ms", "1.0초", "1.0초", "12.4초", "59.9초", "1분", "1분", "3분 12초", "59분 59초", "1시간", "2시간 5분", "2시간"]);
    expect([0, 500, 30_000, 60_000, 90_000, 3_600_000, 4_500_000, -500].map(mark)).toEqual(["0초", "0.5초", "30초", "1분", "1분 30초", "1시간", "1시간 15분", "-0.5초"]);
  });
  test("토큰은 받은 것만 더하고, 하나도 없으면 0이 아니라 모름이다", () => {
    expect(tokens(call({}))).toBeNull(); expect(tokens(call({ input_tokens: 200, cache_read_tokens: 1000, output_tokens: 40, reasoning_tokens: 30 }))).toEqual({ total: 1240, cached: 1000 });
  });
  test("큰 수와 비용, 비율은 자리에 맞춰 줄인다", () => {
    expect([0, 9_999, 10_000, 3_450_000, 123_456_789].map(short)).toEqual(["0", "9,999", "1만", "345만", "1.2억"]); expect([0, 500, 9_999, 10_000, 1_234_560_000].map(dollars)).toEqual(["$0.00", "$0.0005", "$0.0100", "$0.01", "$1,234.56"]);
    expect([percent(0, 0), percent(0, 5), percent(1, 300), percent(16, 100), percent(5, 5)]).toEqual(["0%", "0%", "0.3%", "16%", "100%"]);
    const used = (n: number | null) => call({ input_tokens: n }), compare = (a: number | null, b: number | null) => versus(used(a), used(b));
    expect([compare(132, 100), compare(60, 100), compare(100, 100), compare(299, 100), compare(310, 100), compare(null, 100), compare(100, null), compare(100, 0)]).toEqual(["32% 많음", "40% 적음", "비슷함", "199% 많음", "3.1배", "100% 적음", null, null]);
  });
  test("이상 징후는 본 것만 적고, 되풀이한 호출은 의심이라고 적는다", () => {
    const at = { started_at: 0, ended_at: 12 * 60_000 }, line = (rule: string, name: string, command: string, count: number | null, more = {}) => findingLine({ rule, name, command, count, ...at, ...more } as never, 20 * 60_000);
    expect([
      line("failing", "mcp__docs", "", 4), line("failing", "Bash", "test", 5), line("repeating", "mcp__shop_api__get_status", "", 7), line("waiting", "Bash", "install", null), line("silent", "", "", null), line("silent", "", "", null, { ended_at: null }),
      line("long_call", "Agent", "", null), line("long_turn", "", "", null), line("turn_failed", "rate_limit", "", null), line("turn_failed", "", "", null),
    ]).toEqual(["연속 실패: docs 서버 4번", "연속 실패: Bash 테스트 5번", "반복 호출 의심: shop_api.get_status 같은 입력 7번", "오래 기다림: Bash 설치 12분", "신호 끊김: 12분", "신호 끊김: 20분째", "오래 걸린 도구: Agent 12분", "긴 턴: 12분", "오류로 끝난 턴: 사용량 제한", "오류로 끝난 턴: 알 수 없는 오류"]);
    expect(finding({ rule: "failing", name: "mcp__a_b", command: "", count: 3, ...at }, 0)).toEqual({ title: "연속 실패", what: "a_b 서버", how: "3번" }); expect([placeOf({ alias: "shop", number: 12, turn_number: 3, agent: null }), placeOf({ alias: "shop", number: 12, turn_number: 1, agent: "a_1" })]).toEqual(["shop S-12 · 턴 3", "shop S-12 · 하위 에이전트 1"]);
  });
  test("호출의 결과는 저장된 값 그대로 나오지 않는다", () => { for (const v of ["success", "error", "interrupted", "background", "unknown", "running", "denied", "not_run", "unclosed"]) expect(outcome(v), v).toMatch(/[가-힣]/); });
  test("MCP 도구는 서버와 도구 이름만, 승인은 결정과 결정한 쪽을 적는다", () => {
    expect(["mcp__docs__search", "mcp__a_b__c__d", "Bash", "(가려짐)", null].map(toolName)).toEqual(["docs.search", "a_b.c__d", "Bash", "이름을 가린 도구", "이름을 모르는 도구"]);
    expect([approval(call({})), approval(call({ decision: "accept", decided_by: "user_permanent" })), approval(call({ decision: "reject", decided_by: "config" })), approval(call({ decided_by: "user" }))]).toEqual([null, "승인 · 사용자(항상 허용)", "거절 · 설정", "결정 · 사용자"]);
  });
  test("시작을 보지 못한 턴은 시작했다고 적지 않는다", () => {
    const at = new Date(2026, 11, 30, 22, 6).getTime(), say = (trigger: string | null, now = at) => turnStart({ started_at: at, trigger }, now);
    expect([say("user"), say("background"), say("other"), say(null), say(null, at + 86_400_000)]).toEqual(["22:06 시작", "22:06 시작", "22:06 시작", "22:06부터 기록", "12월 30일 22:06부터 기록"]); expect([trigger("user"), trigger("other")]).toEqual(["", "입력 없이 시작함"]); // other: 예약 작업
  });
  test("턴의 길이는 끝난 시각까지, 진행 중이면 지금까지, 끝을 모르면 마지막 활동까지다", () => {
    const t = { started_at: 1000, last_at: 5000 }; expect([turnLength({ ...t, outcome: "completed", ended_at: 6000 }, 9000), turnLength({ ...t, outcome: "running", ended_at: null }, 9000), turnLength({ ...t, outcome: "unclosed", ended_at: null }, 9000)]).toEqual([5000, 8000, 4000]);
  });
});

describe("시간축", () => {
  test("눈금은 딱 떨어지는 간격이고 축을 벗어나지 않는다", () => {
    expect(ticks(0, axisOf(0, 12_400), 8).map((t) => t.label)).toEqual(["0초", "2초", "4초", "6초", "8초", "10초", "12초"]); expect(ticks(0, axisOf(0, 12_400), 3).map((t) => t.label)).toEqual(["0초", "5초", "10초"]);
    expect(ticks(1000, axisOf(1000, 1300), 6).map((t) => t.at)).toEqual([1000, 1200, 1400, 1600, 1800, 2000]); // 1초보다 짧은 축
    expect(ticks(0, axisOf(95_000, 215_000), 5).map((t) => t.label)).toEqual(["2분", "2분 30초", "3분", "3분 30초"]); // 중간부터 보는 창
    for (const length of [1, 700, 9_999, 61_000, 3_700_000, 90_000_000, 5e9]) for (const max of [1, 3, 8]) { const axis = axisOf(5, 5 + length), list = ticks(5, axis, max); expect(list.length).toBeLessThanOrEqual(max + 1); expect(list.length).toBeGreaterThan(0); expect(list.every((t) => t.at >= axis.from && t.at <= axis.to)).toBe(true); }
  });
  test("막대의 자리는 실제 비율이고, 한쪽만 아는 기록은 점이다", () => {
    const axis = axisOf(0, 10_000);
    expect(place(call({ started_at: 1000, ended_at: 5200 }), axis, 0)).toEqual({ kind: "bar", from: 10, to: 52, open: false }); expect(place(call({ started_at: 4000, outcome: "running" }), axis, 6000)).toEqual({ kind: "bar", from: 40, to: 60, open: true });
    expect(place(call({ started_at: 4000, outcome: "unclosed" }), axis, 6000)).toEqual({ kind: "dot", at: 40 }); expect(place(call({ ended_at: 7000 }), axis, 6000)).toEqual({ kind: "dot", at: 70 }); expect(place(call({}), axis, 0)).toBeNull();
    expect(place(call({ started_at: 1000, ended_at: 50_000, background: true }), axis, 60_000)).toEqual({ kind: "bar", from: 10, to: 100, open: true }); // 턴보다 오래 돈 백그라운드 명령은 축의 끝에서 자른다
    expect(place(call({ started_at: 1000, background: true }), axis, 60_000)).toEqual({ kind: "bar", from: 10, to: 100, open: true });
  });
  test("승인을 기다린 구간은 실행 앞에만 있다", () => {
    expect(waited(call({ approval_at: 1000, started_at: 4000, ended_at: 5000 }))).toEqual([1000, 4000]); expect(waited(call({ approval_at: 4000, started_at: 4000 }))).toBeNull(); expect(waited(call({ started_at: 4000 }))).toBeNull();
  });
  test("일부만 불러왔으면 그 줄들이 걸친 구간을 축으로 쓴다", () => {
    const range = { from: 0, to: 100_000 }, calls = [call({ started_at: 40_000, ended_at: 47_000 }), call({ started_at: 42_000, ended_at: 44_000 }), call({ started_at: 45_000, ended_at: 90_000, background: true })];
    expect(windowAxis(calls, range, { first: false, last: false }, 100_000)).toEqual({ from: 40_000, to: 47_000 }); expect(windowAxis(calls, range, { first: true, last: true }, 100_000)).toEqual(range);
    expect(windowAxis(calls, range, { first: false, last: true }, 100_000)).toEqual({ from: 40_000, to: 100_000 }); expect(windowAxis([], range, { first: false, last: false }, 100_000)).toEqual(range);
  });
});

describe("주소", () => {
  test("보는 것을 적은 주소를 다시 읽으면 같은 것이 나온다", () => {
    const s = `s_${"1".repeat(16)}`, t = `t_${"2".repeat(16)}`, list: Route[] = [
      { view: "sessions", session: null, turn: "latest", call: null }, { view: "sessions", session: s, turn: "latest", call: null }, { view: "sessions", session: s, turn: t, call: null }, { view: "sessions", session: s, turn: "latest", call: `c_${"3".repeat(16)}` },
      { view: "sessions", session: s, turn: t, call: `r_${"3".repeat(16)}:1` }, { view: "sessions", session: s, turn: t, call: `r_${"3".repeat(16)}:` }, { view: "sessions", session: s, turn: t, call: `e_${"3".repeat(24)}:` }, { view: "tools", days: 7, client: null }, { view: "tools", days: 14, client: "codex" }, { view: "usage", days: 1, client: "claude" }, { view: "alerts", days: 90, client: null }, { view: "status" },
    ];
    for (const r of list) expect(parse(href(r))).toEqual(r);
  });
  test("모르는 주소는 세션 화면으로 간다", () => {
    for (const h of ["", "#", "#/", "#/x", "#/sessions/../../x", "#/sessions/s_1/t_1", "#c=abc"]) expect(parse(h)).toEqual({ view: "sessions", session: null, turn: "latest", call: null });
    for (const view of ["tools", "usage", "alerts"]) expect(parse(`#/${view}?days=3&client=x`)).toEqual({ view, days: 7, client: null });
  });
});
