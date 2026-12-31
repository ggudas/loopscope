import { expect, test } from "vitest";
import type { AlertPage, SessionDetail, SessionPage, ToolStats, UsageStats, UsageSum } from "../src/api.ts";
import { clock } from "../src/mcp.ts";
import { CLIENTS, ask, cost, flag, some, strip, sumOf, twin, type Any } from "./twin.ts";

const { now, get, ids, queries } = await twin();

test("도구 통계: 기간과 제품, 정렬을 바꾸어도 같고, 보존 기간이 지난 날도 같다", async () => {
  for (const [i, id] of ids.entries()) for (const days of [1, 2, 7, 14, 30, 90]) for (const client of CLIENTS) for (const sort_by of [undefined, "errors", "p95_ms", "longest_ms"]) {
    const web = await get<ToolStats>(`tools?project=${id}&days=${days}${client ? `&client=${client}` : ""}`), mine = await ask(queries[i]!, "get_tool_stats", { days, client, sort_by }), names = new Map((await get<SessionPage>(`sessions?project=${id}&limit=200`)).items.map((s) => [s.id, s.number]));
    const total = { calls: web.rows.reduce((a, r) => a + r.calls, 0), errors: web.rows.reduce((a, r) => a + r.error, 0) }; expect(mine).toMatchObject({ days, from: clock(web.from), total });
    const rows = await Promise.all(web.rows.map(async (r) => { const ran = r.calls - r.denied - r.interrupted - r.unfinished - r.unknown, t = r.longest && (await get<SessionDetail>(`sessions/${r.longest.session}`)).turns.find((x) => x.id === r.longest!.turn); return strip({
      tool: r.name ?? "(unknown)", client: client ? null : r.client, calls: r.calls, errors: r.error, failure_rate: ran > 0 ? Number((r.error / ran).toFixed(4)) : null, denied: some(r.denied), interrupted: some(r.interrupted), unfinished: some(r.unfinished), unknown: some(r.unknown), counts_only: some(r.folded), median_ms: r.median_ms, p95_ms: r.p95_ms, total_ms: r.total_ms,
      longest: r.longest && { ms: r.longest.ms, session: `S-${names.get(r.longest.session)}`, ...(t && { [t.agent === null ? "turn" : "subagent_turn"]: t.number }) } }); }));
    const by = (r: Any) => sort_by === "errors" ? r.errors : sort_by === "longest_ms" ? r.longest?.ms ?? -1 : sort_by === "p95_ms" ? r.p95_ms ?? -1 : r.calls; const listed = new Set(rows.map((r) => JSON.stringify(r))), n = mine.tools.length, rest = mine.other_tools ?? { tools: 0, calls: 0, errors: 0 }; expect(mine.tools.filter((r: Any) => !listed.has(JSON.stringify(r)))).toEqual([]); expect(mine.tools.map(by)).toEqual(rows.map(by).sort((a, b) => b - a).slice(0, n));
    expect({ tools: rest.tools + n, calls: rest.calls + mine.tools.reduce((a: number, r: Any) => a + r.calls, 0), errors: rest.errors + mine.tools.reduce((a: number, r: Any) => a + r.errors, 0) }).toEqual({ tools: rows.length, ...total }); if (rows.length < 15) expect(n).toBe(rows.length);
    expect(mine.per_day ?? []).toEqual(days > 1 && days <= 31 ? web.buckets.filter((b) => b.calls).map((b) => ({ date: clock(b.from).slice(0, 10), calls: b.calls, errors: b.errors })) : []);
    const servers = Map.groupBy(web.rows.filter((r) => r.name?.startsWith("mcp__")), (r) => r.name!.split("__")[1]); expect((mine.mcp_servers ?? []).length + (mine.more_servers ?? 0)).toBe(servers.size); for (const x of mine.mcp_servers ?? []) expect(servers.get(x.server)!.reduce((a, r) => a + r.calls, 0)).toBe(x.calls);
    if (mine.by_client) expect(mine.by_client.reduce((a: number, x: Any) => a + x.calls, 0)).toBe(total.calls); expect(!!mine.notes?.some((x: string) => x.includes("보존 기간"))).toBe(web.rows.some((r) => r.folded > 0));
  }
}, 60_000);

test("토큰 사용량: 전체, 모델별, 날짜별, 앞선 기간과의 비교가 같다", async () => {
  const kinds = new Set<string>();
  for (const [i, id] of ids.entries()) for (const days of [1, 2, 7, 14, 30, 60, 90]) for (const client of CLIENTS) {
    const web = await get<UsageStats>(`usage?project=${id}&days=${days}${client ? `&client=${client}` : ""}`), mine = await ask(queries[i]!, "get_token_usage", { days, client }), miss = (u: UsageSum) => some(u.completed - u.measured), brief = (u: UsageSum) => strip({ tokens: sumOf(u), estimated_cost_usd: cost(u), model_requests: u.requests, without_usage: miss(u) }), item = (u: UsageSum) => strip({ total: sumOf(u), input: u.input_tokens, cache_read: u.cache_read_tokens, cache_write: u.cache_write_tokens, output: u.output_tokens, reasoning: u.reasoning_tokens, estimated_cost_usd: cost(u), model_requests: u.requests, without_usage: miss(u) });
    expect(mine).toMatchObject({ days, from: clock(web.from) }); expect(mine.total).toEqual({ ...item(web.total), user_requests: web.asked }); expect(mine.by_model).toEqual(web.models.map((m) => ({ ...strip({ client: client ? null : m.client, model: m.name }), ...item(m) })));
    const total = web.models.reduce((n, m) => n + (sumOf(m) ?? 0), 0); expect(total).toBe(sumOf(web.total) ?? 0); expect(web.buckets.reduce((n, b) => n + (sumOf(b) ?? 0), 0)).toBe(total); expect(mine.per_day ?? []).toEqual(days > 1 && days <= 31 ? web.buckets.filter((b) => b.requests).map((b) => ({ date: clock(b.from).slice(0, 10), ...brief(b) })) : []);
    if (days > 31) { expect(mine.per_month.reduce((n: number, m: Any) => n + (m.tokens ?? 0), 0)).toBe(total); expect(mine.per_month.reduce((n: number, m: Any) => n + m.days, 0)).toBe(26); } else expect(mine).not.toHaveProperty("per_month"); // 25일 전에 등록했다
    if (web.before) { const a = sumOf(web.before.total), b = sumOf(web.before.now); expect(mine.previous_period).toEqual({ from: clock(web.before.from), to: clock(web.before.to), ...brief(web.before.total), ...(a && b && { tokens_change: Number((b / a - 1).toFixed(4)) }) }); kinds.add("비교"); } else { expect(mine).not.toHaveProperty("previous_period"); expect(mine.notes.join()).toContain("견주지 않았습니다"); kinds.add("비교 없음"); }
    const list = mine.heaviest_turns ?? []; expect(list).toEqual(web.heaviest.slice(0, list.length).map((t) => ({ ...strip({ session: `S-${t.number}`, [t.agent === null ? "turn" : "subagent_turn"]: t.turn_number, client: client ? null : t.client, started_at: clock(t.started_at) }), ...brief(t) }))); if (days <= 14) expect(list).toHaveLength(web.heaviest.length); if (list[0]?.turn) expect((await ask(queries[i]!, "get_turn", { session: list[0].session, turn: list[0].turn, show: "none" })).tokens.total).toBe(list[0].tokens);
    if (web.total.measured < web.total.completed) { expect(mine.notes.join()).toContain("일부만 더한"); kinds.add("일부만"); } if (web.models.some((m) => m.client === "codex") && cost(web.total)) { expect(mine.notes.join()).toContain("Codex는 비용을"); kinds.add("비용"); }
  }
  expect([...kinds].sort()).toEqual(["비교", "비교 없음", "비용", "일부만"]);
}, 60_000);

test("이상 징후: 목록과 규칙별 수가 같고, 가리키는 턴에서 같은 것이 보인다", async () => {
  const rules = new Set<string>();
  for (const [i, id] of ids.entries()) for (const days of [1, 7, 30]) for (const client of CLIENTS) {
    const web = await get<AlertPage>(`alerts?project=${id}&days=${days}&limit=500${client ? `&client=${client}` : ""}`), mine = await ask(queries[i]!, "detect_anomalies", { days, client }), listed = mine.flagged ?? [];
    expect(mine.found).toBe(web.items.length); expect(mine.by_rule ?? {}).toEqual(web.counts); expect(listed).toEqual(web.items.slice(0, listed.length).map((a) => strip({ ...flag(a, now), client: client ? null : a.client, session: `S-${a.number}`, [a.agent === null ? "turn" : "subagent_turn"]: a.turn_number, started_at: clock(a.started_at) }))); expect(listed.length + (mine.not_listed ?? 0)).toBe(web.items.length);
    for (const a of listed) { rules.add(a.rule); if (a.turn) expect((await ask(queries[i]!, "get_turn", { session: a.session, turn: a.turn, show: "none" })).flagged).toSatisfy((list: Any[]) => list.length === 8 || list.some((x) => x.rule === a.rule && x.duration_ms === a.duration_ms)); } expect(mine.notes.join()).toContain(listed.length ? "문제였는지" : "걸린 것이 없습니다");
  }
  expect([...rules]).toEqual(expect.arrayContaining(["failing", "repeating", "waiting", "turn_failed"]));
}, 60_000);

test("직접 만든 서버의 단계: 도구 통계에서 도구마다 묶고, 어느 호출인지 모르는 것은 따로 알린다", async () => {
  const web = await get<ToolStats>(`tools?project=${ids[1]}&days=1`), mine = await ask(queries[1]!, "get_tool_stats", { days: 1 }), numbers = new Map((await get<SessionPage>(`sessions?project=${ids[1]}&limit=200`)).items.map((s) => [s.id, s.number]));
  expect(web.steps.length).toBeGreaterThan(4); expect(mine.server_steps.map(({ longest, ...r }: Any) => ({ ...r, longest: longest && [longest.ms, longest.session] }))).toEqual(web.steps.map((r) => ({ ...strip({ tool: r.tool, unlinked: r.tool === null, client: r.client, step: r.name, calls: r.calls, errors: some(r.errors), median_ms: r.median_ms, total_ms: r.total_ms }), longest: r.longest ? [r.longest.ms, `S-${numbers.get(r.longest.session)}`] : undefined })));
  expect(mine.server_steps.filter((r: Any) => r.unlinked)).toMatchObject([{ step: "cache.warm" }]); expect(mine.notes.join()).toContain("내부 단계 1건"); expect(await ask(queries[0]!, "get_tool_stats", { days: 1 })).not.toHaveProperty("server_steps");
});
