// 시간축과 그래프에 그리는 도형. 자리와 길이는 SVG 속성으로 넣어 실제 비율을 그대로 쓴다.
import { HStack } from "@astryxdesign/core/HStack";
import { dataVars } from "@astryxdesign/core/theme/dataTokens.stylex";
import { colorVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { memo, useLayoutEffect, useState } from "react";
import type { Call, Gap } from "../../src/api.ts";
import { waited } from "../../src/measure.ts";
import { percent, place, type Axis, type Tick } from "./axis.ts";
import { count, mark, span } from "./format.ts";

const INDIGO = dataVars["--color-data-categorical-indigo"], TEAL = dataVars["--color-data-categorical-teal"], RED = dataVars["--color-data-categorical-red"], GRAY = dataVars["--color-data-neutral"];
export const ROW = 36, BAR = 14; // 한 줄과 막대의 높이

const styles = stylex.create({
  block: { display: "block", overflow: "visible" },
  fixed: { flexShrink: 0 },
  plot: { flexGrow: 1, minWidth: 0, touchAction: "pan-y" },
  hidden: { position: "absolute", width: 0, height: 0 },
  model: { fill: INDIGO, stroke: INDIGO },
  success: { fill: TEAL, stroke: TEAL },
  error: { stroke: RED },
  neutral: { fill: GRAY, stroke: GRAY },
  hollow: { fill: colorVars["--color-background-surface"], stroke: GRAY },
  red: { fill: RED },
  stripe: { fill: colorVars["--color-background-surface"], fillOpacity: 0.42 },
  open: { fillOpacity: 0.28 },
  grid: { stroke: colorVars["--color-border"] },
  wait: { stroke: GRAY, strokeWidth: 2 },
  gap: { fill: colorVars["--color-neutral"] },
  end: { stroke: colorVars["--color-text-secondary"] },
  label: { fill: colorVars["--color-text-secondary"], fontSize: "var(--font-size-xs)", fontWeight: "var(--font-weight-normal)", fontVariantNumeric: "tabular-nums" },
  bone: { stroke: colorVars["--color-border-emphasized"] },
  view: { fill: colorVars["--color-accent-muted"], stroke: colorVars["--color-accent"] },
});

export type Tone = "model" | "success" | "error" | "neutral" | "hollow";
export const toneOf = (c: Pick<Call, "type" | "outcome">): Tone =>
  c.outcome === "error" ? "error" : c.outcome === "denied" || c.outcome === "not_run" ? "hollow" : c.outcome === "success" || c.outcome === "running" ? (c.type === "model" ? "model" : "success") : "neutral";
const fill = (tone: Tone, open: boolean) => tone === "error" && !open ? { fill: "url(#loopscope-hatch)" } : {}; // 실패는 색만으로 나타내지 않는다

// 빗금 무늬는 문서에 한 번만 둔다.
export const Hatch = () => (
  <svg {...stylex.props(styles.hidden)} aria-hidden="true"><defs>
    <pattern id="loopscope-hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="7" height="7" {...stylex.props(styles.red)} /><rect width="2.5" height="7" {...stylex.props(styles.stripe)} /></pattern>
  </defs></svg>
);
export const Logo = () => (
  <svg width="26" height="26" viewBox="0 0 32 32" fill="none" aria-hidden="true" {...stylex.props(styles.block)}>
    <path d="M15 5H8a5 5 0 0 0 0 10h16a5 5 0 0 1 0 10h-6" stroke="var(--color-accent)" strokeWidth="4" strokeLinecap="round" /><circle cx="23" cy="5" r="3.3" {...stylex.props(styles.success)} strokeWidth="0" /><circle cx="9" cy="25" r="3.3" {...stylex.props(styles.model)} strokeWidth="0" />
  </svg>
);

const x = (p: number) => `${p}%`;
// 호출 하나의 막대. now는 실행 중인 호출에만 넘겨서, 멈춘 줄은 다시 그리지 않는다.
export const Bar = memo(function Bar({ call, axis, lines, gaps, origin, end, now }: { call: Call; axis: Axis; lines: readonly Tick[]; gaps: readonly Gap[]; origin: number; end: number | null; now: number }) {
  const m = place(call, axis, now), tone = toneOf(call), wait = waited(call), y = ROW / 2, top = y - BAR / 2;
  return (
    <svg width="100%" height={ROW} role="img" aria-label={describe(call, origin, now)} data-middle={m === null ? 50 : m.kind === "dot" ? m.at : (m.from + m.to) / 2} {...stylex.props(styles.block)}>
      {lines.map((t) => <line key={t.at} x1={x(percent(t.at, axis))} x2={x(percent(t.at, axis))} y1="0" y2={ROW} {...stylex.props(styles.grid)} />)}
      <Gaps gaps={gaps} axis={axis} />
      {end !== null && <line x1={x(percent(end, axis))} x2={x(percent(end, axis))} y1="0" y2={ROW} {...stylex.props(styles.end)} />}
      {wait && <line x1={x(Math.max(0, percent(wait[0], axis)))} x2={x(Math.max(0, percent(wait[1], axis)))} y1={y} y2={y} strokeDasharray="2 3" {...stylex.props(styles.wait)} />}
      {m?.kind === "bar" && <rect x={x(m.from)} width={x(m.to - m.from)} y={top} height={BAR} rx="3" strokeWidth="1.5" strokeLinejoin="round" {...stylex.props(styles[tone], m.open && tone !== "error" && styles.open, m.open && tone === "error" && styles.red, m.open && styles.open)} {...fill(tone, m.open)} />}
      {m?.kind === "dot" && <svg x={x(m.at)} y={y} {...stylex.props(styles.block)}><path d="M0-6 6 0 0 6-6 0Z" {...stylex.props(styles[tone], tone === "error" && styles.red)} /></svg>}
    </svg>
  );
});
export const Gaps = ({ gaps, axis }: { gaps: readonly Gap[]; axis: Axis }) => gaps.map((g) => {
  const a = Math.min(100, Math.max(0, percent(g.started_at, axis))), b = Math.min(100, Math.max(0, percent(g.ended_at, axis)));
  return b > a && <rect key={g.started_at} x={x(a)} width={x(b - a)} y="0" height="100%" {...stylex.props(styles.gap)} />;
});
export function describe(c: Call, origin: number, now: number): string {
  const at = (v: number) => mark(v - origin), from = c.started_at, to = c.ended_at, wait = waited(c), running = c.outcome === "running";
  const when = from === null ? (to === null ? "시작과 끝을 모름" : `${at(to)}에 끝남. 시작을 모름`) : to !== null ? `${at(from)}에 시작해 ${at(to)}에 끝남` : running ? `${at(from)}에 시작해 ${span(now - from)}째 실행 중` : `${at(from)}에 시작함. 끝을 모름`;
  return wait ? `${when}. 그 전에 승인을 ${span(wait[1] - wait[0])} 기다림` : when;
}

// 표 머리에 놓는 눈금
export function Scale({ axis, lines, end, measure }: { axis: Axis; lines: readonly Tick[]; end: number | null; measure: (node: Element | null) => void }) {
  const at = end === null ? null : percent(end, axis);
  return (
    <svg ref={measure} width="100%" height={ROW} aria-hidden="true" {...stylex.props(styles.block)}>
      {lines.map((t) => { const p = percent(t.at, axis); return at !== null && Math.abs(p - at) < 8 ? null : <text key={t.at} x={x(p)} y={ROW / 2} dominantBaseline="central" textAnchor={p < 4 ? "start" : p > 96 ? "end" : "middle"} {...stylex.props(styles.label)}>{t.label}</text>; })}
      {at !== null && <text x={x(at)} y={ROW / 2} dominantBaseline="central" textAnchor={at < 8 ? "start" : at > 92 ? "end" : "middle"} {...stylex.props(styles.label)}>턴 끝</text>}
    </svg>
  );
}
// 긴 턴에서 지금 보는 부분이 전체의 어디인지, 실패가 어디에 몰려 있는지 보여 준다.
export const Strip = ({ range, view, failures }: { range: Axis; view: Axis; failures: readonly { id: string; at: number }[] }) => (
  <svg width="100%" height="20" role="img" aria-label={`턴 전체에서 지금 보는 부분과 실패 ${failures.length}건의 위치`} {...stylex.props(styles.block)}>
    <rect x={x(percent(view.from, range))} width={x(percent(view.to, range) - percent(view.from, range))} y="1" height="18" rx="4" {...stylex.props(styles.view)} />
    <line x1="0" x2="100%" y1="10" y2="10" {...stylex.props(styles.bone)} />
    {failures.map((f) => <line key={f.id} x1={x(percent(f.at, range))} x2={x(percent(f.at, range))} y1="4" y2="16" strokeWidth="2" {...stylex.props(styles.error)} />)}
  </svg>
);
export const Swatch = ({ tone, open = false }: { tone: Tone | "wait" | "gap" | "dot"; open?: boolean }) => (
  <svg width="18" height="10" aria-hidden="true" {...stylex.props(styles.block)}>
    {tone === "wait" ? <line x1="0" x2="18" y1="5" y2="5" strokeDasharray="2 3" {...stylex.props(styles.wait)} /> : tone === "gap" ? <rect width="18" height="10" {...stylex.props(styles.gap)} /> : tone === "dot" ? <path d="M9 0 14 5 9 10 4 5Z" {...stylex.props(styles.neutral)} />
      : <rect x="1" y="1" width="16" height="8" rx="2.5" {...stylex.props(styles[tone], open && styles.open)} {...fill(tone, open)} />}
  </svg>
);

// 요소의 폭. 눈금을 몇 개 그릴지 정할 때 쓴다.
export function useWidth(): [(node: Element | null) => void, number] {
  const [node, setNode] = useState<Element | null>(null), [width, setWidth] = useState(0);
  useLayoutEffect(() => { if (!node) return; setWidth(node.getBoundingClientRect().width); const o = new ResizeObserver(([e]) => setWidth(e!.contentRect.width)); o.observe(node); return () => o.disconnect(); }, [node]);
  return [setNode, width];
}

// 날짜별(하루를 볼 때는 시간별) 양. 실패가 있으면 바닥에 두어 날마다 견줄 수 있게 한다.
const PLOT = 120, BAND = 24, HEAD = 10; // 막대가 들어가는 높이, 날짜를 적는 높이, 위쪽 여유
const round = (max: number) => { const p = 10 ** Math.floor(Math.log10(Math.max(1, max))); return ([1, 2, 4, 5, 10].find((k) => k * p >= max && (k * p) % 2 === 0) ?? 10) * p; }; // 가운데 눈금도 정수가 되는 수
const topped = (x0: number, y0: number, w: number, h: number) => { const r = Math.min(4, w / 2, h); return `M${x0} ${y0 + h}V${y0 + r}q0-${r} ${r}-${r}h${w - 2 * r}q${r} 0 ${r} ${r}V${y0 + h}Z`; };
export function Columns({ buckets, days, at, onAt, label, tone = "success", write = count }: { buckets: readonly { from: number; value: number; failed?: number }[]; days: number; at: number | null; onAt: (i: number | null) => void; label: string; tone?: "model" | "success"; write?: (n: number) => string }) {
  const [measure, width] = useWidth(), n = buckets.length, slot = width / n, w = Math.max(2, Math.min(24, slot * 0.7)), max = round(Math.max(...buckets.map((b) => b.value))), y = (v: number) => HEAD + PLOT * (1 - v / max);
  const every = Math.max(1, Math.ceil(56 / Math.max(1, slot))), step = days === 1 ? [1, 2, 3, 4, 6, 12].find((k) => k >= every) ?? 12 : every, name = (ms: number) => { const d = new Date(ms); return days === 1 ? `${d.getHours()}시` : `${d.getMonth() + 1}.${d.getDate()}`; };
  const move = (i: number) => onAt(Math.min(n - 1, Math.max(0, i)));
  const onKeyDown = (e: React.KeyboardEvent) => {
    const to = { ArrowLeft: (at ?? n) - 1, ArrowRight: (at ?? -1) + 1, Home: 0, End: n - 1 }[e.key];
    if (to !== undefined) { e.preventDefault(); move(to); } else if (e.key === "Escape" && at !== null) { e.preventDefault(); onAt(null); }
  };
  return (
    <HStack gap={2}>
      <svg width="40" height={HEAD + PLOT + BAND} aria-hidden="true" {...stylex.props(styles.block, styles.fixed)}>{[0, max / 2, max].map((v) => <text key={v} x="40" y={y(v)} dominantBaseline="central" textAnchor="end" {...stylex.props(styles.label)}>{write(v)}</text>)}</svg>
      <svg ref={measure} width="100%" height={HEAD + PLOT + BAND} role="img" tabIndex={0} aria-label={`${label}. 화살표 키로 하나씩 볼 수 있습니다.`} onKeyDown={onKeyDown} onBlur={() => onAt(null)} onPointerLeave={() => onAt(null)}
        onPointerMove={(e) => move(Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left) / slot))} {...stylex.props(styles.block, styles.plot)}>
        {at !== null && <rect x={at * slot} width={slot} y="0" height={HEAD + PLOT} {...stylex.props(styles.gap)} />}
        {[0, max / 2, max].map((v) => <line key={v} x1="0" x2="100%" y1={y(v)} y2={y(v)} {...stylex.props(styles.grid)} />)}
        {width > 0 && buckets.map((b, i) => {
          const left = i * slot + (slot - w) / 2, failed = b.failed ?? 0, low = failed && Math.max(2, (PLOT * failed) / max), rest = b.value - failed, gap = failed && rest ? 2 : 0, high = rest && Math.max(2, (PLOT * rest) / max - gap), base = HEAD + PLOT;
          return <g key={b.from}>
            {low > 0 && (rest ? <rect x={left} y={base - low} width={w} height={low} fill="url(#loopscope-hatch)" /> : <path d={topped(left, base - low, w, low)} fill="url(#loopscope-hatch)" />)}
            {high > 0 && <path d={topped(left, base - low - gap - high, w, high)} {...stylex.props(styles[tone])} strokeWidth="0" />}
            {(days === 1 ? new Date(b.from).getHours() % step === 0 : (n - 1 - i) % step === 0) && <text x={i * slot + slot / 2} y={base + BAND / 2 + 2} dominantBaseline="central" textAnchor={n > 1 && i === n - 1 && slot < 40 ? "end" : "middle"} {...stylex.props(styles.label)}>{name(b.from)}</text>}
          </g>;
        })}
      </svg>
    </HStack>
  );
}
