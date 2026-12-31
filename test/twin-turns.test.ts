import { join } from "node:path";
import { expect, test } from "vitest";
import type { Call, SessionDetail, SessionPage, StepItem, TurnDetail } from "../src/api.ts";
import { clock } from "../src/mcp.ts";
import { CLIENTS, NAMES, ask, call, flag, some, strip, turnOfWeb, twin, type Any } from "./twin.ts";

const { now, home, get, ids, queries } = await twin();
const all = async (i: number, args: Record<string, unknown>, key: string) => { const out: Any[] = []; for (let cursor: string | undefined; ;) { const page = await ask(queries[i]!, "list_sessions", { ...args, ...(cursor && { cursor }) }); expect(page[key].length).toBeLessThanOrEqual(20); out.push(...page[key]); if (!(cursor = page.next_cursor)) return out; } };

test("세션 목록과 턴 목록: 끝까지 넘겨 보면 빠지거나 겹치는 것이 없다", async () => {
  for (const [i, id] of ids.entries()) for (const client of CLIENTS) {
    const web = (await get<SessionPage>(`sessions?project=${id}&limit=200${client ? `&client=${client}` : ""}`)).items, mine = await all(i, { client }, "sessions");
    expect(mine).toEqual(web.map((s) => strip({ session: `S-${s.number}`, client: s.client, surface: s.surface, started_at: clock(s.started_at), last_active_at: clock(s.last_at), turns: s.turns, tool_calls: s.tool_calls, tool_errors: s.tool_errors, latest_turn: s.latest && turnOfWeb(s.latest, now) })));
    if (!client) for (const s of web) expect(await all(i, { session: `S-${s.number}` }, "turns")).toEqual((await get<SessionDetail>(`sessions/${s.id}`)).turns.map((t) => turnOfWeb(t, now)).reverse());
    const midnight = new Date(now).setHours(0, 0, 0, 0) - 4 * 86_400_000; if (!client) expect((await all(i, { days: 5 }, "sessions")).map((s) => s.session)).toEqual(web.filter((s) => s.last_at >= new Date(midnight).setHours(0, 0, 0, 0)).map((s) => `S-${s.number}`));
  }
}, 30_000);

test("모든 턴의 합계와 호출", async () => {
  let turns = 0, calls = 0; const seen = new Set<string>();
  for (const [i, id] of ids.entries()) for (const s of (await get<SessionPage>(`sessions?project=${id}&limit=200`)).items) for (const t of (await get<SessionDetail>(`sessions/${s.id}`)).turns) {
    const page = (offset: number) => get<TurnDetail>(`sessions/${s.id}/turns/${t.id}?limit=500&offset=${offset}`), web = await page(0); while (web.calls.length < web.total) web.calls.push(...(await page(web.calls.length)).calls);
    const args = { session: `s${s.number}`, turn: t.number, subagent: t.agent !== null }, mine = await ask(queries[i]!, "get_turn", args); turns++;
    const { calls: _c, not_listed: _n, ...brief } = structuredClone(mine); expect(await ask(queries[i]!, "get_turn", { ...args, show: "none" })).toEqual({ ...brief, show: "none" });
    const { turn: w, count: n, time, unknown: u } = web, parts = [w.input_tokens, w.cache_read_tokens, w.cache_write_tokens, w.output_tokens], { tool_calls: _a, tool_errors: _b, ...head } = turnOfWeb(t, now);
    expect(mine).toMatchObject({ project: NAMES[i], session: `S-${s.number}`, client: s.client, turns_in_session: s.turns, ...head });
    const wait = mine.totals.approval_wait_ms; delete mine.totals.approval_wait_ms; expect(mine.totals).toEqual(strip({ tool_calls: n.tools, tool_errors: w.tool_errors, tool_ms: time.tools, tool_error_ms: w.tool_errors ? time.errors : null, model_requests: n.models, model_errors: some(n.errors - w.tool_errors), model_ms: time.models }));
    expect(mine.tokens).toEqual(parts.every((v) => v === null) ? undefined : strip({ total: parts.reduce<number>((a, b) => a + (b ?? 0), 0), input: w.input_tokens, cache_read: w.cache_read_tokens, cache_write: w.cache_write_tokens, output: w.output_tokens, reasoning: w.reasoning_tokens, estimated_cost_usd: w.cost_usd_micros === null ? null : w.cost_usd_micros / 1e6 }));
    expect(mine.flagged ?? []).toEqual(web.alerts.map((a) => strip({ ...flag(a, now), start_ms: a.started_at - w.started_at, n: a.call && web.calls.findIndex((c) => c.id === a.call) + 1 })).slice(0, 8)); expect(mine.more_flagged ?? 0).toBe(Math.max(0, web.alerts.length - 8)); if (web.alerts.length) seen.add("이상 징후");
    expect(mine.unconfirmed ?? {}).toEqual(strip({ results: some(u.results), intervals: some(u.intervals), usage: some(u.usage), hook_timed: some(u.hook_timed) }));
    for (const f of web.failed_tools) expect(mine.tools).toContainEqual(expect.objectContaining(strip({ tool: f.name, command: f.command, calls: f.calls, errors: f.errors, error_ms: f.error_ms, last_outcome: f.last.outcome })));
    // 호출을 처음부터 끝까지 넘겨 보며 하나씩 맞춘다
    const listed: Any[] = []; for (let from = 1; ;) { const part = await ask(queries[i]!, "get_turn", { ...args, from }); listed.push(...part.calls); if (!part.not_listed?.later) break; from = part.calls.at(-1).n + 1; }
    const at = (v: number | null) => v === null ? null : v - w.started_at, usual = (c: Call) => c.decision === "accept" && !c.decided_by?.startsWith("user");
    expect(listed).toEqual(web.calls.map((c, k) => strip({
      n: k + 1, [c.type]: c.name ?? "(unknown)", command: c.command, subagent: t.agent === null && c.agent !== null, start_ms: at(c.started_at), end_ms: c.started_at === null || c.duration_ms === null ? at(c.ended_at) : null, duration_ms: c.duration_ms ?? (c.outcome === "running" && c.started_at !== null ? now - c.started_at : null),
      outcome: c.outcome, error_type: c.error_type, exit_code: c.exit_code, status_code: c.status_code, evidence: c.type === "tool" && c.outcome !== "success" ? c.evidence : null, signals_disagree: c.conflict, background: c.background, same_input: c.repeat !== null && c.repeat > 1 ? c.repeat : null,
      decision: usual(c) ? null : c.decision, decided_by: c.decision === null || usual(c) ? null : c.decided_by, approval_wait_ms: c.approval_at !== null && c.started_at !== null && c.started_at - c.approval_at >= 100 ? c.started_at - c.approval_at : null, time_source: c.type === "tool" && c.time_source === "hook" ? "hook" : null,
      purpose: c.purpose === "sampling" ? null : c.purpose, attempt: c.attempt !== null && c.attempt > 1 ? c.attempt : null, ttft_ms: c.ttft_ms, input: c.input_tokens, cache_read: c.cache_read_tokens, output: c.output_tokens,
      server_steps: c.steps?.map((x) => strip({ step: x.name, inside: c.steps!.find((y: StepItem) => y.id === x.under)?.name, start_ms: at(x.started_at), duration_ms: x.duration_ms, outcome: x.outcome === "success" ? null : x.outcome, error_type: x.error_type })),
    }))); calls += listed.length; if (web.calls.some((c) => c.steps)) seen.add("내부 단계"); if (wait) seen.add("승인 대기"); for (const c of listed) { seen.add(c.outcome); if (c.background) seen.add("백그라운드"); if (c.subagent) seen.add("하위 에이전트"); if (c.end_ms !== undefined) seen.add("시작 미확인"); } if (t.agent) seen.add("하위 에이전트의 턴"); if (mine.outcome === "running") seen.add("진행 중인 턴"); if (mine.trigger === "unseen") seen.add("도중부터 본 턴");
    for (const [show, only] of [["errors", (c: Any) => c.outcome === "error"], ["tools", (c: Any) => c.tool !== undefined]] as const) { const part = await ask(queries[i]!, "get_turn", { ...args, show }), want = listed.filter(only), left = want.length - part.calls.length; expect(part.calls).toEqual(want.slice(left)); expect(part.not_listed?.earlier ?? 0).toBe(left); if (want.length <= 25) expect(left).toBe(0); }
  }
  expect(turns).toBeGreaterThan(100); expect(calls).toBeGreaterThan(3000); expect([...seen].sort()).toEqual(expect.arrayContaining(["success", "error", "denied", "running", "interrupted", "승인 대기", "백그라운드", "하위 에이전트", "하위 에이전트의 턴", "진행 중인 턴", "시작 미확인", "도중부터 본 턴", "이상 징후", "내부 단계"].sort()));
}, 60_000);

test("설계 문서의 예시: 두 번 실패한 docs.search를 두 번의 질문으로 찾는다", async () => {
  const list = await ask(queries[0]!, "list_sessions", { client: "codex" }), s = list.sessions.find((x: Any) => x.latest_turn.duration_ms === 12_400), t = await ask(queries[0]!, "get_turn", { session: s.session, show: "errors" });
  expect(t).toMatchObject({ project: "docs-kit", turn: s.latest_turn.turn, outcome: "completed", duration_ms: 12_400, totals: { tool_calls: 3, tool_errors: 2, tool_error_ms: 8400 }, tools: [{ tool: "mcp__docs__search", calls: 3, errors: 2, error_ms: 8400, last_outcome: "success", same_input_again: 2 }] });
  expect(t.calls.map((c: Any) => [c.start_ms, c.duration_ms, c.error_type, c.evidence])).toEqual([[1000, 4200, "mcp_error", "otel.tool_result"], [5500, 4200, "mcp_error", "otel.tool_result"]]); expect(t.notes).toEqual([expect.stringContaining("오류 원문과 입력 내용은 저장하지 않으므로")]);
});

test("다른 프로젝트의 것을 물으면 없는 것을 물었을 때와 한 글자도 다르지 않다", async () => {
  const q = queries[2]!, [other] = (await get<SessionPage>(`sessions?project=${ids[1]}&limit=1`)).items, own = (await get<SessionPage>(`sessions?project=${ids[2]}&limit=200`)).items, text = async (name: string, args: unknown) => (await call(q, name, args)).text;
  for (const name of ["get_turn", "list_sessions"]) { const none = await text(name, { session: "S-999999" }); expect(none).toContain("없는 세션"); for (const session of [other!.id, `S-${other!.number}`, "s_0000000000000000", "shop-api", "../x", "S-0", "%"]) expect(await text(name, { session }), session).toBe(none); } expect(own.some((s) => s.number === other!.number)).toBe(false);
  for (const turn of [`${other!.last_at}:${other!.id}`]) expect(await text("list_sessions", { cursor: turn })).toBe(await text("list_sessions", { cursor: `${other!.last_at}:s_ffffffffffffffff` }));
  for (const args of [{ project: "shop-api" }, { project: ids[1] }, { path: join(home, "folders", "shop-api") }]) { const a = await call(q, "list_sessions", args), b = await call(q, "list_sessions", { [Object.keys(args)[0]!]: "없는 것" }); expect(a.isError).toBe(true); expect(a.text).toBe(b.text); }
  const seen = (await Promise.all([text("list_sessions", {}), text("get_tool_stats", { days: 400 }), text("get_token_usage", { days: 400 }), text("detect_anomalies", { days: 400 }), text("get_turn", { session: `S-${own[0]!.number}` })])).join("\n") + JSON.stringify([await q.answer("initialize", {}), await q.answer("tools/list", {})]);
  for (const word of ["docs-kit", "shop-api", "docs__read", "shop_api", ids[0]!, ids[1]!, home]) expect(seen.includes(word), word).toBe(false);
});

test("어떤 답도 10,000바이트를 넘지 않고, 싣지 못한 것은 번호로 이어서 볼 수 있다", async () => {
  const q = queries[1]!, sizes: number[] = [], text = async (name: string, args: unknown) => { const { text } = await call(q, name, args); sizes.push(Buffer.byteLength(text)); return JSON.parse(text) as Any; };
  for (const args of [{}, { days: 90 }, { client: "claude" }]) for (const name of ["list_sessions", "get_tool_stats", "get_token_usage", "detect_anomalies"]) await text(name, args); const big = (await all(1, {}, "sessions")).sort((a, b) => b.tool_errors - a.tool_errors)[0], session = big.session;
  const last = await text("get_turn", { session }), { totals, calls, not_listed } = last, n = totals.tool_calls + totals.model_requests; expect(totals).toMatchObject({ tool_calls: 70, tool_errors: 70 }); expect(last.tools).toHaveLength(24); expect(calls.at(-1).n).toBe(n); expect(not_listed).toEqual({ earlier: n - calls.length }); expect(calls.length).toBeGreaterThan(10);
  const seen: number[] = []; for (let from: number | undefined = 1; from;) { const page = await text("get_turn", { session, from }); expect(page).not.toHaveProperty("tools"); seen.push(...page.calls.map((c: Any) => c.n)); expect(page.not_listed).toEqual(strip({ earlier: some(from - 1), later: some(n - seen.length) })); from = page.not_listed?.later ? seen.at(-1)! + 1 : undefined; }
  expect(seen).toEqual(Array.from({ length: n }, (_, i) => i + 1)); expect((await text("get_turn", { session, from: 9999 })).calls).toEqual([]); expect(Math.max(...sizes)).toBeLessThanOrEqual(9500); expect(Math.max(...sizes)).toBeGreaterThan(9000);
});
