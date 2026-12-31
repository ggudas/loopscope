// 저장하는 이벤트의 형식. 여기에 없는 필드와 형식에 맞지 않는 값은 저장하지 않는다.
// DB의 칼럼도 이 표에서 만든다. 원문이 들어갈 수 있는 자유 형식 필드는 두지 않는다.

export type Client = "claude" | "codex";
export type Source = "hook" | "otel" | "collector";

export const KINDS = [
  "session.attached", "session.described", "session.started", "session.ended", "session.closed",
  "turn.started", "turn.ended", "agent.started", "agent.ended", "permission.requested",
  "context.compacting", "context.compacted",
  "tool.started", "tool.finished", "tool.decision", "tool.batch_closed", "tool.background_ended",
  "model.started", "model.finished", "model.attempt",
] as const;
export type Kind = (typeof KINDS)[number];

export const COMMANDS = ["test", "build", "lint", "git", "install", "run", "edit", "search", "read", "network", "other"] as const;
export type Command = (typeof COMMANDS)[number];

export const HIDDEN = "(가려짐)"; // 이름이 식별자 모양이 아니거나 비밀값처럼 보일 때 대신 쓰는 말

const TOKENS = ["input_tokens", "cached_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens"] as const;
const NUMBERS = [
  "attempt", "repeat", "exit_code", "status_code", "duration_ms", "ttft_ms", ...TOKENS,
  "cost_usd_micros", "input_bytes", "result_bytes", "tokens_before", "tokens_after",
] as const;
const NAMES = ["agent_type", "tool", "model"] as const;
const IDS = { turn: "t", agent: "a", call: "c", request: "r" } as const;
const CHOICES = {
  command: COMMANDS,
  reason: ["startup", "resume", "clear", "compact", "fork", "manual", "auto", "other"],
  trigger: ["user", "hook", "other"],
  purpose: ["sampling", "foreground_compaction", "auxiliary", "other"], // auxiliary: 제목이나 다음 입력 제안처럼 제품이 스스로 보낸 요청
  outcome: ["success", "error", "interrupted", "background", "unknown", "completed", "failed", "cancelled", "other"],
  error_type: [
    "exit_code", "timeout", "mcp_error", "tool_error", "rate_limit", "authentication_failed", "oauth_org_not_allowed", "account_on_hold",
    "billing_error", "invalid_request", "model_not_found", "server_error", "max_output_tokens", "cloud_credential_error", "unknown", "other",
  ],
  evidence: ["PostToolUse", "PostToolUseFailure", "otel.tool_result", "task-notification"],
  decision: ["accept", "reject", "cancelled", "other"],
  decided_by: ["config", "hook", "user", "user_permanent", "user_temporary", "user_abort", "user_reject", "other"],
  surface: ["cli", "exec", "desktop", "ide", "sdk", "other"],
} as const;

type Numbers = (typeof NUMBERS)[number];
type Choices = { [K in keyof typeof CHOICES]?: (typeof CHOICES)[K][number] | null };
export type CleanEvent = {
  id: string; project: string; client: Client; source: Source; kind: Kind; at: number; session: string;
  client_version?: string | null;
} & { [K in keyof typeof IDS | (typeof NAMES)[number]]?: string | null } & { [K in Numbers]?: number | null } & Choices;

const matches = (re: RegExp) => (v: unknown) => typeof v === "string" && re.test(v);
const oneOf = (list: readonly string[]) => (v: unknown) => typeof v === "string" && list.includes(v);
const integer = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v);
export const isName = (v: string) => /^[A-Za-z0-9_.:-]{1,96}$/.test(v);
export const isStepName = (v: string) => /^[\p{L}\p{M}\p{N}_.:-]{1,64}$/u.test(v); // 단계의 이름은 만든 사람이 붙이므로 한글도 받는다
export const isVersion = (v: unknown): v is string => typeof v === "string" && /^\d{1,5}(\.\d{1,5}){1,3}(-[a-z]{1,10}(\.\d{1,5}){0,3})?$/.test(v);

interface Field { type: "TEXT" | "INTEGER"; required?: true; ok: (v: unknown) => boolean }
export const FIELDS: Record<string, Field> = {
  id: { type: "TEXT", required: true, ok: matches(/^e_[0-9a-f]{24}$/) },
  project: { type: "TEXT", required: true, ok: matches(/^p_[0-9a-f]{8}$/) },
  client: { type: "TEXT", required: true, ok: oneOf(["claude", "codex"]) },
  source: { type: "TEXT", required: true, ok: oneOf(["hook", "otel", "collector"]) },
  kind: { type: "TEXT", required: true, ok: oneOf(KINDS) },
  at: { type: "INTEGER", required: true, ok: (v) => integer(v) && (v as number) > 0 },
  session: { type: "TEXT", required: true, ok: matches(/^s_[0-9a-f]{16}$/) },
  ...Object.fromEntries(Object.entries(IDS).map(([k, p]) => [k, { type: "TEXT", ok: matches(new RegExp(`^${p}_[0-9a-f]{16}$`)) } as Field])),
  ...Object.fromEntries(NAMES.map((k) => [k, { type: "TEXT", ok: (v) => typeof v === "string" && (v === HIDDEN || isName(v)) } as Field])),
  client_version: { type: "TEXT", ok: isVersion },
  ...Object.fromEntries(Object.entries(CHOICES).map(([k, list]) => [k, { type: "TEXT", ok: oneOf(list) } as Field])),
  ...Object.fromEntries(NUMBERS.map((k) => [k, { type: "INTEGER", ok: integer } as Field])),
};
export const COLUMNS = Object.keys(FIELDS);

// 직접 만든 서버가 계측 SDK(trace.ts)로 알리는 내부 단계. 이름과 시간, 성공 여부만 있다. 서버는 자기를 부른 세션을 모르므로 호출의 가명 ID만 싣는다.
export interface Step { step: string; project: string; call?: string | null; parent?: string | null; name: string; at: number; duration_ms: number; outcome: "success" | "error"; error_type?: string | null; missed?: number | null }
export const STEP_FIELDS: Record<string, Field> = {
  step: { type: "TEXT", required: true, ok: matches(/^i_[0-9a-f]{24}$/) }, project: FIELDS.project!, call: FIELDS.call!, parent: { type: "TEXT", ok: matches(/^i_[0-9a-f]{24}$/) },
  name: { type: "TEXT", required: true, ok: (v) => typeof v === "string" && (v === HIDDEN || isStepName(v)) }, at: FIELDS.at!, duration_ms: { type: "INTEGER", required: true, ok: (v) => integer(v) && (v as number) >= 0 },
  outcome: { type: "TEXT", required: true, ok: oneOf(["success", "error"]) }, error_type: { type: "TEXT", ok: FIELDS.tool!.ok }, missed: { type: "INTEGER", ok: (v) => integer(v) && (v as number) > 0 }, // missed: 너무 많아서 저장하지 않은 안쪽 단계의 수
};

// 정해진 필드만 옮겨 담아 새 객체를 만든다. 필수 값이 틀리면 버리고, 나머지는 틀린 값만 비운다.
function pick(input: unknown, fields: Record<string, Field>): Record<string, unknown> | null {
  if (typeof input !== "object" || input === null) return null;
  const from = input as Record<string, unknown>, out: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(fields)) {
    const v = from[name];
    if (v !== undefined && v !== null && field.ok(v)) out[name] = v;
    else if (field.required) return null;
  }
  return out;
}
export const parseEvent = (input: unknown) => pick(input, FIELDS) as unknown as CleanEvent | null;
export const parseStep = (input: unknown) => pick(input, STEP_FIELDS) as unknown as Step | null;
