// 규칙으로 이상 징후를 찾는다. 저장한 호출과 신호의 시각만 보는 순수 함수다.
// 원문을 저장하지 않으므로 까닭은 알 수 없다. 살펴볼 만한 모양만 가려내고, 무엇이 잘못됐다고 단정하지 않는다.
import type { CallRow, TurnRow } from "./derive.ts";

const MIN = 60_000;
// 실제 기록 사흘(턴 25개, 도구 호출 2,400건)에서 정했다. 연속 실패는 많아야 2번, 신호 사이의 간격은 하나만 빼고 모두 4분 이하였다.
export const LIMITS = { server_failures: 3, failures: 5, repeats: 5, long_call: 10 * MIN, waiting: 5 * MIN, silent: 10 * MIN, long_turn: 60 * MIN } as const;
// 오늘을 평소와 견주는 기준. 오늘을 뺀 앞선 13일이 평소다. 견줄 기록이 이보다 적으면 아무 말도 하지 않는다.
export const USUAL = { days: 14, slower: { today: 5, before: 20, times: 2, ms: 1_000 }, surge: { days: 5, times: 3 } } as const;

// failing: 같은 도구나 MCP 서버가 연달아 실패  repeating: 같은 입력을 연달아 되풀이  turn_failed: 턴이 오류로 끝남
// waiting: 사람의 승인이나 답을 오래 기다림  silent: 실행 중인 것도 없이 신호가 끊김  long_call: 도구 하나가 오래 실행됨  long_turn: 턴이 오래 이어짐
export const RULES = ["failing", "repeating", "turn_failed", "waiting", "silent", "long_call", "long_turn"] as const;
export type Rule = (typeof RULES)[number];

export interface AlertRow {
  rule: Rule;
  name: string; // 도구, MCP 서버(mcp__이름), 오류 종류. 없으면 빈 문자열
  command: string; // 셸 명령의 종류. 없으면 빈 문자열
  count: number | null; // 연달아 실패하거나 되풀이한 횟수
  call: string | null; // 들여다볼 호출
  started_at: number; at: number; ended_at: number | null; // at: 기준을 넘은 때. ended_at이 없으면 지금도 이어지고 있다
}

const HUMAN = /^(AskUserQuestion|ExitPlanMode|request_user_input)$|^mcp__echoloop__(ask|choose)$/; // 사람이 답할 때까지 끝나지 않는 도구
const PARENT = /^(Agent|Task)$/; // 하위 에이전트를 부른 호출. 그 안의 일이 따로 보인다

// signals: 이 턴에서 받은 신호의 시각
export function detect(turn: TurnRow, calls: readonly CallRow[], signals: readonly number[], now: number): AlertRow[] {
  const running = turn.outcome === "running", end = turn.ended_at ?? (running ? now : turn.last_at), found = new Map<string, AlertRow>();
  const begin = (c: CallRow) => c.started_at ?? c.ended_at ?? turn.started_at, finish = (c: CallRow) => c.ended_at ?? begin(c);
  // 한 턴에서 같은 것이 여러 번 걸리면 하나만 남긴다. 지금 이어지는 것이 먼저고, 그다음은 횟수가 많거나 긴 것이다.
  const size = (a: AlertRow) => a.ended_at === null ? Infinity : a.count ?? a.ended_at - a.started_at;
  const keep = (rule: Rule, c: Pick<CallRow, "name" | "command"> | null, a: Omit<AlertRow, "rule" | "name" | "command">) => {
    const row = { rule, name: c?.name ?? "", command: c?.command ?? "", ...a }, key = `${rule}\n${row.name}\n${row.command}`, was = found.get(key);
    if (!was || size(row) > size(was)) found.set(key, row);
  };
  const tools = calls.filter((c) => c.type === "tool").sort((a, b) => begin(a) - begin(b) || (a.key < b.key ? -1 : 1));

  // 하위 에이전트는 나란히 일하므로 에이전트마다 따로 본다.
  for (const list of Map.groupBy(tools, (c) => c.agent).values()) {
    // MCP는 서버째로 묶는다. 거절되거나 중단된 호출은 실패도 성공도 아니다.
    const subject = (c: CallRow) => ({ name: /^mcp__.+?(?=__)/.exec(c.name ?? "")?.[0] ?? c.name, command: c.command }), streaks = new Map<string, CallRow[]>();
    const close = (streak: CallRow[] | undefined, open: boolean) => {
      const what = streak && subject(streak[0]!), limit = what?.name?.startsWith("mcp__") ? LIMITS.server_failures : LIMITS.failures;
      if (streak && streak.length >= limit) keep("failing", what!, { count: streak.length, call: streak.at(-1)!.key, started_at: begin(streak[0]!), at: finish(streak[limit - 1]!), ended_at: open ? null : finish(streak.at(-1)!) });
    };
    for (const c of list) {
      const { name, command } = subject(c), key = `${name}\n${command}`;
      if (c.outcome === "error") streaks.set(key, [...streaks.get(key) ?? [], c]);
      else if (c.outcome === "success") { close(streaks.get(key), false); streaks.delete(key); }
    }
    for (const s of streaks.values()) close(s, running);

    // 같은 도구를 같은 입력으로 바로 이어 부르거나, 둘이나 셋을 번갈아 되풀이한 것. 입력은 저장하지 않지만 세션에서 몇 번째 같은 입력인지는 안다.
    const again = (a: CallRow, b: CallRow) => a.name !== null && a.name === b.name && a.command === b.command && a.repeat !== null && b.repeat === a.repeat + 1;
    for (let p = 1; p <= 3; p++) for (let i = p, run = 0; i <= list.length; i++) {
      if (i < list.length && again(list[i - p]!, list[i]!)) { run++; continue; }
      const times = Math.floor(run / p) + 1, first = i - run - p, last = list[i - 1]!;
      if (times >= LIMITS.repeats) keep("repeating", list[first]!, { count: times, call: last.key, started_at: begin(list[first]!), at: finish(list[first + p * LIMITS.repeats - 1]!), ended_at: running && i === list.length ? null : finish(last) });
      run = 0;
    }
  }

  // 오래 걸린 것. 끝나지 않았으면 지금까지 센다.
  const lasting = (rule: "waiting" | "long_call", c: CallRow, from: number, to: number | null) => { if ((to ?? now) - from >= LIMITS[rule]) keep(rule, c, { count: null, call: c.key, started_at: from, at: from + LIMITS[rule], ended_at: to }); };
  for (const c of tools) {
    const open = running && c.outcome === "running", asked = c.approval_at;
    if (c.background || c.started_at === null || (!open && c.ended_at === null)) continue;
    if (HUMAN.test(c.name ?? "")) lasting("waiting", c, c.started_at, open ? null : c.ended_at);
    else if (open && asked !== null && c.decision === null) lasting("waiting", c, asked, null);
    else {
      if (asked !== null && c.started_at > asked) lasting("waiting", c, asked, c.started_at); // 실행은 승인한 뒤에 시작한다
      if (!PARENT.test(c.name ?? "")) lasting("long_call", c, c.started_at, open ? null : c.ended_at);
    }
  }

  // 신호가 끊긴 구간. 그동안 실행 중인 호출이나 모델 요청이 있었으면 끊긴 것이 아니다.
  const tail = [end, end] as const, spans = [...signals.map((at) => [at, at] as const), ...calls.flatMap((c) => c.background || c.started_at === null ? [] : [[c.started_at, c.ended_at ?? (running && c.outcome === "running" ? now : c.started_at)] as const]), tail].sort((a, b) => a[0] - b[0]);
  let seen = turn.started_at;
  for (const span of spans) {
    const [a, b] = span; if (seen >= end) break;
    if (Math.min(a, end) - seen >= LIMITS.silent) keep("silent", null, { count: null, call: tools.findLast((c) => begin(c) <= seen)?.key ?? null, started_at: seen, at: seen + LIMITS.silent, ended_at: running && span === tail ? null : Math.min(a, end) });
    seen = Math.max(seen, b);
  }

  if (turn.outcome === "error") keep("turn_failed", { name: turn.error_type, command: null }, { count: null, call: null, started_at: end, at: end, ended_at: end });
  const last = turn.ended_at ?? turn.last_at; // 신호가 없는 동안은 일하고 있는지 알 수 없으므로 세지 않는다
  if (turn.agent === null && last - turn.started_at >= LIMITS.long_turn) keep("long_turn", null, { count: null, call: null, started_at: turn.started_at, at: turn.started_at + LIMITS.long_turn, ended_at: running ? null : last });
  return [...found.values()].sort((a, b) => a.at - b.at);
}
