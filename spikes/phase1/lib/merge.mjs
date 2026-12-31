// 필터를 거친 공통 이벤트를 호출·턴·모델 요청 단위로 합친다. 2단계 수집기의 집계 규칙 시제품.
// 같은 이벤트가 여러 번, 어떤 순서로 와도 결과가 같아야 한다(호출 ID 기준 병합).
const RANK = { "otel.tool_result": 2, PostToolUseFailure: 3, PostToolUse: 1 }; // 결과 근거의 우선순위

export function merge(events) {
  const calls = new Map(), turns = new Map(), models = new Map(), attempts = new Set();
  const get = (map, key, init) => { if (!map.has(key)) map.set(key, init()); return map.get(key); };
  const min = (a, b) => a && a < b ? a : b, max = (a, b) => a && a > b ? a : b;
  for (const e of events) {
    if (e.turn && e.kind !== "tool.decision") get(turns, e.turn, () => ({ client: e.client, session: e.session }));
    if (e.call) {
      const c = get(calls, e.call, () => ({ client: e.client, sources: new Set() })); c.sources.add(e.source);
      if (e.turn) c.turn = e.turn; if (e.agent) c.agent = e.agent;
      if (e.tool && (e.source === "hook" || !c.tool)) c.tool = e.tool; // 이름은 훅이 우선(Claude OTel은 MCP 이름을 가린다)
      if (e.kind === "tool.started") c.started = min(c.started, e.at);
      if (e.kind === "tool.decision") c.decision = e.decision;
      if (e.kind === "tool.background_ended") Object.assign(c, { rank: 9, background_ended: Date.parse(e.at), outcome: e.outcome, evidence: "task-notification", error_type: e.error_type ?? null, background: true, ...(e.exit_code !== undefined && { exit_code: e.exit_code }) });
      if (e.kind === "tool.finished") {
        if (e.outcome === "background") c.background = true;
        if (e.source === "hook") c.finished = min(c.finished, e.at);
        if (e.source === "otel" && e.duration_ms !== null) c.span = [Date.parse(e.at) - e.duration_ms, Date.parse(e.at)];
        const rank = e.outcome === "unknown" ? 0 : e.outcome === "background" ? 8 : RANK[e.evidence] ?? 1; // 띄우기 성공(OTel success)이 최종 결과를 덮지 않게 한다
        if (c.rank === undefined || rank > c.rank) Object.assign(c, { rank, outcome: e.outcome, evidence: e.evidence, error_type: e.error_type ?? null });
        if (e.exit_code !== undefined) c.exit_code = e.exit_code; if (e.error_type === "timeout") c.timed_out = true; // Claude는 훅에서만, Codex는 OTel에서만 구분된다
        if (e.duration_ms !== null && (e.source === "hook" || c.duration_ms === undefined)) c.duration_ms = e.duration_ms;
      }
    }
    if (e.kind === "tool.batch_closed") for (const id of e.calls) { const c = get(calls, id, () => ({ client: e.client, sources: new Set() })); c.closed = true; c.turn ??= e.turn; }
    if (e.kind === "agent.started" && e.client === "codex" && e.turn) turns.get(e.turn).agent = e.agent;
    if (e.kind === "turn.started") Object.assign(turns.get(e.turn), { started: min(turns.get(e.turn).started, e.at), trigger: e.trigger });
    if (e.kind === "tool.background_ended" && e.turn) turns.get(e.turn).trigger = "background"; // 결과를 받고 이어진 작업. 사용자 턴으로 세지 않는다
    if (e.kind === "turn.ended") Object.assign(turns.get(e.turn), { ended: max(turns.get(e.turn).ended, e.at), outcome: e.outcome });
    if (e.kind === "model.finished") { const m = get(models, `${e.request}|${e.attempt ?? ""}`, () => ({})); for (const [k, v] of Object.entries(e)) if (v !== null && k !== "at") m[k] = v; m.at = max(m.at, e.at); }
    if (e.kind === "model.attempt") attempts.add(`${e.session}|${e.at}|${e.attempt}|${e.status_code}`);
  }
  // 시간축 구간: OTel은 끝난 시각과 실행 시간을 함께 주어 서버 기록과 수십 ms 안에서 맞는다. 훅 시각은 훅 자체의 지연이 섞이므로 OTel이 없을 때만 쓴다.
  for (const c of calls.values()) { c.started_at = c.span?.[0] ?? (c.started ? Date.parse(c.started) : null); c.ended_at = c.background_ended ?? (c.background ? null : c.span?.[1]) ?? (c.finished && !c.background ? Date.parse(c.finished) : null); }
  for (const c of calls.values()) c.agent ??= turns.get(c.turn)?.agent; // Codex mcp_tool 훅에는 agent_id를 실을 수 없어 턴으로 잇는다
  // 끝나지 않은 호출은 추측하지 않고 근거가 있는 경우에만 닫는다
  for (const c of calls.values()) if (!c.outcome || (c.outcome === "unknown" && c.decision === "reject")) {
    const t = turns.get(c.turn)?.outcome;
    c.outcome = c.decision === "reject" ? "denied" : t === "interrupted" ? "interrupted" : c.closed || (c.client === "claude" && t === "completed") ? "not_run" : "unclosed"; // Claude는 실패에도 훅이 오므로, 턴이 정상 종료됐는데 열려 있으면 실행되지 않은 것이다
  }
  for (const [id, t] of turns) if (!t.outcome && !t.agent) { // Codex는 API 오류로 끝난 턴에 종료 훅이 없다
    const last = [...models.values()].filter((m) => m.turn === id).sort((a, b) => a.at < b.at ? 1 : -1)[0];
    if (last?.outcome === "failed") Object.assign(t, { outcome: "error", inferred: true, ended: last.at });
  }
  return { calls, turns, models, attempts };
}

export const plain = (m) => JSON.stringify([m.calls, m.turns, m.models].map((x) => [...x].map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([a, b]) => [a, b instanceof Set ? [...b].sort() : b]).sort())]).sort((a, b) => a[0] < b[0] ? -1 : 1)).concat([[...m.attempts].sort()]));
