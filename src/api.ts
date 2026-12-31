// 조회 응답의 형식. 웹 화면과 조회용 MCP가 같은 형식을 쓴다.
// 저장소에 없는 것(원문, 명령어, 인자, 폴더 경로, 원본 ID)은 응답에도 없다. 시각은 모두 UTC 밀리초다.
import type { AlertRow, Rule } from "./detect.ts";
import type { Client } from "./events.ts";

export interface Gap { started_at: number; ended_at: number; dropped: number } // 수집기가 꺼져 있던 구간과 버린 이벤트 수
export interface Usage { input_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; output_tokens: number | null; reasoning_tokens: number | null; cost_usd_micros: number | null }

export interface SessionHead {
  id: string; number: number; // 화면에는 S-번호로 보여 준다. 번호는 프로젝트마다 따로 매긴다
  project: string; alias: string; client: Client; version: string | null; surface: string | null;
  started_at: number; last_at: number; closed_at: number | null;
}
export interface TurnHead {
  id: string; number: number; // 하위 에이전트의 턴은 번호를 따로 센다
  agent: string | null; trigger: string | null; outcome: string; error_type: string | null; inferred: boolean;
  started_at: number; ended_at: number | null; last_at: number; tool_calls: number; tool_errors: number;
}
export interface SessionItem extends SessionHead { turns: number; tool_calls: number; tool_errors: number; latest: TurnHead | null }
export interface SessionPage { now: number; items: SessionItem[]; next: string | null }
export interface SessionDetail { now: number; session: SessionHead; usage: UsageSum; turns: TurnHead[] } // usage: 남아 있는 턴의 합

// 직접 만든 서버가 알려 준 내부 단계 하나. under는 바깥 단계의 ID다. 바깥 단계의 시간에는 안쪽 단계의 시간이 들어 있다
export interface StepItem { id: string; under: string | null; name: string; started_at: number; duration_ms: number; outcome: "success" | "error"; error_type: string | null }

export interface Call extends Usage {
  id: string; type: "tool" | "model"; name: string | null; agent: string | null;
  command: string | null; repeat: number | null; purpose: string | null; attempt: number | null;
  outcome: string; error_type: string | null; exit_code: number | null; status_code: number | null; evidence: string | null; conflict: boolean;
  decision: string | null; decided_by: string | null; approval_at: number | null; background: boolean;
  started_at: number | null; ended_at: number | null; duration_ms: number | null; ttft_ms: number | null; time_source: "otel" | "hook" | null;
  steps?: StepItem[]; // 이 호출을 받은 서버가 계측 SDK를 쓸 때만 있다. 시작한 순서다. 많으면 실패한 것과 오래 걸린 것만 싣는다
  more_steps?: number; // 싣지 않은 단계의 수
}
// 이 턴에서 한 번이라도 실패한 도구. 셸 명령은 종류별로 나눈다. last는 같은 도구의 마지막 호출이다.
export interface FailedTool { name: string | null; command: string | null; calls: number; errors: number; error_ms: number | null; last: { id: string; outcome: string } }
export const SHOWS = ["all", "tools", "errors"] as const;
export type Show = (typeof SHOWS)[number];
export interface TurnDetail {
  now: number; session: SessionHead;
  turn: TurnHead & Usage & { requests: number; requests_completed: number; requests_with_usage: number };
  range: { from: number; to: number }; // 시간축의 시작과 끝. 진행 중이면 끝은 지금이다
  time: { tools: number; models: number; errors: number }; // 겹친 구간을 한 번만 센 길이. 백그라운드 명령은 뺀다
  count: { all: number; tools: number; models: number; errors: number };
  unknown: { results: number; intervals: number; usage: number; hook_timed: number }; // 확인하지 못한 것의 수
  gaps: Gap[];
  failed_tools: FailedTool[]; // 실패가 많은 순서로 최대 10개
  failures: { id: string; at: number; offset: number }[]; // 지금 보기에서 실패한 호출의 위치
  alerts: AlertRow[]; // 이 턴에서 규칙에 걸린 것
  show: Show; offset: number; total: number; calls: Call[];
}

export interface ToolRow {
  client: Client; name: string | null; calls: number;
  success: number; error: number; denied: number; interrupted: number; unfinished: number; unknown: number; // unfinished: 실행 안 됨, 미완료, 실행 중
  folded: number; // 보존 기간이 지나 횟수와 실패만 남은 호출. 결과별 건수에는 실패만 더한다
  median_ms: number | null; p95_ms: number | null; total_ms: number | null; // p95_ms는 시간을 아는 호출이 적으면 비워 둔다
  longest: { ms: number; session: string; turn: string | null; call: string } | null;
}
export interface ToolStats {
  now: number; from: number; to: number; days: number; // 시작 포함, 끝 제외
  detail_from: number; // 이보다 앞의 기록은 횟수와 실패만 있다
  projects: { id: string; alias: string }[];
  rows: ToolRow[];
  buckets: { from: number; to: number; calls: number; errors: number }[]; // 하루를 볼 때는 시간별, 그보다 길면 날짜별
  steps: StepRow[]; // 직접 만든 서버의 내부 단계. 오래 걸린 순서다
  steps_missed: number; // 한 호출에서 너무 많이 생겨 저장하지 않은 단계의 수
  gaps: Gap[];
}
export interface StepRow { client: Client | null; tool: string | null; name: string; calls: number; errors: number; median_ms: number; total_ms: number; longest: { ms: number; session: string; turn: string | null; call: string } | null } // tool이 없으면 어느 호출인지 모르는 기록이다

// 모델 사용량의 합. measured가 completed보다 적으면 토큰은 일부만 더한 값이다
export interface UsageSum extends Usage { requests: number; completed: number; measured: number }
export interface TurnRef { session: string; number: number; project: string; alias: string; client: Client; turn: string; turn_number: number; agent: string | null } // 세션 밖에서 턴 하나를 가리킬 때
export interface UsageStats {
  now: number; from: number; to: number; days: number;
  total: UsageSum; asked: number; // asked: 사용자가 요청한 횟수
  models: (UsageSum & { client: Client; name: string | null })[]; projects: (UsageSum & { id: string; alias: string; asked: number })[]; // 토큰이 많은 순서
  buckets: (UsageSum & { from: number; to: number })[];
  heaviest: (UsageSum & TurnRef & { started_at: number })[]; // 이 기간에 시작한 턴 가운데 토큰을 많이 쓴 것
  // 바로 앞의 같은 길이와 견준 것. 그때 이미 기록하고 있던 프로젝트만 견주므로, 지금 쪽의 합도 따로 준다. 견줄 것이 없으면 null
  before: { from: number; to: number; projects: string[]; total: UsageSum; now: UsageSum } | null;
  limit?: number | null; // 휴대폰 알림에 정해 둔 하루 한도. 오늘 하루를 모든 프로젝트로 볼 때만 있다
  gaps: Gap[];
}

export interface Alert extends AlertRow, TurnRef {}
// 오늘을 그 앞 13일과 견주어 달라진 것. 하나의 턴에서는 보이지 않는다
export type Trend = { rule: "slower"; client: Client; name: string; calls: number; median_ms: number; usual_ms: number } | { rule: "token_surge"; tokens: number; usual: number; days: number };
export interface AlertPage { now: number; from: number; to: number; days: number; projects: { id: string; alias: string }[]; counts: Partial<Record<Rule, number>>; items: Alert[]; trends: Trend[]; gaps: Gap[] } // items는 가까운 순서로 일부만, counts는 전부 센 것

// 휴대폰 알림에서 고른 것. 고르지 않은 것은 null이다
export interface NotifyChoice {
  findings: boolean; // 이상 징후가 보일 때
  done: number | null; // 내 요청이 이만큼(분) 넘게 걸려 끝났을 때
  tokens: number | null; // 오늘 쓴 토큰이 이만큼을 넘었을 때
  daily: string | null; weekly: string | null; // 하루 보고와, 월요일마다 보내는 주간 보고의 시각. "21:00"
}
export interface Connection {
  now: number;
  collector: { version: string; started_at: number; sessions_open: number };
  clients: { client: Client; connected: boolean; hook_at: number | null; otel_at: number | null; latest: { ended_at: number; otel: boolean } | null }[];
  projects: { id: string; alias: string; recording: boolean; retention_days: number; sessions: number; requests: number; calls: number; errors: number; last_at: number | null }[];
  notify: (NotifyChoice & { on: boolean; sent_at: number | null; failed_at: number | null }) | null; // 휴대폰 알림. 켠 적이 없으면 null
  gaps: Gap[];
}
export interface Change { sessions: string[] | "all"; at: number } // 바뀐 세션과 저장한 시각
