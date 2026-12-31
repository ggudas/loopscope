// 저장한 이벤트로 턴, 도구 호출, 모델 요청을 계산한다. DB를 모르는 순수 함수이고 결과는 이벤트의 집합에만 달려 있다.
// 같은 이벤트가 어떤 순서로 도착해도 결과가 같도록, 먼저 시각과 ID로 줄을 세운 뒤 계산한다.
import type { CleanEvent } from "./events.ts";

export const RULES_VERSION = 4; // 계산 규칙을 바꾸면 올린다. 수집기가 시작할 때 저장된 이벤트로 다시 계산한다.
const LATE_MS = 5_000; // 시작을 알리는 훅이 첫 호출보다 늦게 찍힐 수 있는 시간. 세션의 첫 훅은 수집용 서버가 뜨기를 기다린다
export const OWN_TOOLS = "mcp__loopscope"; // LoopScope 자신의 도구는 세지 않는다

export type Row = { [K in keyof CleanEvent]: CleanEvent[K] | null } & { id: string; kind: CleanEvent["kind"]; client: CleanEvent["client"]; at: number };

export interface Tokens { input_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; output_tokens: number | null; reasoning_tokens: number | null; cost_usd_micros: number | null }
export interface CallRow extends Tokens {
  key: string; type: "tool" | "model"; turn: string | null; agent: string | null; name: string | null;
  command: string | null; repeat: number | null; purpose: string | null; attempt: number | null;
  outcome: string; error_type: string | null; exit_code: number | null; status_code: number | null; evidence: string | null; conflict: number;
  decision: string | null; decided_by: string | null; approval_at: number | null; background: number;
  started_at: number | null; ended_at: number | null; duration_ms: number | null; ttft_ms: number | null; time_source: "otel" | "hook" | null;
}
export interface TurnRow extends Tokens {
  key: string; agent: string | null; trigger: string | null; outcome: string; error_type: string | null; inferred: number; settled: number;
  started_at: number; ended_at: number | null; last_at: number;
  tool_calls: number; tool_errors: number; requests: number; requests_completed: number; requests_with_usage: number;
}
// 턴 바깥에서 알아야 하는 것: 이 턴의 마지막 활동 뒤에 세션이 끝났는지, 다음 턴이 시작됐는지, (Codex) 이 턴의 첫 훅보다 먼저 이 세션을 보고 있었는지
export interface Context { closed: boolean; superseded: boolean; watched: boolean }

const NO_TOKENS: Tokens = { input_tokens: null, cache_read_tokens: null, cache_write_tokens: null, output_tokens: null, reasoning_tokens: null, cost_usd_micros: null };
const order = (a: Row, b: Row) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const last = <T>(list: T[]) => list.at(-1);
// 결과의 근거가 여럿일 때의 우선순위. Claude의 실패 훅이 가장 자세하고, Codex의 성공 훅은 결과를 알려 주지 않는다.
const rank = (e: Row) => e.kind === "tool.background_ended" ? 9 : e.outcome === "background" ? 8 : e.outcome === "unknown" ? 0 : e.evidence === "PostToolUseFailure" ? 3 : e.evidence === "otel.tool_result" ? 2 : 1;

type State = "running" | "completed" | "error" | "interrupted" | "unclosed";

// 도구 호출 하나. 끝났다는 신호가 없으면 결과를 추측하지 않고, 근거가 있을 때만 닫는다.
function toolCall(key: string, turn: string | null, events: Row[], state: State): CallRow {
  const of = (kind: Row["kind"]) => events.filter((e) => e.kind === kind);
  const starts = of("tool.started"), ends = of("tool.finished"), background = last(of("tool.background_ended")), decision = last(of("tool.decision"));
  const hookEnd = ends.find((e) => e.source === "hook"), otelEnd = last(ends.filter((e) => e.source === "otel"));
  const results = [...ends, ...(background ? [background] : [])].sort((a, b) => rank(a) - rank(b)), best = last(results);
  const launched = !!background || ends.some((e) => e.outcome === "background");
  const timedOut = ends.some((e) => e.error_type === "timeout"); // Claude는 훅에서만, Codex는 OTel에서만 구분된다
  const span = otelEnd && otelEnd.duration_ms !== null && otelEnd.duration_ms !== undefined ? { start: otelEnd.at - otelEnd.duration_ms, end: otelEnd.at } : null;

  let outcome: string = best?.outcome ?? "";
  if (!outcome || outcome === "unknown") {
    if (decision?.decision === "reject") outcome = "denied";
    else if (!outcome) {
      if (state === "running") outcome = "running";
      else if (state === "interrupted") outcome = "interrupted";
      // Claude는 실패에도 훅이 오므로, 도구 묶음이나 턴이 정상으로 끝났는데 열려 있으면 실행되지 않은 것이다.
      else outcome = events.some((e) => e.kind === "tool.batch_closed") || (events[0]!.client === "claude" && state === "completed") ? "not_run" : "unclosed";
    }
  }
  const verdict = (e: Row | undefined) => e?.outcome === "success" ? true : e?.outcome === "error" || e?.outcome === "interrupted" ? false : null;
  const byHook = verdict(ends.find((e) => e.source === "hook" && verdict(e) !== null)), byOtel = verdict(otelEnd);
  // 시간축 구간: OTel은 끝난 시각과 실행 시간을 함께 준다. 훅 시각에는 승인 대기와 훅 자체의 지연이 섞이므로 OTel이 없을 때만 쓴다.
  const started_at = span?.start ?? starts[0]?.at ?? null, ended_at = background?.at ?? (launched ? null : span?.end ?? hookEnd?.at ?? null);
  return {
    ...NO_TOKENS, key, type: "tool", turn, agent: events.find((e) => e.agent)?.agent ?? null,
    name: events.find((e) => e.tool && e.source === "hook")?.tool ?? events.find((e) => e.tool)?.tool ?? null, // Claude OTel은 MCP 이름을 가리므로 훅이 우선
    command: starts[0]?.command ?? null, repeat: starts[0]?.repeat ?? null, purpose: null, attempt: null,
    outcome, error_type: timedOut ? "timeout" : best?.error_type ?? null, exit_code: last(results.filter((e) => typeof e.exit_code === "number"))?.exit_code ?? null, status_code: null,
    evidence: best?.evidence ?? null, conflict: !launched && byHook !== null && byOtel !== null && byHook !== byOtel ? 1 : 0,
    decision: decision?.decision ?? null, decided_by: decision?.decided_by ?? null, approval_at: null, background: launched ? 1 : 0,
    started_at, ended_at, ttft_ms: null, time_source: span ? "otel" : started_at !== null || ended_at !== null ? "hook" : null,
    duration_ms: background ? (started_at === null ? null : Math.max(0, background.at - started_at)) : launched ? null : ends.find((e) => e.source === "hook" && typeof e.duration_ms === "number")?.duration_ms ?? otelEnd?.duration_ms ?? null,
  };
}

const sum = (list: (number | null | undefined)[]) => { const n = list.filter((v) => typeof v === "number"); return n.length ? n.reduce((a, b) => a + b, 0) : null; };

function modelRequest(key: string, turn: string | null, events: Row[], state: State): CallRow {
  const start = events.find((e) => e.kind === "model.started"), end = last(events.filter((e) => e.kind === "model.finished")), any = (start ?? end)!;
  const input = end?.input_tokens ?? null, cached = end?.cached_tokens ?? null;
  const outcome = end ? (end.outcome === "completed" ? "success" : end.outcome === "failed" ? "error" : end.outcome === "cancelled" ? "interrupted" : "unknown") : state === "running" ? "running" : state === "interrupted" ? "interrupted" : "unclosed";
  const started_at = start?.at ?? (end && typeof end.duration_ms === "number" ? end.at - end.duration_ms : null);
  return {
    key, type: "model", turn, agent: events.find((e) => e.agent)?.agent ?? null, name: end?.model ?? start?.model ?? null,
    command: null, repeat: null, purpose: end?.purpose ?? null, attempt: any.attempt ?? null,
    outcome, error_type: null, exit_code: null, status_code: end?.status_code ?? null, evidence: end ? `${end.source}.model` : null, conflict: 0,
    decision: null, decided_by: null, approval_at: null, background: 0,
    started_at, ended_at: end?.at ?? null, duration_ms: end?.duration_ms ?? (start && end ? Math.max(0, end.at - start.at) : null), ttft_ms: end?.ttft_ms ?? null, time_source: any.source === "otel" ? "otel" : "hook",
    // Codex는 입력에 캐시를 포함하고 Claude는 빼고 준다. 여기서는 모두 캐시를 뺀 값으로 맞춘다. 추론은 출력에 포함된 값이다.
    input_tokens: input === null ? null : any.client === "codex" ? Math.max(0, input - (cached ?? 0)) : input,
    cache_read_tokens: cached, cache_write_tokens: end?.cache_write_tokens ?? null, output_tokens: end?.output_tokens ?? null, reasoning_tokens: end?.reasoning_tokens ?? null, cost_usd_micros: end?.cost_usd_micros ?? null,
  };
}

const group = (events: Row[], key: (e: Row) => string | null | undefined) => {
  const map = new Map<string, Row[]>();
  for (const e of events) { const k = key(e); if (k) { const list = map.get(k); if (list) list.push(e); else map.set(k, [e]); } }
  return map;
};
export const isToolEvent = (e: Row) => e.kind.startsWith("tool.");
const requestKey = (e: Row) => e.kind === "model.started" || e.kind === "model.finished" ? `${e.request ?? e.id}:${e.attempt ?? ""}` : null;
const own = (c: CallRow) => !!c.name?.startsWith(OWN_TOOLS);

// events: 이 턴의 이벤트와, 이 턴에 속한 호출의 이벤트(OTel은 턴 ID 없이 호출 ID만 있기도 하다)
// hidden: LoopScope 자신의 호출. Claude의 OTel은 MCP 이름을 가려서, 훅이 와야 LoopScope의 것인 줄 알 때가 있다. 그 전에 저장한 줄을 지우는 데 쓴다.
export function deriveTurn(key: string, input: Row[], context: Context): { turn: TurnRow; calls: CallRow[]; hidden: string[] } {
  const events = [...input].sort(order), mine = events.filter((e) => e.turn === key), client = events[0]!.client;
  const of = (kind: Row["kind"]) => mine.filter((e) => e.kind === kind);
  const requests = group(mine, requestKey), agentStart = of("agent.started")[0], agentEnd = last(of("agent.ended"));
  const agent = client === "codex" ? (agentStart ?? agentEnd)?.agent ?? null : null; // Codex의 하위 에이전트는 자기 턴을 따로 가진다

  // 턴의 시작: 사용자 입력과 백그라운드 명령의 완료 알림이 턴을 시작한다. 일하는 도중에 온 것도 같은 턴 ID를 쓰므로, 앞선 호출이 있으면 시작으로 보지 않는다.
  // Codex는 턴을 시작하며 대화부터 압축하기도 하고, 입력 훅은 그 뒤에 온다. 그래서 맨 앞의 압축은 앞선 호출로 치지 않는다.
  const hooks = mine.filter((e) => e.source === "hook"), packed = client === "codex" && hooks[0]?.kind === "context.compacting" ? hooks.find((e) => e.kind === "context.compacted") : undefined, first = packed ? hooks[hooks.indexOf(packed) + 1] : hooks[0];
  const began = mine.reduce((a, e) => ((isToolEvent(e) && e.kind !== "tool.background_ended") || requestKey(e)) && !(packed && order(e, packed) < 0) ? Math.min(a, e.at - (e.kind.endsWith(".finished") ? e.duration_ms ?? 0 : 0)) : a, Infinity);
  // Codex 앱의 예약 작업처럼 제품이 스스로 시작한 턴에는 입력 훅이 없다. 그 전부터 보고 있었는데 입력보다 일이 먼저 왔으면 그런 턴이다.
  const unprompted = context.watched && !agent && !!first && (isToolEvent(first) || first.kind === "model.started") && !hooks.some((e) => e.kind === "turn.started" && e.at <= first.at);
  const started = of("turn.started"), signals = mine.filter((e) => (e.kind === "turn.started" && e.source === "hook") || e.kind === "tool.background_ended"), opens = (e: Row | undefined) => e && !unprompted && e.at <= began + LATE_MS ? e : undefined, opening = opens(signals[0]);

  // 턴의 끝: 종료 훅 → (Codex 하위 에이전트) 에이전트 종료 → 마지막 모델 요청의 실패로 추론 → 세션이 끝났거나 다음 턴이 시작됨
  const compacted = started.some((e) => e.source === "hook") ? undefined : last(of("context.compacted").filter((e) => e.reason === "manual")); // Claude의 /compact는 시작과 종료 훅 없이 턴 ID만 새로 만든다
  const end = last(of("turn.ended")) ?? (agent ? agentEnd : compacted);
  let state: State = "running", ended_at: number | null = null, error_type: string | null = null, inferred = 0;
  if (end) { state = end.kind === "turn.ended" && (end.outcome === "error" || end.outcome === "interrupted") ? end.outcome : "completed"; ended_at = end.at; error_type = end.error_type ?? null; }
  else {
    const latest = client === "codex" && !agent ? last(mine.filter((e) => e.kind !== "tool.decision")) : undefined; // Codex는 API 오류로 끝난 턴에 종료 훅이 없다
    if (latest?.kind === "model.finished" && latest.outcome === "failed") { state = "error"; inferred = 1; ended_at = latest.at; }
    else if (context.closed || (context.superseded && !agent)) state = "unclosed";
  }

  const homes = group(events.filter((e) => isToolEvent(e) && e.call), (e) => e.call);
  const calls: CallRow[] = [];
  for (const [call, list] of homes) {
    const home = list.find((e) => e.turn && e.kind !== "tool.background_ended")?.turn;
    if (home === key) calls.push(toolCall(call, key, list, state)); // 다른 턴에서 띄운 백그라운드 명령은 그 턴에 남긴다
  }
  for (const [request, list] of requests) calls.push(modelRequest(request, key, list, state));
  if (agent) for (const c of calls) c.agent ??= agent;

  // 승인 요청에는 호출 ID가 없다. 그 시각에 열려 있던 같은 이름의 호출이 하나뿐일 때만 잇는다.
  for (const p of of("permission.requested")) {
    const open = calls.filter((c) => {
      if (c.type !== "tool" || c.name !== p.tool) return false;
      const list = homes.get(c.key)!, begin = list.find((e) => e.kind === "tool.started")?.at, finish = list.find((e) => e.kind === "tool.finished")?.at;
      return begin !== undefined && begin <= p.at && (finish === undefined || finish >= p.at);
    });
    if (open.length === 1) open[0]!.approval_at ??= p.at;
  }

  const visible = calls.filter((c) => !own(c)), tools = visible.filter((c) => c.type === "tool"), models = visible.filter((c) => c.type === "model"), done = models.filter((m) => m.outcome === "success");
  const earliest = [...mine.map((e) => e.at), ...calls.map((c) => c.started_at ?? Infinity)].reduce((a, b) => Math.min(a, b), Infinity);
  return {
    calls: visible, hidden: calls.filter(own).map((c) => c.key),
    turn: {
      key, agent, trigger: agent ? "agent" : opening?.kind === "tool.background_ended" ? "background" : compacted ? "compact" : unprompted ? "other" : opening?.trigger ?? null,
      outcome: state, error_type, inferred, settled: end ? 1 : 0,
      started_at: Math.min((opening ?? agentStart ?? opens(started[0]))?.at ?? earliest, packed ? hooks[0]!.at : Infinity), ended_at, last_at: last(events)!.at,
      tool_calls: tools.length, tool_errors: tools.filter((c) => c.outcome === "error").length,
      requests: models.length, requests_completed: done.length, requests_with_usage: done.filter((m) => m.input_tokens !== null).length,
      input_tokens: sum(models.map((m) => m.input_tokens)), cache_read_tokens: sum(models.map((m) => m.cache_read_tokens)), cache_write_tokens: sum(models.map((m) => m.cache_write_tokens)),
      output_tokens: sum(models.map((m) => m.output_tokens)), reasoning_tokens: sum(models.map((m) => m.reasoning_tokens)), cost_usd_micros: sum(models.map((m) => m.cost_usd_micros)),
    },
  };
}

// 훅이 빠져서 어느 턴인지 모르는 호출
export function deriveOrphan(key: string, input: Row[], closed: boolean): CallRow | null {
  const events = [...input].filter((e) => e.kind !== "tool.background_ended").sort(order);
  if (!events.length) return null;
  const call = toolCall(key, null, [...input].sort(order), closed ? "unclosed" : "running");
  return own(call) ? null : call;
}
