// 정답: 훅·OTel과 무관한 CLI 자체 출력(stdout)에서 도구 결과, 턴 결과, 사용량을 뽑는다.
import { readFileSync } from "node:fs";
import { join } from "node:path";
export const lines = (dir) => readFileSync(join(dir, "stdout.jsonl"), "utf8").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));

export function truth(client, dir) {
  const t = { calls: [], turn: null, input: 0, cached: 0, output: 0 }, by = new Map();
  for (const m of lines(dir)) {
    if (client === "claude") {
      if (m.type === "assistant") for (const c of m.message.content) if (c.type === "tool_use") by.set(c.id, { id: c.id, tool: c.name, mcp: c.name.startsWith("mcp__"), ok: null });
      if (m.type === "user" && Array.isArray(m.message.content)) for (const c of m.message.content) if (c.type === "tool_result" && by.has(c.tool_use_id)) by.get(c.tool_use_id).ok = c.is_error !== true;
      if (m.type === "result") Object.assign(t, { turn: m.terminal_reason === "aborted_tools" ? "interrupted" : m.is_error ? "error" : "completed", input: m.usage.input_tokens + m.usage.cache_creation_input_tokens + m.usage.cache_read_input_tokens, output: m.usage.output_tokens, cost: m.total_cost_usd });
    } else {
      const i = m.item;
      if (m.type === "item.completed" && i.type === "command_execution") t.calls.push({ tool: "Bash", mcp: false, ok: i.exit_code === 0, exit: i.exit_code });
      if (m.type === "item.completed" && i.type === "mcp_tool_call") t.calls.push({ tool: `mcp__${i.server}__${i.tool}`, mcp: true, ok: i.status === "completed" });
      if (m.type === "turn.completed") Object.assign(t, { turn: "completed", input: m.usage.input_tokens, output: m.usage.output_tokens });
      if (m.type === "turn.failed") t.turn = "error";
    }
  }
  if (client === "claude") t.calls = [...by.values()];
  return t;
}

// 합친 결과를 정답과 비교해 항목별로 채점한다
export function score(client, T, m, f) {
  const pct = (a, b) => b ? `${a}/${b}` : "-";
  const got = [...m.calls].map(([id, c]) => ({ id, ...c }));
  let found = 0, right = 0, named = 0, timed = 0; const pool = [...got];
  for (const c of T.calls) {
    // Claude는 호출 ID로, Codex CLI 출력에는 호출 ID가 없어 도구 이름과 결과로 짝을 찾는다
    const same = (g) => c.id ? g.id === f.id("c", c.id) : (g.tool === c.tool || (g.tool === "exec_command" && c.tool === "Bash"));
    const okOf = (g) => g.outcome === "success" ? true : ["error", "denied", "not_run", "interrupted"].includes(g.outcome) ? false : null;
    const k = [pool.findIndex((g) => same(g) && okOf(g) === c.ok), pool.findIndex(same)].find((x) => x >= 0);
    if (k === undefined) continue; const g = pool.splice(k, 1)[0]; found++;
    if (okOf(g) === c.ok) right++; if (c.mcp && g.tool === c.tool) named++; if (typeof g.duration_ms === "number") timed++;
  }
  const usage = [...m.models.values()].reduce((a, x) => ({ i: a.i + (x.input_tokens ?? 0) + (client === "claude" ? (x.cached_tokens ?? 0) + (x.cache_write_tokens ?? 0) : 0), o: a.o + (x.output_tokens ?? 0), c: a.c + (x.cost_usd_micros ?? 0) }), { i: 0, o: 0, c: 0 });
  const turnOf = [...m.turns.values()].map((t) => t.outcome ?? "모름").join("+") || "모름";
  return { 호출: pct(found, T.calls.length), 결과: pct(right, T.calls.length), MCP이름: pct(named, T.calls.filter((c) => c.mcp).length), 시간: pct(timed, T.calls.length), 여분: pool.length, 입력토큰: usage.i === 0 && T.input ? "없음" : usage.i === T.input ? "일치" : `${usage.i - T.input > 0 ? "+" : ""}${usage.i - T.input}`, 출력토큰: usage.o === 0 && T.output ? "없음" : usage.o === T.output ? "일치" : `${usage.o - T.output > 0 ? "+" : ""}${usage.o - T.output}`, 턴: `${turnOf}${turnOf === T.turn ? " ✓" : ` (정답 ${T.turn})`}` };
}
