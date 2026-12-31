// 훅·OTel·MCP 서버·API 기록이 같은 식별자로 이어지는지 대조한다.
import { join } from "node:path";
import { RAW, readHooks, readJsonl, readOtlp } from "./lib/common.mjs";
const dir = join(RAW, "runs", process.argv[2]);
const hooks = readHooks(dir).map((h) => h.payload), o = readOtlp(dir), mcp = readJsonl(join(dir, "mcp.jsonl")).filter((r) => r.kind === "call");
const set = (xs) => new Set(xs.filter(Boolean));
const cmp = (label, a, b) => console.log(`${label}: ${[...a].filter((x) => b.has(x)).length}/${new Set([...a, ...b]).size} 일치 (왼쪽 ${a.size}, 오른쪽 ${b.size})`);
const ids = (e) => set(hooks.filter((p) => e.includes(p.hook_event_name)).map((p) => p.tool_use_id));
const la = (n, k) => set(o.logs.filter((l) => l.name === n).map((l) => l.attrs[k]));
cmp("세션   훅.session_id ↔ OTel session.id/conversation.id", set(hooks.map((p) => p.session_id)), set(o.logs.map((l) => l.attrs["session.id"] ?? l.attrs["conversation.id"])));
cmp("턴     훅.prompt_id|turn_id ↔ OTel prompt.id|turn_id", set(hooks.filter((p) => p.hook_event_name !== "MessageDisplay").map((p) => p.prompt_id ?? p.turn_id)), set(o.logs.map((l) => l.attrs["prompt.id"] ?? l.attrs["turn_id"] ?? l.attrs["turn.id"])));
cmp("도구   PreToolUse ↔ Post/PostFailure", ids(["PreToolUse"]), ids(["PostToolUse", "PostToolUseFailure"]));
cmp("도구   훅.tool_use_id ↔ OTel tool_result", ids(["PostToolUse", "PostToolUseFailure"]), set([...la("tool_result", "tool_use_id"), ...la("codex.tool_result", "call_id"), ...la("codex.tool_result", "tool_use_id")]));
const mcpIds = set(hooks.filter((p) => p.hook_event_name === "PreToolUse" && p.tool_name?.startsWith("mcp__")).map((p) => p.tool_use_id));
const metaIds = set(mcp.map((r) => r.meta?.["claudecode/toolUseId"] ?? Object.entries(r.meta ?? {}).find(([k]) => /tool.?(use|call).?id|call_?id/i.test(k))?.[1]));
cmp("MCP    훅.tool_use_id ↔ 서버가 받은 _meta 호출 ID", mcpIds, metaIds);
console.log("MCP    서버가 받은 _meta 키:", [...new Set(mcp.flatMap((r) => Object.keys(r.meta ?? {})))].join(", ") || "(없음)", "| JSON-RPC id 예:", mcp.slice(0, 3).map((r) => r.rpcId).join(","));
const post = new Map(hooks.filter((p) => /^PostToolUse/.test(p.hook_event_name) && p.tool_use_id).map((p) => [p.tool_use_id, p]));
for (const r of mcp) { const p = post.get(r.meta?.["claudecode/toolUseId"]); if (p) console.log(`       ${r.transport} ${r.tool}: 훅 duration_ms=${p.duration_ms} / 서버 내부 ${r.endedAt - r.startedAt}ms`); }
const hookMs = o.logs.filter((l) => l.name === "hook_execution_complete").map((l) => Number(l.attrs.total_duration_ms)).sort((a, b) => a - b);
if (hookMs.length) console.log(`훅     클라이언트가 잰 실행 시간 n=${hookMs.length} p50=${hookMs[Math.floor(hookMs.length / 2)]}ms p95=${hookMs[Math.floor(hookMs.length * 0.95)]}ms max=${hookMs.at(-1)}ms`);
if (process.argv.includes("-v")) for (const l of o.logs.filter((l) => /tool_result|tool_decision|api_request|api_error/.test(l.name)))
  console.log(l.name, JSON.stringify(Object.fromEntries(Object.entries(l.attrs).filter(([k]) => !/^(user|session|anthropic|terminal|event|organization)\.|^prompt\.id/.test(k)))));
