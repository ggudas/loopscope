// 화면에만 쓰는 말. 명령과 알림도 함께 쓰는 말은 src/words.ts에, 조회용 MCP와 함께 쓰는 계산은 src/measure.ts에 있다.
import type { Call, TurnHead } from "../../src/api.ts";
import { clock, day, sameDay, say, toolName, when } from "../../src/words.ts";

export * from "../../src/words.ts";

// 시간축의 눈금: 0초, 0.5초, 30초, 1분 30초, 1시간 15분
export function mark(ms: number): string {
  if (ms < 0) return `-${mark(-ms)}`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))}초`;
  const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return [h && `${h}시간`, m && `${m}분`, !h && s % 60 && `${s % 60}초`].filter(Boolean).join(" ");
}

export const brief = (ms: number, now: number) => sameDay(ms, now) ? clock(ms) : day(ms); // 좁은 목록에서는 날짜만

export const outcome = (v: string) => say({ success: "성공", error: "실패", denied: "거절됨", interrupted: "중단됨", not_run: "실행 안 됨", unclosed: "끝을 모름", background: "끝을 모름", unknown: "결과 모름", running: "실행 중" }, v); // background: 뒤에서 돌게 띄웠고 끝났다는 알림은 아직 없다
export const turnOutcome = (v: string) => say({ running: "진행 중", completed: "응답 종료", error: "오류로 끝남", interrupted: "중단됨", unclosed: "끝을 모름" }, v);
export const purpose = (v: string | null) => say({ sampling: "", foreground_compaction: "대화 압축", auxiliary: "보조 요청", other: "기타 요청" }, v);
export const surface = (v: string | null) => say({ cli: "터미널", exec: "비대화형 실행", desktop: "데스크톱 앱", ide: "편집기", sdk: "SDK", other: "" }, v);
export const trigger = (v: string | null) => say({ user: "", agent: "하위 에이전트", hook: "훅이 이어서 시작함", background: "백그라운드 작업이 끝나 시작함", compact: "대화 압축", other: "입력 없이 시작함" }, v);
export const evidence = (v: string | null) => say({ PostToolUse: "실행이 끝났다는 신호", PostToolUseFailure: "실패했다는 신호", "otel.tool_result": "제품이 남긴 실행 결과", "task-notification": "백그라운드 작업이 끝났다는 알림", "hook.model": "요청이 끝났다는 신호", "otel.model": "제품이 남긴 요청 기록" }, v, "끝났다는 신호가 없음");
export function approval(c: Pick<Call, "decision" | "decided_by">): string | null {
  if (c.decision === null && c.decided_by === null) return null;
  const by = say({ config: "설정", hook: "훅", user: "사용자", user_permanent: "사용자(항상 허용)", user_temporary: "사용자(이번만)", user_abort: "사용자", user_reject: "사용자", other: "" }, c.decided_by), verdict = say({ accept: "승인", reject: "거절", cancelled: "취소", other: "" }, c.decision, "결정");
  return [verdict || "결정", by].filter(Boolean).join(" · ");
}

export const callName = (c: Pick<Call, "type" | "name" | "purpose">) => c.type === "tool" ? toolName(c.name) : "모델 요청";
export const turnLabel = (t: Pick<TurnHead, "agent" | "number">) => t.agent === null ? `턴 ${t.number}` : `하위 에이전트 ${t.number}`;
// 계기가 비어 있으면 시작을 보지 못한 턴이다(일하는 도중에 폴더를 등록함). 시작했다고 적지 않는다.
export const turnStart = (t: Pick<TurnHead, "started_at" | "trigger">, now: number) => `${when(t.started_at, now)}${t.trigger === null ? "부터 기록" : " 시작"}`;
