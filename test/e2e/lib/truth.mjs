// 정답: 훅·OTel과 무관한 CLI 자체 출력에서 도구 결과, 턴 결과, 사용량을 뽑는다.
export function truth(client, lines) {
  const t = { calls: [], turn: null, input: 0, output: 0 }, by = new Map();
  for (const m of lines) {
    if (client === "claude") {
      if (m.type === "assistant") for (const c of m.message.content) if (c.type === "tool_use") by.set(c.id, { id: c.id, tool: c.name, ok: null });
      if (m.type === "user" && Array.isArray(m.message.content)) for (const c of m.message.content) if (c.type === "tool_result" && by.has(c.tool_use_id)) by.get(c.tool_use_id).ok = c.is_error !== true;
      if (m.type === "result") Object.assign(t, { turn: m.is_error ? "error" : "completed", input: m.usage.input_tokens + m.usage.cache_creation_input_tokens + m.usage.cache_read_input_tokens, output: m.usage.output_tokens });
    } else {
      const i = m.item;
      if (m.type === "item.completed" && i.type === "command_execution") t.calls.push({ tool: "Bash", ok: i.exit_code === 0, exit: i.exit_code });
      if (m.type === "item.completed" && i.type === "mcp_tool_call") t.calls.push({ tool: `mcp__${i.server}__${i.tool}`, ok: i.status === "completed" });
      if (m.type === "turn.completed") Object.assign(t, { turn: "completed", input: m.usage.input_tokens, output: m.usage.output_tokens });
      if (m.type === "turn.failed") t.turn = "error";
    }
  }
  if (client === "claude") t.calls = [...by.values()];
  return t;
}
// 저장된 호출을 정답과 하나씩 짝짓는다. Codex 출력에는 호출 ID가 없어 도구 이름과 결과로 찾는다.
export function match(truth, calls, id) {
  const pool = calls.filter((c) => c.type === "tool"), out = { found: 0, outcome: 0, name: 0, time: 0 }, total = truth.calls.length;
  const okOf = (c) => c.outcome === "success" ? true : ["error", "denied", "not_run", "interrupted"].includes(c.outcome) ? false : null;
  for (const t of truth.calls) {
    const same = (c) => t.id ? c.key === id("c", t.id) : c.name === t.tool || (t.tool === "Bash" && c.name === "exec_command");
    const at = [pool.findIndex((c) => same(c) && okOf(c) === t.ok), pool.findIndex(same)].find((i) => i >= 0);
    if (at === undefined) continue;
    const [c] = pool.splice(at, 1); out.found++; out.outcome += okOf(c) === t.ok; out.name += c.name === t.tool || t.tool === "Bash"; out.time += typeof c.duration_ms === "number";
  }
  return { ...out, total, extra: pool };
}
