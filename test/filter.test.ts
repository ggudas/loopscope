import { describe, expect, test } from "vitest";
import { parseEvent, HIDDEN, FIELDS } from "../src/events.ts";
import { createFilter, logRecords, surfaceOf } from "../src/filter.ts";
import { PROJECT } from "./helpers.ts";

const f = createFilter({ secret: Buffer.alloc(32, 7) }), at = 1_798_000_000_000;
const store = (list: object[]) => list.map((e) => parseEvent({ ...e, project: PROJECT }));
const claude = { session_id: "3f2c9d10-0000-4000-8000-000000000001", prompt_id: "9a8b7c6d-0000-4000-8000-000000000002", cwd: "D:\\work\\secret-client" };
const call = { ...claude, tool_use_id: "toolu_01AbCdEf", tool_name: "Bash" };
const codex = { session_id: "01a2bef5-93fc-70a0-8248-6bd4a18ad8e4", turn_id: "01a2bef5-9495-7442-bd41-6a3711c9adad", cwd: "D:\\work\\secret-client" };
const one = (client: "claude" | "codex", p: object, repeat: number | null = null) => f.hook(client, at, p as Record<string, unknown>, repeat)[0];

describe("훅 → 이벤트", () => {
  test("시작 훅은 도구 이름, 명령 종류, 반복 횟수만 남긴다", () => {
    const e = one("claude", { ...call, hook_event_name: "PreToolUse", tool_input: { command: "npm test -- secret-client" } }, 2)!;
    expect(e).toMatchObject({ kind: "tool.started", tool: "Bash", command: "test", repeat: 2 });
    expect(JSON.stringify(e)).not.toMatch(/secret|npm|toolu|3f2c9d10|9a8b7c6d/);
  });
  test("Claude의 실패에서 종료 코드와 시간 초과를 구분한다", () => {
    const failed = (tool_name: string, error: string, more = {}) => one("claude", { ...call, hook_event_name: "PostToolUseFailure", tool_name, error, ...more });
    expect(failed("Bash", "Exit code 3\nsecret")).toMatchObject({ outcome: "error", error_type: "exit_code", exit_code: 3 });
    expect(failed("mcp__a__b", 'MCP server "a" tool "b" timed out after 2s')).toMatchObject({ outcome: "error", error_type: "timeout" });
    expect(failed("mcp__a__b", "Exit code: 부분 일치 아님")).toMatchObject({ error_type: "mcp_error" });
    expect(failed("Read", "no file")).toMatchObject({ error_type: "tool_error" });
    expect(failed("Bash", "x", { is_interrupt: "true" })).toMatchObject({ outcome: "interrupted" });
  });
  test("Codex의 성공 훅은 셸 결과를 단정하지 않는다", () => {
    expect(one("codex", { ...codex, hook_event_name: "PostToolUse", tool_use_id: "call_1", tool_name: "Bash" })).toMatchObject({ outcome: "unknown" });
    expect(one("codex", { ...codex, hook_event_name: "PostToolUse", tool_use_id: "call_1", tool_name: "mcp__a__b" })).toMatchObject({ outcome: "success" });
  });
  test("턴의 계기를 구분한다", () => {
    const prompt = (text: string) => one("claude", { ...claude, hook_event_name: "UserPromptSubmit", prompt: text });
    expect(prompt("고쳐 줘")).toMatchObject({ kind: "turn.started", trigger: "user" });
    expect(prompt("<task-notification>\n<summary>Stop hook feedback</summary>\n답장")).toMatchObject({ kind: "turn.started", trigger: "hook" });
    expect(prompt("<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_9</tool-use-id>\n<status>failed</status>\n<summary>Background command \"secret\" failed with exit code 3</summary>")).toMatchObject({ kind: "tool.background_ended", outcome: "error", exit_code: 3, call: f.id("c", "toolu_9") });
    expect(prompt("<task-notification>\n<tool-use-id>toolu_9</tool-use-id>\n<status>completed</status>")).toMatchObject({ kind: "tool.background_ended", outcome: "success" });
  });
  test("도구 묶음은 호출마다 하나씩 나눈다", () => expect(f.hook("claude", at, { ...claude, hook_event_name: "PostToolBatch", tool_calls: [{ tool_use_id: "a" }, { tool_use_id: "b" }, null, {}] })).toHaveLength(2));
  test("모르는 이벤트와 세션 없는 입력은 버린다", () => { expect(f.hook("claude", at, { ...claude, hook_event_name: "SomethingNew" })).toEqual([]); expect(f.hook("claude", at, { hook_event_name: "Stop" })).toEqual([]); });
  test("비밀값처럼 생긴 이름과 이름 모양이 아닌 값은 가린다", () => {
    const tool = (v: unknown) => one("claude", { ...call, hook_event_name: "PreToolUse", tool_name: v })!.tool;
    for (const v of ["ghp_a1B2c3D4e5F6g7H8", "sk-ant-api03-a1B2c3D4e5F6g7", "mcp__x__AKIAABCDEFGHIJKLMNOP", "D:\\a\\b", "a b", "me@example.com", { a: 1 }, "x".repeat(97), "a1".repeat(20)]) expect(tool(v)).toBe(HIDDEN);
    for (const v of ["mcp__npm__search_packages", "mcp__1a59c906-04da-521d-bda7-7f71b9f9e01c__batch", "mcp__sk_tools__run", "TodoWrite", "mcp__plugin_21st_21st-create__artifact_access"]) expect(tool(v)).toBe(v);
  });
  test("설정한 별칭으로 이름을 바꾼다", () => {
    const g = createFilter({ secret: Buffer.alloc(32, 7), names: { acme: "client-a", "gpt-secret": "model-x" } });
    expect(g.hook("claude", at, { ...call, hook_event_name: "PreToolUse", tool_name: "mcp__acme__search" })[0]!.tool).toBe("mcp__client-a__search");
    expect(g.hook("codex", at, { ...codex, hook_event_name: "PreModelRequest", request_id: "r", attempt_number: 1, model: "gpt-secret" })[0]!.model).toBe("model-x");
  });
});

describe("OTel → 이벤트", () => {
  const log = (name: string, attrs: Record<string, unknown>) => ({ resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "x" } }] }, scopeLogs: [{ logRecords: [{ timeUnixNano: "0", observedTimeUnixNano: String(at * 1e6), attributes: Object.entries({ "event.name": name, ...attrs }).map(([key, v]) => ({ key, value: typeof v === "number" ? { intValue: String(v) } : typeof v === "boolean" ? { boolValue: v } : { stringValue: v } })) }] }] }] });
  const codexCall = (attrs: Record<string, unknown>) => { const [r] = [...logRecords(log("codex.tool_result", { "conversation.id": codex.session_id, call_id: "call_1", duration_ms: "120", ...attrs }))]; return f.otel("codex", r!.at, r!.name, r!.attrs)?.event; };
  test("Codex 셸의 종료 코드는 출력 머리글에서만 읽는다", () => {
    expect(codexCall({ tool_name: "exec_command", success: "true", output: "Chunk ID: ab12\nWall time: 0.1 seconds\nProcess exited with code 3\nsecret" })).toMatchObject({ outcome: "error", error_type: "exit_code", exit_code: 3, duration_ms: 120 });
    expect(codexCall({ tool_name: "exec_command", success: "true", output: "secret\nProcess exited with code 3\n" })).toMatchObject({ outcome: "success" });
  });
  test("Codex MCP의 오류와 시간 초과를 구분하고 이름을 합친다", () => {
    expect(codexCall({ tool_name: "search", mcp_server: "docs", success: "false", output: "Mcp error: secret" })).toMatchObject({ tool: "mcp__docs__search", outcome: "error", error_type: "mcp_error" });
    expect(codexCall({ tool_name: "search", mcp_server: "docs", success: "false", output: "Wall time: 2.0 seconds\nOutput:\ntool call error: tool call failed for `docs/search`\n\nCaused by:\n    timed out awaiting tools/call after 2s" })).toMatchObject({ error_type: "timeout" });
  });
  test("Claude 모델 요청은 보낸 까닭과 끝난 모양을 나누고 원래 이름은 남기지 않는다", () => {
    const request = (attrs: Record<string, unknown>) => f.otel("claude", at, "api_request", { "session.id": "s", "prompt.id": "p", request_id: "r", input_tokens: "1", ...attrs })!.event;
    expect(["sdk", "repl_main_thread", "repl_main_thread:outputStyle:MARK", "agent:custom:MARK", "compact", "generate_session_title", "prompt_suggestion", undefined].map((query_source) => request({ query_source }).purpose)).toEqual([...Array(4).fill("sampling"), "foreground_compaction", "auxiliary", "auxiliary", null]);
    expect([undefined, "cancelled", "failed", "MARK"].map((request_status) => request({ request_status }).outcome)).toEqual(["completed", "cancelled", "failed", "other"]);
    expect(JSON.stringify(request({ query_source: "agent:custom:MARK", request_status: "MARK" }))).not.toContain("MARK");
  });
  test("제품은 이벤트 이름으로 구분한다", () => {
    const from = (title: string, attrs: Record<string, unknown> = {}) => [...logRecords({ resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "claude-code-desktop" } }] }, scopeLogs: [{ logRecords: [{ body: { stringValue: title }, attributes: Object.entries(attrs).map(([key, v]) => ({ key, value: { stringValue: v } })) }] }] }] })][0];
    expect(from("claude_code.tool_result", { "event.name": "tool_result" })).toMatchObject({ client: "claude", name: "tool_result" }); expect(from("agent", { "event.name": "codex.tool_result" })).toMatchObject({ client: "codex" }); expect(from("tool_result")).toMatchObject({ client: null });
  });
  test("코드 모드의 바깥 exec 호출은 세지 않는다", () => { expect(codexCall({ tool_name: "exec", success: "true" })).toBeUndefined(); expect(codexCall({ tool_name: "exec", call_id: "exec-1", success: "true" })).toBeDefined(); });
  test("다시 전송된 기록은 같은 ID가 되고, 다른 호출은 다른 ID가 된다", () => {
    const id = (call_id: string) => codexCall({ tool_name: "exec_command", success: "true", call_id, output: "secret" })!.id;
    expect(id("call_1")).toBe(id("call_1")); expect(id("call_1")).not.toBe(id("call_2"));
  });
  test("시각이 없는 기록은 버리지 않고 관측 시각을 쓴다", () => expect(codexCall({ tool_name: "exec_command", success: "true" })!.at).toBe(at));
  test("실행 환경을 분류한다", () => { expect([surfaceOf("sdk-cli"), surfaceOf("cli"), surfaceOf("claude-desktop"), surfaceOf("claude-vscode"), surfaceOf("codex_exec"), surfaceOf("Codex Desktop"), surfaceOf("codex-tui"), surfaceOf("뭔가"), surfaceOf(undefined)]).toEqual(["exec", "cli", "desktop", "ide", "exec", "desktop", "cli", "other", null]); });
});

// 어떤 필드에 어떤 원문이 들어와도 저장할 이벤트에 남지 않아야 한다. 제품이 필드의 뜻을 바꾼 경우를 흉내 낸다.
describe("원문 유출", () => {
  const secrets = ["MARK 고객사 자료", "D:\\MARK\\file.ts", "/home/MARK/x", "MARK@example.com", "sk-ant-MARK1234567890abcdef", "Exit code 3 MARK", "Exit code 3\nMARK", "Process exited with code 3\nMARK", "<task-notification>\n<summary>MARK hook</summary>", { note: "MARK x" }, ["MARK x"]];
  const payloads: ["claude" | "codex", Record<string, unknown>][] = [
    ...["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "SubagentStart", "PreCompact", "Stop", "StopFailure", "Interrupt"].map((h) => ["claude", { ...call, hook_event_name: h, agent_id: "a1", agent_type: "Explore", source: "startup", trigger: "auto", error: "unknown", tool_input: { command: "x" }, tool_response: { backgroundTaskId: "b" }, duration_ms: 5, is_interrupt: false, tool_calls: [{ tool_use_id: "x" }] }] as ["claude", Record<string, unknown>]),
    ...["PreModelRequest", "PostModelRequest", "PreToolUse", "PostToolUse"].map((h) => ["codex", { ...codex, hook_event_name: h, tool_use_id: "c", tool_name: "Bash", model: "gpt-6", request_id: "r", attempt_number: 1, kind: "sampling", status: "completed", token_usage: { input_tokens: 5 } }] as ["codex", Record<string, unknown>]),
  ];
  const records: ["claude" | "codex", string, Record<string, unknown>][] = [
    ...["tool_result", "tool_decision", "api_request", "api_error", "compaction", "user_prompt"].map((n) => ["claude", n, { "session.id": "s", "prompt.id": "p", tool_use_id: "c", tool_name: "Bash", agent_id: "a", success: "true", error_type: "ShellError", decision: "accept", source: "config", model: "m", request_id: "r", trigger: "auto", duration_ms: 5, status_code: 500, attempt: 1, prompt: "x", query_source: "sdk", request_status: "cancelled" }] as ["claude", string, Record<string, unknown>]),
    ...["codex.tool_result", "codex.tool_decision", "codex.api_request"].map((n) => ["codex", n, { "conversation.id": "s", call_id: "c", tool_name: "exec_command", mcp_server: "", success: "true", output: "x", arguments: "x", decision: "Approved", source: "Config", originator: "codex_exec", duration_ms: 5 }] as ["codex", string, Record<string, unknown>]),
  ];
  test("모든 필드에 넣어 본다", () => {
    let tried = 0; const leaks: string[] = [];
    const look = (where: string, list: object[]) => { tried++; for (const e of store(list)) if (JSON.stringify(e ?? "").includes("MARK")) leaks.push(`${where}: ${JSON.stringify(e)}`); };
    for (const secret of secrets) {
      for (const [client, p] of payloads) for (const field of [...Object.keys(p), "extra"]) if (field !== "hook_event_name") look(`${client} ${String(p.hook_event_name)}.${field}`, f.hook(client, at, { ...p, [field]: secret }));
      for (const [client, name, a] of records) for (const field of [...Object.keys(a), "extra"]) { const changed = { ...a, [field]: secret }; const r = f.otel(client, at, name, changed), d = f.described(client, at, changed, secret); look(`${client} ${name}.${field}`, [...(r ? [r.event] : []), ...(d ? [d] : [])]); }
    }
    expect(leaks).toEqual([]); expect(tried).toBeGreaterThan(2000);
  });
  test("저장 형식은 모르는 필드와 틀린 값을 버린다", () => {
    const good = store(f.hook("claude", at, { ...call, hook_event_name: "PreToolUse", tool_input: { command: "x" } }))[0]!;
    expect(Object.keys(parseEvent({ ...good, note: "MARK", tool: "MARK MARK", duration_ms: "MARK", outcome: "MARK" })!).every((k) => k in FIELDS)).toBe(true);
    expect(JSON.stringify(parseEvent({ ...good, note: "MARK", tool: "MARK MARK", duration_ms: "MARK", outcome: "MARK" }))).not.toContain("MARK");
    for (const k of ["id", "project", "session", "kind", "at", "client", "source"]) expect(parseEvent({ ...good, [k]: "MARK" })).toBeNull();
  });
});
