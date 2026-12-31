// 모의 모델이 재생할 시나리오. 값마다 다른 CANARY 표식을 심어 어디로 새는지 추적한다.
import { join } from "node:path";
import { RAW } from "./common.mjs";

// 문서에 나온 이벤트 전부. WorktreeCreate는 등록만 해도 git 기본 동작을 바꾸므로 제외한다.
export const CLAUDE_EVENTS = ["SessionStart", "Setup", "InstructionsLoaded", "UserPromptSubmit", "UserPromptExpansion", "PreToolUse", "PermissionRequest", "PermissionDenied", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "Notification", "MessageDisplay", "SubagentStart", "SubagentStop", "TaskCreated", "TaskCompleted", "Stop", "StopFailure", "Interrupt", "PreCompact", "PostCompact", "PostModelSwitch", "Elicitation", "ElicitationResult", "SessionEnd"];
export const CODEX_EVENTS = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PreModelRequest", "PostModelRequest", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Stop", "Interrupt"];

export const claudeScenarios = (() => {
  const sh = (command) => ({ name: "Bash", input: { command, description: "CANARY-DESC" } });
  const mcp = (tool, input = {}, server = "probe") => ({ name: `mcp__${server}__${tool}`, input });
  const SCENARIOS = {
    tools: [
      { text: "CANARY-ANSWER-1", tools: [sh("printf 'CANARY-%s' OUT # CANARY-CMD")] },
      { tools: [mcp("ok", { note: "CANARY-ARG" })] },
      { tools: [mcp("fail", { note: "CANARY-ARG" })] },
      { tools: [mcp("crash", { note: "CANARY-ARG" })] },
      { tools: [sh("printf 'CANARY-%s' ERR >&2; exit 3")] },
      { tools: [mcp("slow", { ms: 600 }), mcp("slow", { ms: 900 })] },
      { tools: [mcp("ok", { note: "CANARY-ARG" }, "probehttp")] },
      { tools: [{ name: "Read", input: { file_path: join(RAW, "projects", "CANARY-PATH", "missing.txt") } }] },
      { tools: [{ name: "Write", input: { file_path: join(RAW, "projects", "CANARY-PATH", "note.txt"), content: "CANARY-FILE" } }] },
      { text: "CANARY-ANSWER-2" },
    ],
    subagent: [
      { tools: [{ name: "Agent", input: { description: "child", subagent_type: "general-purpose", prompt: "[[scenario:child]] CANARY-SUBPROMPT", run_in_background: false } }] },
      { text: "parent done" },
    ],
    child: [{ tools: [mcp("ok", { note: "CANARY-ARG" })] }, { text: "child done" }],
    denied: [{ tools: [sh("touch should-not-exist.txt")] }, { tools: [{ name: "NoSuchTool", input: {} }] }, { tools: [mcp("slow", { ms: "not-a-number" })] }, { text: "done" }],
    retry: [(attempt) => attempt < 3 ? { status: 529, type: "overloaded_error", message: "CANARY-APIERR", headers: { "retry-after": "0" } } : { text: "recovered" }],
    apifail: [{ status: 400, type: "invalid_request_error", message: "CANARY-APIERR" }],
    interrupt: [{ tools: [mcp("slow", { ms: 8000 })] }, { text: "done" }],
    simple: [{ text: "done" }],
    timeout: [{ tools: [mcp("slow", { ms: 5000 })] }, { text: "done" }], // 실행기가 MCP 제한 시간을 1.5초로 낮춘다
    background: [{ tools: [{ name: "Bash", input: { command: "sleep 2; exit 3", description: "CANARY-DESC", run_in_background: true } }] }, { tools: [sh("sleep 4")] }, { text: "done" }],
  };
  return SCENARIOS;
})();

export const codexScenarios = (() => {
  const sh = (cmd) => ({ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd }) });
  const mcp = (tool, input = {}, server = "probe") => ({ type: "function_call", namespace: `mcp__${server}`, name: tool, arguments: JSON.stringify(input) });
  const fn = (n, input) => ({ type: "function_call", name: n, arguments: JSON.stringify(input) });
  const SCENARIOS = {
    simple: [{ text: "done" }],
    timeout: [{ tools: [mcp("slow", { ms: 5000 })] }, { text: "done" }],
    tools: [
      { tools: [sh("Write-Output ('CANARY-' + 'OUT') # CANARY-CMD")] },
      { tools: [mcp("ok", { note: "CANARY-ARG" })] },
      { tools: [mcp("fail", { note: "CANARY-ARG" })] },
      { tools: [mcp("crash", { note: "CANARY-ARG" })] },
      { tools: [sh("[Console]::Error.WriteLine('CANARY-' + 'ERR'); exit 3")] },
      { tools: [mcp("slow", { ms: 600 }), mcp("slow", { ms: 900 })] },
      { tools: [mcp("ok", { note: "CANARY-ARG" }, "probehttp")] },
      { tools: [fn("update_plan", { plan: [{ step: "CANARY-PLAN", status: "in_progress" }] })] },
      { text: "CANARY-ANSWER-2" },
    ],
    subagent: [
      { tools: [{ type: "function_call", namespace: "multi_agent_v1", name: "spawn_agent", arguments: JSON.stringify({ message: "[[scenario:child]] CANARY-SUBPROMPT" }) }] },
      (a, body) => { const o = (body.input ?? []).filter((x) => x.type === "function_call_output").map((x) => JSON.stringify(x.output)).join(" "); const id = /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(o)?.[0]; return { tools: [{ type: "function_call", namespace: "multi_agent_v1", name: "wait_agent", arguments: JSON.stringify({ targets: [id], timeout_ms: 20000 }) }] }; },
      { text: "parent done" },
    ],
    // 0.180.0-alpha부터 하위 에이전트 도구가 collaboration 네임스페이스로 바뀌었다
    subagent2: [
      { tools: [{ type: "function_call", namespace: "collaboration", name: "spawn_agent", arguments: JSON.stringify({ task_name: "child", message: "[[scenario:child]] CANARY-SUBPROMPT", fork_turns: "none" }) }] },
      { tools: [{ type: "function_call", namespace: "collaboration", name: "wait_agent", arguments: JSON.stringify({ timeout_ms: 10000 }) }] },
      { text: "parent done" },
    ],
    child: [{ tools: [mcp("ok", { note: "CANARY-ARG" })] }, { text: "child done" }],
    denied: [{ tools: [{ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "New-Item should-not-exist.txt", sandbox_permissions: "require_escalated", justification: "CANARY-DESC" }) }] }, { tools: [fn("no_such_tool", {})] }, { text: "done" }],
    retry: [(a) => a < 3 ? { status: 503, message: "CANARY-APIERR" } : { text: "recovered" }],
    apifail: [{ status: 400, type: "invalid_request_error", message: "CANARY-APIERR" }],
    // 오래 도는 명령: 첫 호출은 실행 중인 채로 끝나고, 종료 코드는 다음 확인 호출에서 나온다
    longrun: [{ tools: [fn("exec_command", { cmd: "Start-Sleep 9; exit 3", yield_time_ms: 1000 })] },
      (a, body) => { const o = (body.input ?? []).filter((x) => x.type === "function_call_output").map((x) => JSON.stringify(x.output)).join(" "); return { tools: [fn("write_stdin", { session_id: Number(/session ID (\d+)/i.exec(o)?.[1] ?? 0), chars: "", yield_time_ms: 15000 })] }; }, { text: "done" }],
  };
  return SCENARIOS;
})();
