// 사람이 읽는 숫자와 말. 웹 화면, loopscope report, EchoLoop 알림이 같은 말을 쓴다. 저장된 값은 영어 코드라서 여기서 우리말로 바꾼다.
import type { NotifyChoice, Usage } from "./api.ts";
import type { AlertRow, Rule } from "./detect.ts";
import type { Client } from "./events.ts";
import { tokens } from "./measure.ts";

export const count = (n: number) => n.toLocaleString("ko-KR");
const compact = new Intl.NumberFormat("ko-KR", { notation: "compact", maximumFractionDigits: 1 });
export const short = (n: number) => n < 10_000 ? count(n) : compact.format(n); // 자리가 좁은 곳: 1.2억, 345만

// 걸린 시간: 420ms, 12.4초, 3분 12초, 2시간 5분
export function span(ms: number): string {
  const v = Math.max(0, Math.round(ms));
  if (v < 1000) return `${v}ms`;
  if (v < 59_950) return `${(v / 1000).toFixed(1)}초`;
  const s = Math.round(v / 1000);
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)}분 ${s % 60}초` : `${s / 60}분`;
  const m = Math.round(s / 60);
  return m % 60 ? `${count(Math.floor(m / 60))}시간 ${m % 60}분` : `${count(m / 60)}시간`;
}

const format = (options: Intl.DateTimeFormatOptions) => { const f = new Intl.DateTimeFormat("ko-KR", { hourCycle: "h23", ...options }); return (ms: number) => f.format(ms); };
export const clock = format({ hour: "2-digit", minute: "2-digit" });
export const clockSeconds = format({ hour: "2-digit", minute: "2-digit", second: "2-digit" });
export const day = format({ month: "long", day: "numeric" });
export const weekday = format({ month: "long", day: "numeric", weekday: "short" });
export const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
export const when = (ms: number, now: number) => sameDay(ms, now) ? clock(ms) : `${day(ms)} ${clock(ms)}`; // 오늘이면 시각만

export const dollars = (micros: number) => { const digits = micros > 0 && micros < 10_000 ? 4 : 2; return `$${(micros / 1e6).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`; };
export const percent = (part: number, whole: number) => { const v = whole ? (part / whole) * 100 : 0; return `${v.toFixed(v > 0 && v < 10 ? 1 : 0)}%`; };
// 앞선 같은 길이의 기간과 견준 말. 앞에 쓴 것이 없으면 견줄 수 없다.
export function versus(now: Usage, before: Usage): string | null {
  const a = tokens(now)?.total ?? 0, b = tokens(before)?.total ?? 0, change = b ? Math.round((a / b - 1) * 100) : 0;
  return b === 0 ? null : change === 0 ? "비슷함" : change >= 200 ? `${(a / b).toFixed(1)}배` : `${count(Math.abs(change))}% ${change > 0 ? "많음" : "적음"}`;
}

type Words = Record<string, string>;
export const say = (words: Words, v: string | null, or = "") => v === null ? or : words[v] ?? v;

export const CLIENTS: Record<Client, string> = { codex: "Codex", claude: "Claude Code" };
export const toolName = (name: string | null) => name === null ? "이름을 모르는 도구" : name === "(가려짐)" ? "이름을 가린 도구" : name.replace(/^mcp__(.+?)__(.+)$/, "$1.$2");
export const command = (v: string) => say({ test: "테스트", build: "빌드", lint: "코드 검사", git: "Git", install: "설치", run: "실행", edit: "파일 수정", search: "검색", read: "읽기", network: "네트워크", other: "기타 명령" }, v);
export const errorType = (v: string | null) => say({
  exit_code: "명령이 0이 아닌 코드로 끝남", timeout: "제한 시간을 넘김", mcp_error: "MCP 도구가 오류로 답함", tool_error: "도구가 오류로 답함", rate_limit: "사용량 제한", authentication_failed: "인증 실패", oauth_org_not_allowed: "허용되지 않은 조직",
  account_on_hold: "계정이 보류됨", billing_error: "결제 문제", invalid_request: "잘못된 요청", model_not_found: "없는 모델", server_error: "서버 오류", max_output_tokens: "출력 한도를 넘김", cloud_credential_error: "클라우드 인증 오류", unknown: "알 수 없는 오류", other: "그 밖의 오류",
}, v);

// ── 이상 징후 ── 원문을 저장하지 않아 까닭은 모른다. 본 것만 적고, 되풀이한 호출도 의심이라고만 적는다.
export const RULE_NAMES: Record<Rule, string> = { failing: "연속 실패", repeating: "반복 호출 의심", turn_failed: "오류로 끝난 턴", waiting: "오래 기다림", silent: "신호 끊김", long_call: "오래 걸린 도구", long_turn: "긴 턴" };
// what: 무엇이(도구, MCP 서버, 셸 명령의 종류, 오류), how: 얼마나. 없으면 빈 문자열이다.
export function finding(a: Pick<AlertRow, "rule" | "name" | "command" | "count" | "started_at" | "ended_at">, now: number): { title: string; what: string; how: string } {
  const server = /^mcp__((?:(?!__).)+)$/.exec(a.name)?.[1], open = a.ended_at === null, long = `${span((a.ended_at ?? now) - a.started_at)}${open ? "째" : ""}`;
  return {
    title: RULE_NAMES[a.rule],
    what: a.rule === "turn_failed" ? errorType(a.name || "unknown") : a.name === "" ? "" : [server ? `${server} 서버` : toolName(a.name), a.command && command(a.command)].filter(Boolean).join(" "),
    how: a.rule === "turn_failed" ? "" : a.count === null ? long : `${a.rule === "repeating" ? "같은 입력 " : ""}${count(a.count)}번`,
  };
}
// 휴대폰 알림을 보내는 때
export const notifyWhen = (n: NotifyChoice): string[] => [
  n.findings && "이상 징후가 보일 때", n.done !== null && `${count(n.done)}분 넘게 걸린 작업이 끝났을 때`, n.tokens !== null && `오늘 토큰이 ${count(n.tokens)}개를 넘었을 때`,
  n.daily !== null && `매일 ${n.daily}에 하루 보고`, n.weekly !== null && `월요일마다 ${n.weekly}에 주간 보고`,
].filter((v) => v !== false);
export const findingLine = (a: Parameters<typeof finding>[0], now: number) => { const { title, what, how } = finding(a, now), rest = [what, how].filter(Boolean).join(" "); return rest ? `${title}: ${rest}` : title; };
export const place = (a: { alias: string; number: number; turn_number: number; agent: string | null }) => `${a.alias} S-${a.number} · ${a.agent === null ? "턴" : "하위 에이전트"} ${a.turn_number}`;
