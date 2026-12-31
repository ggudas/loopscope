// 기간 보고서의 문장과 표. 숫자를 세는 규칙은 usage.test와 query.test가 본다.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, test } from "vitest";
import type { CleanEvent } from "../src/events.ts";
import { Reader } from "../src/query.ts";
import { byModel, byProject, failing, findings, found, gather, headline, heaviest, isEmpty, title, trends, type Report } from "../src/report.ts";
import { Store } from "../src/store.ts";
import { C, PROJECT, R, T, T0, event, project, tempDir } from "./helpers.ts";

const OTHER = "p_00000002", ALL = [PROJECT, OTHER], S = (n: number) => `s_${n.toString(16).padStart(16, "0")}`, closing: { close: () => void }[] = []; afterAll(() => { for (const x of closing) x.close(); });
const noon = (n: number, minutes = 0) => { const d = new Date(T0); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12, minutes).getTime(); };
const lab = (now: number) => { const file = join(tempDir(), "r.db"), s = new Store(file, () => now); s.syncProjects([project(), project({ id: OTHER, alias: "beta", created_at: 2 })]); const db = new DatabaseSync(file, { readOnly: true }); closing.push(db, s); return { s, q: new Reader(db, () => now) }; };
const moving = (now: number) => { const file = join(tempDir(), "m.db"), s = new Store(file, () => now); s.syncProjects([project(), project({ id: OTHER, alias: "beta", created_at: 2 })]); const db = new DatabaseSync(file, { readOnly: true }); closing.push(db, s); return { s, go: (at: number) => new Reader(db, () => at) }; }; // 지난 시각을 지금으로 삼아 읽는다
let n = 0;
const turn = (at: number, tools: ["success" | "error", string][] = [], of: Partial<CleanEvent> = {}, { usage = {}, open = false } = {}) => {
  const who = { session: S(1), turn: T(++n), ...of }, list = [event("turn.started", at, { ...who, trigger: "user" }), event("model.finished", at + 900, { ...who, source: "otel", request: R(n), model: who.client === "codex" ? "gpt" : "opus", outcome: "completed", duration_ms: 800, cached_tokens: 900, output_tokens: 10, ...(who.client === "codex" ? { input_tokens: 1000 } : { input_tokens: 100, cost_usd_micros: 2_500 }), ...usage })]; // Codex의 입력에는 캐시가 들어 있다
  tools.forEach(([outcome, tool], i) => { const call = { ...who, call: C(n * 100 + i), tool }; list.push(event("tool.started", at + 1000 * (i + 1), call), event("tool.finished", at + 1000 * (i + 1) + 400, { ...call, source: "otel", outcome, duration_ms: 400, evidence: "otel.tool_result" })); });
  return open ? list : [...list, event("turn.ended", at + 1000 * (tools.length + 2), { ...who, outcome: "completed" })];
};
const bad = (name: string, times: number) => Array.from({ length: times }, () => ["error", name] as ["error", string]);

test("합계, 표, 이상 징후를 사람이 읽는 말로 적는다", () => {
  const { s, q } = lab(noon(0)); s.append([...turn(noon(0, -30), [["success", "Read"], ...bad("mcp__docs__search", 3)]), ...turn(noon(0, -20), [["success", "Read"], ["error", "Read"]], { project: OTHER, session: S(2) }), ...turn(noon(0, -10), bad("mcp__docs__read", 4), { client: "codex", session: S(3) }, { open: true })]);
  const r = gather(q, ALL, 7), stamp = (at: number) => { const d = new Date(at); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }, date = (at: number) => `${new Date(at).getMonth() + 1}월 ${new Date(at).getDate()}일`;
  expect(title(r)).toBe(`${date(noon(-6))}~${date(noon(0))} (7일)`); expect(title(gather(q, ALL, 1))).toBe(`${date(noon(0))} 12:00까지`); expect(isEmpty(r)).toBe(false);
  expect(headline(r)).toEqual(["내 요청 3회, 모델 요청 3회, 도구 10회 (실패 8회)", "토큰 3,030 (캐시 89%)", "추정 비용 $0.0050 (Claude Code만). 구독 청구액이 아닙니다"]);
  expect(byProject(r)).toEqual([["프로젝트", "내 요청", "모델 요청", "토큰", "추정 비용"], ["alpha", "2", "2", "2,020", "$0.0025"], ["beta", "1", "1", "1,010", "$0.0025"]]);
  expect(byModel(r).slice(1).map((row) => row[0])).toEqual(["opus", "gpt"]); expect(byModel(r).at(-1)!.at(-1)).toBe("-"); expect(heaviest(r, 1)).toHaveLength(2); expect(heaviest(r)[1]![0]).toMatch(/^(alpha|beta) S-1 · 턴 1$/);
  expect(failing(r)).toEqual([["실패가 많은 도구", "호출", "실패", "실패율"], ["docs.read (Codex)", "4", "4", "100%"], ["docs.search (Claude Code)", "3", "3", "100%"], ["Read (Claude Code)", "3", "1", "33%"]]);
  expect(found(r)).toBe(2); expect(findings(r)).toEqual(["지금  연속 실패: docs 서버 4번  (alpha S-2 · 턴 1, Codex)", `${stamp(noon(0, -30))}  연속 실패: docs 서버 3번  (alpha S-1 · 턴 1, Claude Code)`]);
  expect(JSON.stringify(gather(q, [OTHER], 7))).not.toMatch(/alpha|docs|p_00000001/);
});
test("끝난 날의 보고서에는 그 뒤에 생긴 것이 들어가지 않는다", () => {
  const { s, go } = moving(noon(1)); s.append([...turn(noon(-1)), ...turn(noon(0), [["success", "Read"], ...bad("mcp__docs__search", 3)]), ...turn(noon(1, -30), [...bad("mcp__late__x", 4), ["success", "Read"]]), ...turn(noon(1, -20), bad("mcp__late__y", 3), {}, { open: true })]);
  const r = gather(go(noon(1) - 43_200_001), ALL, 1); expect(title(r)).toMatch(/^\d+월 \d+일$/); expect(headline(r)).toEqual(["내 요청 1회, 모델 요청 1회, 도구 4회 (실패 3회)", "토큰 1,010 (캐시 89%). 전날 대비 비슷함", "추정 비용 $0.0025. 구독 청구액이 아닙니다"]); expect(found(r)).toBe(1); expect(heaviest(r)).toHaveLength(2); expect(JSON.stringify(r)).not.toContain("late");
});
test("받지 못한 토큰은 0으로 적지 않고, 앞선 기간이 있을 때만 견준다", () => {
  const none = { input_tokens: null, cached_tokens: null, output_tokens: null, cost_usd_micros: null } as never, { s, q } = lab(noon(0)); expect(isEmpty(gather(q, ALL, 7))).toBe(true);
  s.append(turn(noon(0, -30), [], {}, { usage: none })); expect(headline(gather(q, ALL, 1))).toEqual(["내 요청 1회, 모델 요청 1회, 도구 0회", "토큰을 받지 못했습니다."]);
  s.append([...turn(noon(0, -20)), ...turn(noon(0, -10)), ...turn(noon(-1, -20))]); expect(headline(gather(q, ALL, 1))[1]).toBe("토큰 2,020 (캐시 89%), 일부만 받음. 어제 이맘때 대비 100% 많음"); expect(headline(gather(q, ALL, 7))[1]).not.toContain("대비");
});
test("평소와 다른 점은 견준 값까지 적는다", () => {
  const at = (now: number) => ({ usage: { now }, alerts: { trends: [{ rule: "token_surge", tokens: 9_000_000, usual: 2_000_000 }, { rule: "slower", client: "claude", name: "mcp__docs__search", median_ms: 3_300, usual_ms: 1_100 }] } }) as unknown as Report; expect(trends(at(noon(1) - 43_200_001))[0]).toMatch(/^이날 토큰/); // 끝난 날의 보고서
  expect(trends(at(noon(0)))).toEqual(["오늘 토큰 9,000,000: 평소 하루(2,000,000)의 4.5배", "느려진 도구: docs.search (Claude Code) 가운데값 3.3초, 평소(1.1초)의 3.0배"]);
});
