// 두 제품에 넣는 훅. mcp_tool 방식으로 수집용 서버의 ingest 도구를 부른다.
// 원본 훅과 같은 필드 이름을 쓰되 필요한 것만 적는다. 원문이 들어 있는 필드도 수집용 서버의 메모리까지만 간다.
import { SERVER } from "./config.ts";
import type { Client } from "./events.ts";

type Input = Record<string, unknown>;
const ref = (path: string) => "${" + path + "}";
const take = (key: string, names: string[]): Input => ({ key, ...Object.fromEntries(["hook_event_name", "session_id", "cwd", ...names].map((n) => [n, ref(n)])) });

// Claude: 없는 필드는 빈 값이 된다. prompt는 백그라운드 완료 알림을, error는 종료 코드를, tool_input은 명령의 종류와 반복 여부를 알아내는 데 쓴다.
function claudeInputs(key: string): Record<string, Input> {
  const who = ["prompt_id", "agent_id", "agent_type"], call = [...who, "tool_use_id", "tool_name"], t = (...n: string[]) => take(key, [...who, ...n]);
  return {
    SessionStart: t("source"), UserPromptSubmit: t("prompt"), PreToolUse: take(key, [...call, "tool_input"]),
    PostToolUse: { ...take(key, [...call, "duration_ms"]), tool_response: { backgroundTaskId: ref("tool_response.backgroundTaskId") } },
    PostToolUseFailure: take(key, [...call, "duration_ms", "is_interrupt", "error"]),
    PermissionRequest: t("tool_name"), SubagentStart: t(), SubagentStop: t(), PreCompact: t("trigger"), PostCompact: t("trigger"),
    Stop: t(), StopFailure: t("error"), Interrupt: t(),
  };
}

// Codex: 이벤트에 없는 필드를 하나라도 적으면 그 훅이 실패하므로 이벤트마다 존재하는 것만 적는다.
function codexInputs(key: string): Record<string, Input> {
  const t = (...n: string[]) => take(key, ["turn_id", ...n]), model = ["model", "request_id", "attempt_number", "kind"];
  return {
    SessionStart: take(key, ["source"]), UserPromptSubmit: t(), PreToolUse: t("tool_use_id", "tool_name", "tool_input"), PostToolUse: t("tool_use_id", "tool_name"),
    PermissionRequest: t("tool_name"), PreModelRequest: t(...model), PostModelRequest: t(...model, "status", "token_usage"),
    SubagentStart: t("agent_id", "agent_type"), SubagentStop: t("agent_id", "agent_type"), PreCompact: t("trigger"), PostCompact: t("trigger"),
    Stop: t(), Interrupt: t(),
  };
}

// timeout은 수집용 서버가 고장 났을 때 원래 작업이 기다리는 최대 시간(초)이다. 서버가 뜨기를 기다려야 하는 첫 훅만 조금 길게 준다.
const FIRST = 2, REST = 1;
export interface HookGroup { hooks: { type: "mcp_tool"; server: string; tool: string; timeout: number; input: Input }[] }
export const hookGroups = (client: Client, key: string): Record<string, HookGroup> =>
  Object.fromEntries(Object.entries(client === "claude" ? claudeInputs(key) : codexInputs(key)).map(([event, input]) =>
    [event, { hooks: [{ type: "mcp_tool", server: SERVER, tool: "ingest", timeout: /^(SessionStart|UserPromptSubmit)$/.test(event) ? FIRST : REST, input }] }]));
