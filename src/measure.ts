// 저장한 값에서 계산해 보여 주는 값. 웹 화면과 조회용 MCP가 같은 함수를 써서 같은 값을 낸다.
import type { Call, ToolRow, TurnHead, Usage, UsageSum } from "./api.ts";

type Span = readonly [number, number];

// 겹친 구간을 한 번만 센 길이
export function union(spans: readonly Span[]): number {
  let total = 0, end = -Infinity;
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) { if (b > end) { total += b - Math.max(a, end); end = b; } }
  return total;
}
// 사람이 기다린 시간. 백그라운드로 돌린 명령과, 시작이나 끝을 모르는 것은 넣지 않는다. 실행 중이면 지금까지 센다.
export const busy = (calls: readonly Pick<Call, "outcome" | "background" | "started_at" | "ended_at">[], now: number) => union(calls.flatMap((c) => {
  const end = c.ended_at ?? (c.outcome === "running" ? now : null);
  return !c.background && c.started_at !== null && end !== null ? [[c.started_at, end] as const] : [];
}));

export const turnLength = (t: Pick<TurnHead, "outcome" | "started_at" | "ended_at" | "last_at">, now: number) => (t.ended_at ?? (t.outcome === "running" ? now : t.last_at)) - t.started_at;
export const callLength = (c: Pick<Call, "outcome" | "started_at" | "duration_ms">, now: number) => c.duration_ms ?? (c.outcome === "running" && c.started_at !== null ? now - c.started_at : null);
// 승인을 기다린 구간. 실행은 승인한 뒤에 시작한다.
export const waited = (c: Pick<Call, "approval_at" | "started_at">): [number, number] | null => c.approval_at !== null && c.started_at !== null && c.started_at - c.approval_at >= 100 ? [c.approval_at, c.started_at] : null;

// 입력은 캐시를 뺀 값이고 추론은 출력에 들어 있다. 받은 것이 하나도 없으면 null이다.
export function tokens(u: Usage): { total: number; cached: number } | null {
  const parts = [u.input_tokens, u.cache_read_tokens, u.cache_write_tokens, u.output_tokens];
  return parts.every((v) => v === null) ? null : { total: parts.reduce<number>((a, b) => a + (b ?? 0), 0), cached: u.cache_read_tokens ?? 0 };
}
// 사용량 더하기. 모르는 값은 건너뛰고, 모두 모르면 모르는 것으로 남긴다.
export const noUsage = (): UsageSum => ({ requests: 0, completed: 0, measured: 0, input_tokens: null, cache_read_tokens: null, cache_write_tokens: null, output_tokens: null, reasoning_tokens: null, cost_usd_micros: null });
export function addUsage(sum: UsageSum, u: UsageSum): UsageSum {
  for (const k of ["requests", "completed", "measured"] as const) sum[k] += u[k];
  for (const k of ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "cost_usd_micros"] as const) if (u[k] !== null) sum[k] = (sum[k] ?? 0) + u[k];
  return sum;
}
// 실제로 실행된 호출 가운데 실패한 비율. 거절되거나 중단된 호출과 결과를 모르는 호출은 뺀다.
export function failureRate(r: Pick<ToolRow, "calls" | "error" | "denied" | "interrupted" | "unfinished" | "unknown">): number | null {
  const ran = r.calls - r.denied - r.interrupted - r.unfinished - r.unknown;
  return ran > 0 ? r.error / ran : null;
}
