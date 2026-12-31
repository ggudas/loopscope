// 시간축 계산. 막대의 위치와 길이는 실제 비율이고, 단위는 축 길이에 대한 백분율이다.
import type { Call } from "../../src/api.ts";
import { mark } from "./format.ts";

export interface Axis { from: number; to: number }
export interface Tick { at: number; label: string }
const S = 1000, M = 60 * S, H = 60 * M, DAY = 24 * H;
const STEPS = [S / 10, S / 5, S / 2, S, 2 * S, 5 * S, 10 * S, 15 * S, 30 * S, M, 2 * M, 5 * M, 10 * M, 15 * M, 30 * M, H, 2 * H, 6 * H, 12 * H, DAY];

export const percent = (at: number, { from, to }: Axis) => ((at - from) / (to - from)) * 100;
export const axisOf = (from: number, to: number): Axis => ({ from, to: Math.max(to, from + S) }); // 1초보다 짧은 축은 그리지 않는다

// 눈금은 턴이 시작한 때부터 센다. 축의 폭에 들어갈 만큼만 만든다.
export function ticks(origin: number, axis: Axis, max: number): Tick[] {
  const step = STEPS.find((s) => (axis.to - axis.from) / s <= max) ?? Math.ceil((axis.to - axis.from) / max / DAY) * DAY, list: Tick[] = [];
  for (let at = Math.ceil((axis.from - origin) / step) * step; origin + at <= axis.to; at += step) list.push({ at: origin + at, label: mark(at) });
  return list;
}

// 시작과 끝을 모두 아는 기록은 막대, 하나만 아는 기록은 점이다. 실행 중이면 지금까지, 백그라운드 명령은 축의 끝까지 그린다.
export type Mark = { kind: "bar"; from: number; to: number; open: boolean } | { kind: "dot"; at: number } | null;
export function place(c: Call, axis: Axis, now: number): Mark {
  const from = c.started_at, to = c.ended_at ?? (c.outcome === "running" || (c.background && from !== null) ? now : null);
  if (from === null || to === null) { const at = from ?? to; return at === null ? null : { kind: "dot", at: clamp(percent(at, axis)) }; }
  return { kind: "bar", from: clamp(percent(from, axis)), to: clamp(percent(Math.max(from, to), axis)), open: c.ended_at === null || to > axis.to };
}
const clamp = (v: number) => Math.min(100, Math.max(0, v));

// 불러온 줄에 맞춘 축. 턴 전체를 불러왔으면 턴의 처음부터 끝까지, 일부만 불러왔으면 그 줄들이 걸친 구간이다.
export function windowAxis(calls: readonly Call[], range: Axis, whole: { first: boolean; last: boolean }, now: number): Axis {
  let from = Infinity, to = -Infinity;
  for (const c of calls) {
    const a = c.started_at ?? c.ended_at, b = c.background ? c.started_at : c.ended_at ?? (c.outcome === "running" ? now : c.started_at);
    if (a !== null) from = Math.min(from, a); if (b !== null) to = Math.max(to, b);
  }
  return axisOf(whole.first || from === Infinity ? range.from : from, whole.last || to === -Infinity ? range.to : to);
}
