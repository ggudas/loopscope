// 기간 보고서. loopscope report와 EchoLoop의 일일·주간 알림이 같은 내용을 쓴다. 숫자는 웹 화면과 같은 조회에서 가져온다.
import type { AlertPage, ToolStats, UsageStats } from "./api.ts";
import { failureRate, tokens } from "./measure.ts";
import { midnight, type Reader, type Scope } from "./query.ts";
import { CLIENTS, clock, count, day, dollars, findingLine, percent, place, span, toolName, versus, when } from "./words.ts";

export interface Report { days: number; usage: UsageStats; tools: ToolStats; alerts: AlertPage }
export const gather = (reader: Reader, scope: Scope, days: number, limit = 10): Report => ({ days, usage: reader.usage(scope, { days }), tools: reader.tools(scope, { days }), alerts: reader.alerts(scope, { days, limit }) });

const total = (r: Report, k: "calls" | "error") => r.tools.rows.reduce((n, t) => n + t[k], 0);
export const isEmpty = (r: Report) => !r.usage.total.requests && !r.tools.rows.length;
// 하루가 다 끝난 뒤에 만든 것. 그때는 기간의 끝이 자정이다.
const isWhole = ({ usage: u }: Report) => midnight(u.now + 1) === u.now + 1;
export const title = (r: Report) => { const { days, usage: u } = r; return days === 1 ? isWhole(r) ? day(u.now) : `${day(u.now)} ${clock(u.now)}까지` : `${day(u.from)}~${day(u.now)} (${days}일)`; };

// 한눈에 볼 합계. 짧은 알림에도 그대로 쓴다.
export function headline(r: Report): string[] {
  const { usage: u } = r, used = tokens(u.total), calls = total(r, "calls"), errors = total(r, "error"), change = u.before && versus(u.before.now, u.before.total);
  return [
    `내 요청 ${count(u.asked)}회, 모델 요청 ${count(u.total.requests)}회, 도구 ${count(calls)}회${errors ? ` (실패 ${count(errors)}회)` : ""}`,
    used ? `토큰 ${count(used.total)}${used.cached ? ` (캐시 ${percent(used.cached, used.total)})` : ""}${u.total.measured < u.total.completed ? ", 일부만 받음" : ""}${change ? `. ${r.days === 1 ? isWhole(r) ? "전날" : "어제 이맘때" : `앞선 ${r.days}일`} 대비 ${change}` : ""}` : "토큰을 받지 못했습니다.",
    ...(u.total.cost_usd_micros === null ? [] : [`추정 비용 ${dollars(u.total.cost_usd_micros)}${u.models.some((m) => m.client === "codex") ? " (Claude Code만)" : ""}. 구독 청구액이 아닙니다`]),
  ];
}
export function trends(r: Report): string[] {
  return r.alerts.trends.map((t) => t.rule === "token_surge" ? `${isWhole(r) ? "이날" : "오늘"} 토큰 ${count(t.tokens)}: 평소 하루(${count(t.usual)})의 ${(t.tokens / t.usual).toFixed(1)}배` : `느려진 도구: ${toolName(t.name)} (${CLIENTS[t.client]}) 가운데값 ${span(t.median_ms)}, 평소(${span(t.usual_ms)})의 ${(t.median_ms / t.usual_ms).toFixed(1)}배`);
}
export const found = ({ alerts: a }: Report) => Object.values(a.counts).reduce((n, v) => n + v, 0);
export const findings = ({ alerts: a }: Report) => a.items.map((x) => `${x.ended_at === null ? "지금" : when(x.at, a.now)}  ${findingLine(x, a.now)}  (${place(x)}, ${CLIENTS[x.client]})`);

// 표로 보여 줄 것. 첫 줄은 머리글이다. 오른쪽에 맞출 열은 이름 열을 뺀 전부다.
type Rows = string[][];
const spent = (u: UsageStats["total"]) => { const t = tokens(u); return [t ? count(t.total) : "-", u.cost_usd_micros === null ? "-" : dollars(u.cost_usd_micros)]; };
export const byProject = ({ usage: u }: Report): Rows => [["프로젝트", "내 요청", "모델 요청", "토큰", "추정 비용"], ...u.projects.map((p) => [p.alias, count(p.asked), count(p.requests), ...spent(p)])];
export const byModel = ({ usage: u }: Report): Rows => [["모델", "모델 요청", "토큰", "추정 비용"], ...u.models.map((m) => [m.name ?? "이름을 모르는 모델", count(m.requests), ...spent(m)])];
export const heaviest = ({ usage: u }: Report, most = 5): Rows => [["토큰을 많이 쓴 턴", "시작", "토큰", "추정 비용"], ...u.heaviest.slice(0, most).map((t) => [place(t), when(t.started_at, u.now), ...spent(t)])];
// 실패가 많은 도구
export const failing = ({ tools }: Report, most = 5): Rows => [["실패가 많은 도구", "호출", "실패", "실패율"], ...tools.rows.filter((t) => t.error).sort((a, b) => b.error - a.error || b.calls - a.calls).slice(0, most).map((t) => { const rate = failureRate(t); return [`${toolName(t.name)} (${CLIENTS[t.client]})`, count(t.calls), count(t.error), rate === null ? "-" : percent(rate, 1)]; })];
