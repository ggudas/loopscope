// 두 제품의 훅과 OTel 원본을 공통 이벤트로 바꾼다. 허용한 것만 통과시킨다.
// 원문 필드는 읽더라도 숫자나 분류값으로만 바꾸고 버린다. 형식이 예상과 다르면 예외를 내지 않고 비운다(제품 업데이트 대비).
import { commandKind } from "./commands.ts";
import { HIDDEN, isName, isVersion, type CleanEvent, type Client, type Kind } from "./events.ts";
import { pseudonymizer, randomEventId } from "./ids.ts";

type Raw = Record<string, unknown>;
export type Filtered = Omit<CleanEvent, "project">;

// 토큰이나 키처럼 생긴 이름은 가린다.
const SECRETISH = /(^|[-_.:])((sk|pk|rk|ghp|gho|ghs|ghu|ghr|github_pat|xox[a-z]|glpat|npm)[-_][A-Za-z0-9_-]*(?=[A-Za-z]*\d)[A-Za-z0-9]{12,}|(AKIA|ASIA)[A-Z0-9]{12,}|AIza[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,})|[A-Za-z0-9]{40,}/;

const empty = (v: unknown) => v === null || v === undefined || v === "";
const text = (v: unknown) => typeof v === "string" ? v : "";
const flag = (v: unknown) => String(v) === "true";
const count = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d{1,15}(\.\d{1,9})?$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && Number.isSafeInteger(Math.round(n)) ? Math.round(n) : null;
};
const pick = <T extends string>(v: unknown, allowed: readonly T[]) => empty(v) ? null : allowed.includes(v as T) ? v as T : "other" as const;

const TURN_ERRORS = ["rate_limit", "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "billing_error", "invalid_request", "model_not_found", "server_error", "max_output_tokens", "cloud_credential_error", "unknown"] as const;
const DECIDED_BY = ["config", "hook", "user", "user_permanent", "user_temporary", "user_abort", "user_reject"] as const;

// Claude가 모델 요청을 보낸 까닭. 원래 값에는 사용자가 지은 이름이 들어 있을 수 있어 분류만 남긴다.
const purposeOf = (v: unknown) => empty(v) ? null : /^(sdk$|repl_main_thread|agent:)/.test(text(v)) ? "sampling" : v === "compact" ? "foreground_compaction" : "auxiliary";

// 어디에서 실행했는지. Claude는 CLAUDE_CODE_ENTRYPOINT, Codex는 OTel의 originator로 안다.
export function surfaceOf(v: unknown): NonNullable<CleanEvent["surface"]> | null {
  const s = text(v).toLowerCase();
  if (!s) return null;
  if (/desktop|_app\b|\bapp\b/.test(s)) return "desktop";
  if (/vscode|vs code|jetbrains|ide\b|cursor|xcode/.test(s)) return "ide";
  if (/exec|sdk-cli|print/.test(s)) return "exec";
  if (/^sdk/.test(s)) return "sdk";
  return /cli|tui/.test(s) ? "cli" : "other";
}

export const looksSecret = (v: string) => SECRETISH.test(v);

export interface FilterOptions { secret: Buffer; names?: Record<string, string> }

export function createFilter({ secret, names = {} }: FilterOptions) {
  const id = pseudonymizer(secret);

  // 사용자가 가리고 싶은 이름은 설정의 names로 바꾼다. MCP 도구는 서버 이름만 바꿀 수도 있다.
  const name = (v: unknown): string | null => {
    if (empty(v)) return null;
    if (typeof v !== "string") return HIDDEN;
    const renamed = Object.hasOwn(names, v) ? names[v]! : v.replace(/^mcp__(.+?)__/, (all, server: string) => Object.hasOwn(names, server) ? `mcp__${names[server]}__` : all);
    return isName(renamed) && !SECRETISH.test(renamed) ? renamed : HIDDEN;
  };

  // 오류 문자열에서 종료 코드와 시간 초과 여부만 꺼낸다.
  const failure = (tool: unknown, error: unknown): Partial<Filtered> => {
    if (/^MCP server "[^"\n]{1,128}" tool "[^"\n]{1,128}" timed out after \d/.test(text(error))) return { error_type: "timeout" };
    const code = /^Exit code (\d{1,10})/.exec(text(error))?.[1];
    return code ? { error_type: "exit_code", exit_code: Number(code) } : { error_type: text(tool).startsWith("mcp__") ? "mcp_error" : "tool_error" };
  };

  // Claude는 사람이 입력하지 않은 턴도 같은 훅으로 알린다. 백그라운드 명령의 완료는 원래 호출의 최종 결과로,
  // 뒤에서 기다리던 훅이 깨운 경우(EchoLoop 답장)는 새 턴으로 기록한다. 요약문에는 원문이 섞이므로 숫자만 꺼낸다.
  const prompted = (prompt: unknown): Partial<Filtered> & { kind: Kind } => {
    const p = text(prompt);
    if (!p.startsWith("<task-notification>\n")) return { kind: "turn.started", trigger: "user" };
    if (!/\n<tool-use-id>/.test(p) || !/\n<status>/.test(p)) {
      return { kind: "turn.started", trigger: /^<task-notification>\n<summary>[A-Za-z]{1,40} hook feedback<\/summary>/.test(p) ? "hook" : "other" };
    }
    const status = /\n<status>([a-z_]{1,20})<\/status>/.exec(p)?.[1], code = / failed with exit code (\d{1,10})<\/summary>/.exec(p)?.[1];
    return {
      kind: "tool.background_ended", call: id("c", /\n<tool-use-id>([A-Za-z0-9_-]{1,80})<\/tool-use-id>/.exec(p)?.[1]), evidence: "task-notification",
      outcome: status === "completed" ? "success" : status === "failed" ? "error" : "interrupted",
      ...(code && { error_type: "exit_code", exit_code: Number(code) }),
    };
  };

  function hook(client: Client, at: number, p: Raw, repeat: number | null = null): Filtered[] {
    const session = id("s", p.session_id);
    if (!session) return [];
    const base = { client, source: "hook" as const, at: Math.round(at), session, turn: id("t", p.prompt_id ?? p.turn_id), agent: id("a", p.agent_id), agent_type: name(p.agent_type) };
    const make = (e: Partial<Filtered> & { kind: Kind }): Filtered[] => [{ id: randomEventId(), ...base, ...e }];
    const call = () => ({ call: id("c", p.tool_use_id), tool: name(p.tool_name) });
    const mcp = text(p.tool_name).startsWith("mcp__");
    switch (p.hook_event_name) {
      case "SessionStart": return make({ kind: "session.started", reason: pick(p.source, ["startup", "resume", "clear", "compact", "fork"]) });
      case "SessionEnd": return make({ kind: "session.ended" });
      case "UserPromptSubmit": return p.agent_id ? [] : make(prompted(p.prompt)); // Codex는 하위 에이전트에도 발생하므로 제외
      case "Stop": return make({ kind: "turn.ended", outcome: "completed" });
      case "StopFailure": return make({ kind: "turn.ended", outcome: "error", error_type: pick(p.error, TURN_ERRORS) });
      case "Interrupt": return make({ kind: "turn.ended", outcome: "interrupted" });
      case "SubagentStart": return make({ kind: "agent.started" });
      case "SubagentStop": return make({ kind: "agent.ended" });
      case "PermissionRequest": return make({ kind: "permission.requested", tool: name(p.tool_name) });
      case "PreCompact": return make({ kind: "context.compacting", reason: pick(p.trigger, ["manual", "auto"]) });
      case "PostCompact": return make({ kind: "context.compacted", reason: pick(p.trigger, ["manual", "auto"]) });
      case "PreToolUse": return make({ kind: "tool.started", ...call(), command: commandKind(p.tool_name, p.tool_input), repeat });
      // Claude는 실패 훅이 따로 있으므로 성공으로 볼 수 있다. Codex는 셸 실패도 여기로 오므로 결과를 단정하지 않는다.
      // 백그라운드로 띄운 명령은 "띄우기"가 끝난 것일 뿐이라 결과를 background로 남기고 완료 알림을 기다린다.
      case "PostToolUse": return make({
        kind: "tool.finished", ...call(), duration_ms: count(p.duration_ms), evidence: "PostToolUse",
        outcome: text((p.tool_response as Raw | undefined)?.backgroundTaskId) ? "background" : client === "claude" || mcp ? "success" : "unknown",
      });
      case "PostToolUseFailure": return make({ kind: "tool.finished", ...call(), outcome: flag(p.is_interrupt) ? "interrupted" : "error", duration_ms: count(p.duration_ms), ...failure(p.tool_name, p.error), evidence: "PostToolUseFailure" });
      case "PostToolBatch": return (Array.isArray(p.tool_calls) ? p.tool_calls as unknown[] : []).flatMap((c) => {
        const key = id("c", (c as Raw | null)?.tool_use_id);
        return key ? make({ kind: "tool.batch_closed", call: key }) : [];
      });
      case "PreModelRequest": return make({ kind: "model.started", request: id("r", p.request_id), attempt: count(p.attempt_number), model: name(p.model) });
      case "PostModelRequest": {
        const u = (typeof p.token_usage === "object" && p.token_usage !== null ? p.token_usage : {}) as Raw;
        return make({
          kind: "model.finished", request: id("r", p.request_id), attempt: count(p.attempt_number), model: name(p.model),
          purpose: pick(p.kind, ["sampling", "foreground_compaction"]), outcome: pick(p.status, ["completed", "failed", "cancelled"]),
          input_tokens: count(u.input_tokens), cached_tokens: count(u.cached_input_tokens), output_tokens: count(u.output_tokens), reasoning_tokens: count(u.reasoning_output_tokens),
        });
      }
      default: return []; // 모르는 이벤트는 저장하지 않는다
    }
  }

  // thread: Codex의 하위 에이전트는 OTel에서 별도 대화로 온다. 훅이 알려 준 에이전트 ID와 같으면 부모 세션에 붙인다.
  function otel(client: Client, at: number, event: string, a: Raw): { event: Filtered; thread: string | null } | null {
    const origin = a["session.id"] ?? a["conversation.id"], session = id("s", origin);
    if (!session || !Number.isFinite(at)) return null;
    // 같은 기록이 다시 전송돼도 ID가 같도록 내용이 아닌 식별 값으로만 만든다.
    const key = [client, origin, event, a["event.sequence"], a["event.timestamp"] ?? at, a.tool_use_id ?? a.call_id, a.request_id ?? a.client_request_id, a.attempt];
    const make = (e: Partial<Filtered> & { kind: Kind }) => ({
      event: { id: id("e", JSON.stringify(key))!, client, source: "otel" as const, at: Math.round(at), session, turn: id("t", a["prompt.id"]), ...e },
      thread: client === "codex" ? id("a", origin) : null,
    });
    const duration_ms = count(a.duration_ms);
    if (client === "claude") switch (event) {
      case "user_prompt": return make({ kind: "turn.started" });
      case "tool_result": {
        const ok = flag(a.success), kind = text(a.error_type);
        return make({
          kind: "tool.finished", call: id("c", a.tool_use_id), tool: a.tool_name === "mcp_tool" ? null : name(a.tool_name), agent: id("a", a.agent_id), outcome: ok ? "success" : "error", duration_ms, evidence: "otel.tool_result",
          ...(!ok && { error_type: kind === "ShellError" ? "exit_code" : /^(McpToolCallError|ProtocolError)$/.test(kind) ? "mcp_error" : "tool_error" }),
          input_bytes: count(a.tool_input_size_bytes), result_bytes: count(a.tool_result_size_bytes),
        });
      }
      case "tool_decision": return make({ kind: "tool.decision", call: id("c", a.tool_use_id), decision: pick(a.decision, ["accept", "reject", "cancelled"]), decided_by: pick(a.source, DECIDED_BY) });
      case "api_request": return make({
        kind: "model.finished", request: id("r", a.request_id), model: name(a.model), purpose: purposeOf(a.query_source), outcome: pick(a.request_status, ["cancelled", "failed"]) ?? "completed", duration_ms, ttft_ms: count(a.ttft_ms),
        input_tokens: count(a.input_tokens), cached_tokens: count(a.cache_read_tokens), cache_write_tokens: count(a.cache_creation_tokens), output_tokens: count(a.output_tokens), cost_usd_micros: count(a.cost_usd_micros),
      });
      case "api_error": return make({ kind: "model.finished", request: id("r", a.request_id ?? a.client_request_id), model: name(a.model), purpose: purposeOf(a.query_source), outcome: "failed", status_code: count(a.status_code), attempt: count(a.attempt), duration_ms });
      case "compaction": return make({ kind: "context.compacted", reason: pick(a.trigger, ["manual", "auto"]), duration_ms, tokens_before: count(a.pre_tokens), tokens_after: count(a.post_tokens) });
      default: return null;
    }
    switch (event) {
      case "codex.tool_result": {
        const mcp = !!a.mcp_server, output = text(a.output);
        // 코드 모드(실모델 기본)의 바깥 exec 호출은 안쪽 호출(exec-…)과 중복이라 제외한다.
        if (a.tool_name === "exec" && !mcp && !text(a.call_id).startsWith("exec-")) return null;
        // success는 셸 종료 코드를 반영하지 않는다. 출력 맨 앞의 고정 머리글에서 숫자만 꺼내고 본문은 버린다.
        // 본문에 같은 문구가 있어도 종료 코드로 오인하지 않도록 문자열 시작에만 맞춘다.
        const exit = mcp ? undefined : /^(?:Chunk ID: \S+\n)?(?:Wall time: [\d.]+ seconds\n)?Process exited with code (-?\d{1,10})\n/.exec(output)?.[1];
        // Codex가 직접 쓰는 고정 문구다. 서버가 보낸 오류문은 "Mcp error:"로 시작한다.
        const late = mcp && /^Wall time: [\d.]+ seconds\nOutput:\ntool call error: tool call failed for `[^`\n]{1,200}`\n\nCaused by:\n    timed out awaiting tools\/call/.test(output);
        const bad = !flag(a.success) || (exit !== undefined && exit !== "0");
        return make({
          kind: "tool.finished", call: id("c", a.call_id), tool: name(mcp ? `mcp__${text(a.mcp_server)}__${text(a.tool_name)}` : a.tool_name), outcome: bad ? "error" : "success", duration_ms, evidence: "otel.tool_result",
          ...(bad && { error_type: exit !== undefined ? "exit_code" : late ? "timeout" : mcp ? "mcp_error" : "tool_error" }), ...(exit !== undefined && { exit_code: Number(exit) }),
        });
      }
      case "codex.api_request": return make({ kind: "model.attempt", status_code: count(a["http.response.status_code"]), attempt: count(a.attempt), duration_ms });
      case "codex.tool_decision": return make({
        kind: "tool.decision", call: id("c", a.call_id), decided_by: pick(text(a.source).toLowerCase(), ["config", "user"]),
        decision: pick(text(a.decision).toLowerCase().replace("approved", "accept").replace("denied", "reject"), ["accept", "reject"]),
      });
      default: return null; // codex.sse_event의 토큰은 PostModelRequest와 중복이라 쓰지 않는다
    }
  }

  // Codex가 어디에서 실행됐는지는 OTel에만 있다.
  function described(client: Client, at: number, a: Raw, version: unknown): Filtered | null {
    const session = id("s", a["session.id"] ?? a["conversation.id"]), surface = surfaceOf(a.originator), client_version = isVersion(version) ? version : null;
    if (client !== "codex" || !session || !surface || !Number.isFinite(at)) return null;
    return { id: id("e", JSON.stringify(["described", session, surface, client_version]))!, client, source: "otel", kind: "session.described", at: Math.round(at), session, surface, client_version };
  }

  return { hook, otel, described, id };
}
export type Filter = ReturnType<typeof createFilter>;

// OTLP 로그 한 건의 속성과 발생 시각. Codex는 timeUnixNano를 문자열 "0"으로 보내므로 0은 "없음"으로 본다.
const value = (v: unknown): unknown => {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Raw;
  return o.stringValue ?? (o.intValue !== undefined ? Number(o.intValue) : undefined) ?? o.doubleValue ?? o.boolValue ?? null; // 목록과 묶음은 쓰는 곳이 없어 버린다
};
export const attributes = (list: unknown): Raw => Object.fromEntries((Array.isArray(list) ? list : []).filter((x) => typeof x?.key === "string").map((x) => [x.key, value(x.value)]));
// 제품은 이벤트 이름으로 구분한다. 서비스 이름은 실행한 곳(데스크톱 앱은 claude-code-desktop)과 사용자 설정에 따라 바뀐다.
export function* logRecords(body: unknown): Generator<{ client: Client | null; version: unknown; at: number; name: string; attrs: Raw }> {
  const list = (v: unknown) => Array.isArray(v) ? v as Raw[] : [];
  for (const r of list((body as Raw | null)?.resourceLogs)) {
    const resource = attributes((r?.resource as Raw | undefined)?.attributes);
    for (const s of list(r?.scopeLogs)) for (const l of list(s?.logRecords)) {
      const attrs = attributes(l?.attributes);
      const at = [Number(l?.timeUnixNano) / 1e6, Number(l?.observedTimeUnixNano) / 1e6, Date.parse(text(attrs["event.timestamp"]))].find((t) => t > 0) ?? NaN;
      const title = text(value(l?.body)), name = text(attrs["event.name"]) || text(l?.eventName) || title;
      yield { client: name.startsWith("codex.") ? "codex" : title.startsWith("claude_code.") ? "claude" : null, version: resource["service.version"], at, name, attrs };
    }
  }
}
