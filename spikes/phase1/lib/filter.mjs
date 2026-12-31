// 개인정보 필터 시제품: 두 클라이언트의 훅·OTel 원본을 공통 이벤트로 바꾼다.
// 원칙은 "허용한 것만 통과"다. 원문 필드는 읽더라도 숫자·분류값으로만 바꾸고 버린다.
// 값의 형식이 예상과 달라도 예외를 내지 않고 비운다(클라이언트 업데이트 대비).
import { createHmac } from "node:crypto";

// 이름(도구·모델·에이전트): 짧은 식별자 모양만 허용하고, 토큰처럼 생긴 것은 가린다.
const NAME = /^[A-Za-z0-9_.:-]{1,96}$/;
const SECRETISH = /(^|[-_.:])(sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[a-z]|AKIA|ASIA|AIza|eyJ|glpat|npm)[-_A-Z0-9]|[A-Za-z0-9]{40,}/;
const name = (v) => v === null || v === undefined || v === "" ? null : typeof v === "string" && NAME.test(v) && !SECRETISH.test(v) ? v : "(가려짐)";
const num = (v) => (typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v))) && Number.isFinite(Number(v)) ? Number(v) : null;
const text = (v) => typeof v === "string" ? v : "";
const pick = (v, allowed) => v === null || v === undefined || v === "" ? null : allowed.includes(v) ? v : "other"; // 정해진 분류값만

const TURN_ERRORS = ["rate_limit", "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "billing_error", "invalid_request", "model_not_found", "server_error", "max_output_tokens", "cloud_credential_error", "unknown"];
const DECIDED_BY = ["config", "hook", "user_permanent", "user_temporary", "user_abort", "user_reject"];
const lower = (v) => text(v).toLowerCase();

export function createFilter({ secret, project }) {
  const id = (kind, v) => text(v) ? `${kind}_${createHmac("sha256", secret).update(`${kind}:${v}`).digest("hex").slice(0, 16)}` : null;
  const base = (client, source, at, kind) => ({ v: 1, client, source, project, kind, at: new Date(Number.isFinite(at) ? at : Date.now()).toISOString() });

  // 오류 문자열에서 종료 코드만 꺼낸다. 문자열 자체는 남기지 않는다.
  const failure = (tool, error) => {
    const code = /^Exit code (\d+)/.exec(text(error))?.[1];
    if (/^MCP server "[^"\n]{1,128}" tool "[^"\n]{1,128}" timed out after \d/.test(text(error))) return { error_type: "timeout" };
    return code ? { error_type: "exit_code", exit_code: Number(code) } : { error_type: text(tool).startsWith("mcp__") ? "mcp_error" : "tool_error" };
  };

  // Claude는 사람이 입력하지 않은 턴도 같은 훅으로 알린다. 백그라운드 명령 완료는 원래 호출의 최종 결과로, 뒤에서 기다리던 훅이 깨운 경우(EchoLoop 답장)는 새 턴으로 기록한다.
  // 최종 상태와 종료 코드는 완료 알림에만 있다. 요약문에는 원문이 섞이므로 숫자만 꺼낸다.
  const prompted = (prompt) => {
    if (!text(prompt).startsWith("<task-notification>\n")) return { kind: "turn.started", trigger: "user" };
    if (!/\n<tool-use-id>/.test(prompt) || !/\n<status>/.test(prompt)) return { kind: "turn.started", trigger: /^<task-notification>\n<summary>[A-Za-z]{1,40} hook feedback<\/summary>/.test(prompt) ? "hook" : "other" };
    const status = /\n<status>([a-z_]{1,20})<\/status>/.exec(prompt)?.[1], code = / failed with exit code (\d{1,10})<\/summary>/.exec(prompt)?.[1];
    return { kind: "tool.background_ended", call: id("c", /\n<tool-use-id>([A-Za-z0-9_-]{1,80})<\/tool-use-id>/.exec(prompt)?.[1]), outcome: status === "completed" ? "success" : status === "failed" ? "error" : "interrupted", ...(code && { error_type: "exit_code", exit_code: Number(code) }) };
  };

  function hook(client, at, p) {
    const e = { ...base(client, "hook", at, null), session: id("s", p.session_id), turn: id("t", p.prompt_id ?? p.turn_id), agent: id("a", p.agent_id), agent_type: name(p.agent_type) };
    const call = () => ({ call: id("c", p.tool_use_id), tool: name(p.tool_name) });
    switch (p.hook_event_name) {
      case "SessionStart": return { ...e, kind: "session.started", reason: pick(p.source, ["startup", "resume", "clear", "compact", "fork"]) };
      case "SessionEnd": return { ...e, kind: "session.ended" };
      case "UserPromptSubmit": return p.agent_id ? null : { ...e, ...prompted(p.prompt) }; // Codex는 하위 에이전트에도 발생하므로 제외
      case "Stop": return { ...e, kind: "turn.ended", outcome: "completed" };
      case "StopFailure": return { ...e, kind: "turn.ended", outcome: "error", error_type: pick(p.error, TURN_ERRORS) };
      case "Interrupt": return { ...e, kind: "turn.ended", outcome: "interrupted" };
      case "SubagentStart": return { ...e, kind: "agent.started" };
      case "SubagentStop": return { ...e, kind: "agent.ended" };
      case "PermissionRequest": return { ...e, kind: "permission.requested", tool: name(p.tool_name) };
      case "PreCompact": return { ...e, kind: "context.compacting", reason: pick(p.trigger, ["manual", "auto"]) };
      case "PostCompact": return { ...e, kind: "context.compacted", reason: pick(p.trigger, ["manual", "auto"]) };
      case "PreToolUse": return { ...e, kind: "tool.started", ...call() };
      // Claude는 실패 훅이 따로 있으므로 성공으로 볼 수 있다. Codex는 셸 실패도 여기로 오므로 결과를 단정하지 않는다.
      // 백그라운드로 띄운 명령은 "띄우기"가 끝난 것일 뿐이라 결과를 background로 남기고 완료 알림을 기다린다.
      case "PostToolUse": return { ...e, kind: "tool.finished", ...call(), outcome: text(p.tool_response?.backgroundTaskId) ? "background" : client === "claude" || text(p.tool_name).startsWith("mcp__") ? "success" : "unknown", duration_ms: num(p.duration_ms), evidence: "PostToolUse" };
      case "PostToolUseFailure": return { ...e, kind: "tool.finished", ...call(), outcome: String(p.is_interrupt) === "true" ? "interrupted" : "error", duration_ms: num(p.duration_ms), ...failure(p.tool_name, p.error), evidence: "PostToolUseFailure" };
      case "PostToolBatch": return { ...e, kind: "tool.batch_closed", calls: (Array.isArray(p.tool_calls) ? p.tool_calls : []).map((c) => id("c", c?.tool_use_id)).filter(Boolean) };
      case "PreModelRequest": return { ...e, kind: "model.started", request: id("r", p.request_id), attempt: num(p.attempt_number), model: name(p.model) };
      case "PostModelRequest": { const u = p.token_usage ?? {}; return { ...e, kind: "model.finished", request: id("r", p.request_id), attempt: num(p.attempt_number), purpose: pick(p.kind, ["sampling", "foreground_compaction"]), model: name(p.model), outcome: pick(p.status, ["completed", "failed", "cancelled"]), input_tokens: num(u.input_tokens), cached_tokens: num(u.cached_input_tokens), output_tokens: num(u.output_tokens), reasoning_tokens: num(u.reasoning_output_tokens) }; }
      default: return null; // 모르는 이벤트는 저장하지 않는다
    }
  }

  function otel(client, at, event, a) {
    const e = { ...base(client, "otel", at, null), session: id("s", a["session.id"] ?? a["conversation.id"]), turn: id("t", a["prompt.id"]) };
    if (client === "claude") switch (event) {
      case "tool_result": { const ok = String(a.success) === "true"; return { ...e, kind: "tool.finished", call: id("c", a.tool_use_id), request: id("r", a.request_id), outcome: ok ? "success" : "error", duration_ms: num(a.duration_ms), ...(!ok && { error_type: a.error_type === "ShellError" ? "exit_code" : /^(McpToolCallError|ProtocolError)$/.test(text(a.error_type)) ? "mcp_error" : "tool_error" }), input_bytes: num(a.tool_input_size_bytes), result_bytes: num(a.tool_result_size_bytes), evidence: "otel.tool_result" }; }
      case "tool_decision": return { ...e, kind: "tool.decision", call: id("c", a.tool_use_id), decision: pick(a.decision, ["accept", "reject", "cancelled"]), by: pick(a.source, DECIDED_BY) };
      case "api_request": return { ...e, kind: "model.finished", request: id("r", a.request_id), model: name(a.model), outcome: "completed", input_tokens: num(a.input_tokens), cached_tokens: num(a.cache_read_tokens), cache_write_tokens: num(a.cache_creation_tokens), output_tokens: num(a.output_tokens), cost_usd_micros: num(a.cost_usd_micros), duration_ms: num(a.duration_ms), ttft_ms: num(a.ttft_ms) };
      case "compaction": return { ...e, kind: "context.compacted", reason: pick(a.trigger, ["manual", "auto"]), duration_ms: num(a.duration_ms), tokens_before: num(a.pre_tokens), tokens_after: num(a.post_tokens) };
      case "api_error": return { ...e, kind: "model.finished", request: id("r", a.request_id ?? a.client_request_id), model: name(a.model), outcome: "failed", status_code: num(a.status_code), attempt: num(a.attempt), duration_ms: num(a.duration_ms) };
      default: return null;
    }
    if (event === "codex.tool_result") {
      // 코드 모드(실모델 기본)의 바깥 exec 호출은 안쪽 호출(exec-…)과 중복이라 제외한다. 이때도 저장은 하지 않는다.
      if (a.tool_name === "exec" && !a.mcp_server && !text(a.call_id).startsWith("exec-")) return null;
      // success는 셸 종료 코드를 반영하지 않는다. 출력 맨 앞의 고정 머리글에서 숫자만 꺼내고 본문은 버린다.
      // 본문에 같은 문구가 있어도 종료 코드로 오인하지 않도록 문자열 시작에만 맞춘다.
      const exit = a.mcp_server ? undefined : /^(?:Chunk ID: \S+\n)?(?:Wall time: [\d.]+ seconds\n)?Process exited with code (-?\d+)\n/.exec(text(a.output))?.[1];
      const slow = !!a.mcp_server && /^Wall time: [\d.]+ seconds\nOutput:\ntool call error: tool call failed for `[^`\n]{1,200}`\n\nCaused by:\n    timed out awaiting tools\/call/.test(text(a.output)); // Codex가 직접 쓰는 고정 문구. 서버가 보낸 오류문은 "Mcp error:"로 시작한다.
      const bad = String(a.success) !== "true" || (exit !== undefined && exit !== "0");
      return { ...e, kind: "tool.finished", call: id("c", a.call_id), tool: name(a.mcp_server ? `mcp__${a.mcp_server}__${a.tool_name}` : a.tool_name), outcome: bad ? "error" : "success", duration_ms: num(a.duration_ms), ...(bad && { error_type: exit !== undefined ? "exit_code" : slow ? "timeout" : a.mcp_server ? "mcp_error" : "tool_error" }), ...(exit !== undefined && { exit_code: Number(exit) }), evidence: "otel.tool_result" };
    }
    if (event === "codex.api_request") return { ...e, kind: "model.attempt", status_code: num(a["http.response.status_code"]), attempt: num(a.attempt), duration_ms: num(a.duration_ms) };
    if (event === "codex.tool_decision") return { ...e, kind: "tool.decision", call: id("c", a.call_id), decision: pick(lower(a.decision).replace("approved", "accept").replace("denied", "reject"), ["accept", "reject"]), by: pick(lower(a.source), ["config", "user"]) };
    return null; // codex.sse_event의 토큰은 PostModelRequest와 중복이라 쓰지 않는다
  }
  return { hook, otel, id };
}
