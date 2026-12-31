// 조회용 MCP 서버. Codex와 Claude Code가 대화마다 하나씩 띄우고, 그 대화를 연 폴더의 프로젝트 하나만 읽는다.
// 웹과 같은 조회 코드(query.ts)를 쓰므로 같은 범위를 물으면 같은 값이 나온다. 읽기만 하고 임의 SQL, 파일, 네트워크 기능은 없다.
// 대화마다 뜨는 프로세스라 빨리 뜨고 메모리를 적게 쓰도록 표준 라이브러리만 쓰고, 저장소는 물을 때만 열었다가 바로 닫는다.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { SHOWS, type Call, type ToolRow, type TurnHead, type UsageSum } from "./api.ts";
import { QUERY_SERVER, VERSION, homePath, isActive, paths, watchConfig, type Config, type Project } from "./config.ts";
import type { AlertRow } from "./detect.ts";
import type { Client } from "./events.ts";
import { pseudonymizer } from "./ids.ts";
import { addUsage, busy, callLength, failureRate, noUsage, tokens, turnLength, union, waited } from "./measure.ts";
import { findProject } from "./project.ts";
import type { Reader } from "./query.ts";

type Json = Record<string, unknown>;
interface Rule { type: "string" | "integer" | "boolean"; description: string; enum?: readonly string[]; minimum?: number; maximum?: number }
export interface Tool { name: string; title: string; description: string; inputSchema: { type: "object"; properties: Record<string, Rule>; additionalProperties: false }; annotations: Json }
class Refusal extends Error {} // 모델에게 문장으로 알릴 상황
class ProtocolError extends Error { readonly code: number; constructor(code: number, message: string) { super(message); this.code = code; } }

const SESSIONS = 20, CALLS = 50, TURN_TOOLS = 12, STAT_TOOLS = 30, SERVERS = 12, STEPS = 8, STAT_STEPS = 12, MODELS = 8, FINDINGS = 50, TURN_FINDINGS = 8, LISTED_DAYS = 31; // 한 번에 주는 최대 건수
const BYTES = 9_500; // 답 하나의 최대 크기. Codex는 모델 정보를 받지 못하면 10,000바이트가 넘는 답의 가운데를 잘라 낸다
const STALE_MS = 25_000; // 수집기는 10초마다 살아 있다고 적는다
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]; // 이보다 새로운 규격으로 물으면 두 제품 모두 이 방식으로 다시 묻는다
const LISTS = [...SHOWS, "none"] as const; // none: 호출 목록 없이 요약만
const PLACED = new Set(["list_sessions", "get_turn"]); // 묻고 있는 대화가 어느 것인지 알아야 하는 도구
const SORTS = ["calls", "errors", "total_ms", "median_ms", "p95_ms", "longest_ms"] as const;

// ── 모델이 읽는 설명 ──
const introduction = (alias: string) => `LoopScope has recorded how Claude Code and Codex worked in the project ${JSON.stringify(alias)}, the one this conversation was opened in. Use its read-only tools when the user asks about past or current agent work here: what just failed, why something took long, which tools or MCP servers were used most, how many tokens it took, how the two products compare.
For the work just done in this conversation call get_turn without arguments. For another one, list_sessions gives the session (S-42) and turn number to pass to get_turn. Over days, get_tool_stats totals the tools, get_token_usage the tokens and how they changed, and detect_anomalies lists what simple rules flagged, such as repeated calls, failures in a row or long waits.
Prompts, replies, commands, arguments, paths and error texts are never recorded. The records show what happened and how long it took, not why: say so instead of guessing, and pass on what the notes say about missing data. Other projects cannot be read from here; the user can see them with "loopscope open".`;

const CLIENT: Rule = { type: "string", enum: ["claude", "codex"], description: "Only this product: claude is Claude Code, codex is Codex." };
const SESSION = "Session number as list_sessions shows it, like S-42.";
const define = (name: string, title: string, description: string, properties: Record<string, Rule>): Tool => ({
  name, title, description, inputSchema: { type: "object", properties, additionalProperties: false },
  annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});
export const TOOLS: Tool[] = [
  define("list_sessions", "최근 세션 목록", "Recent agent sessions in this project, most recently active first, each with its latest turn. A turn is one request and the work that followed it. trigger appears only when something other than a user message started the turn, such as background = a background command finished, other = the product started it without user input, for example on a schedule, or unseen = recording began midway. this_conversation marks the session that is asking, current_turn the turn that is asking. With session, lists the turns of that session instead, newest first.", {
    client: CLIENT, days: { type: "integer", minimum: 1, maximum: 400, description: "Only sessions active in the last N days. Today counts as 1." },
    session: { type: "string", description: `${SESSION} Lists its turns.` }, cursor: { type: "string", description: "next_cursor of the previous answer, to get older entries." },
  }),
  define("get_turn", "턴 자세히 보기", "One turn in detail: its length, time spent in tools and in model requests, failures, tokens, a summary per tool and per model, and its calls in order. Overlapping work is counted once, and tool time and model time can overlap each other, so do not add them up. All times are milliseconds; start_ms counts from the start of the turn. Outcomes: completed = the agent finished replying, which does not prove the task succeeded; unknown = no signal said whether it worked; unclosed = its end was never seen; not_run = requested but never ran; background = started in the background, end not reported. evidence names the signal behind a result other than success. command is the kind of shell command (test, build, git ...); the command line itself is not recorded. same_input: 3 means the third call in the session with the same tool and exactly the same input; same_input_again counts such repeats and is left out when none were seen. purpose auxiliary = a request the product sent on its own, such as naming the conversation. tokens.total includes cached tokens. estimated_cost_usd is Claude Code's own estimate, not a bill. flagged = what the rules of detect_anomalies found in this turn, n being the call to look at. server_steps = steps inside the call, reported by an MCP server that uses LoopScope's trace(); inside names the outer step, whose time includes them.", {
    session: { type: "string", description: `${SESSION} Default: this conversation.` },
    turn: { type: "integer", minimum: 1, maximum: 1e6, description: "Turn number. Default: the latest turn, or in this conversation the one before the turn that is asking." },
    subagent: { type: "boolean", description: "Set to true when turn is a subagent_turn number." },
    show: { type: "string", enum: LISTS, description: "Which calls to list: all (default), tools, errors, or none for just the summaries." },
    from: { type: "integer", minimum: 1, maximum: 1e6, description: `List only calls, from this number n on. Default: the last ${CALLS}, or fewer when the answer gets long; not_listed counts the calls left out.` },
  }),
  define("get_tool_stats", "도구 통계", "Calls, failures and times per tool in this project over the last days, with totals per product and per MCP server. failure_rate leaves out calls that were denied, interrupted, unfinished or of unknown result. Times leave out background commands, and total_ms adds up calls that ran in parallel. p95_ms = 95% of the calls took this long or less; it is left out below 20 timed calls. counts_only calls are older than the kept details, so only their number and failures are known. server_steps = steps inside the calls, reported by MCP servers that use LoopScope's trace(); steps can contain each other, so do not add them up.", {
    days: { type: "integer", minimum: 1, maximum: 400, description: "The last N days. Today counts as 1. Default 7." }, client: CLIENT,
    sort_by: { type: "string", enum: SORTS, description: `Order of the tools; up to ${STAT_TOOLS} are listed and other_tools sums the rest. Default calls.` },
  }),
  define("get_token_usage", "토큰 사용량", `Tokens, model requests and estimated cost in this project over the last days: in total, per model, per day, and the turns that used most. total includes cached tokens, usually the largest part. estimated_cost_usd is Claude Code's own estimate, not a bill or a subscription price; Codex reports no cost, so a total covers Claude Code only. previous_period is the same length of time just before, up to the same time of day; it is left out when recording began later than that. For more than ${LISTED_DAYS} days per_month replaces per_day: ask for 60 days or more to compare months, and mind days, the number of days counted in each.`, {
    days: { type: "integer", minimum: 1, maximum: 400, description: "The last N days. Today counts as 1. Default 7." }, client: CLIENT,
  }),
  define("detect_anomalies", "이상 징후 찾기", "Work patterns in this project that simple rules flagged over the last days, newest first. They are hints to look into, not proof of a problem. failing = the same MCP server failed 3 times in a row, or another tool 5 times; repeating = the same call with exactly the same input 5 times or more in a row, or 2-3 calls in rotation; waiting = 5 minutes or more until the user approved or answered; silent = no signal for 10 minutes or more though nothing was running; long_call = one call took 10 minutes or more; long_turn = 60 minutes or more; turn_failed = the turn ended in an error. count is the number of failures or repeats. unlike_usual compares today with the 13 days before. Pass session and turn to get_turn for the details.", {
    days: { type: "integer", minimum: 1, maximum: 400, description: "The last N days. Today counts as 1. Default 7." }, client: CLIENT,
  }),
];

// ── 답을 만드는 부분 ──
// 사용자 시간대의 시각. 날짜를 잘못 옮기지 않도록 시차를 붙인다.
const two = (n: number) => String(n).padStart(2, "0");
export function clock(ms: number): string {
  const d = new Date(ms), z = -d.getTimezoneOffset(), away = Math.abs(z);
  return `${date(ms)}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}${z < 0 ? "-" : "+"}${two(Math.floor(away / 60))}:${two(away % 60)}`;
}
const date = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
// 모르는 값과 해당 없는 표시는 싣지 않는다. 0은 뜻이 있으므로 남긴다.
const compact = (o: Json): Json => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== false));
const some = (n: number) => n > 0 ? n : null; // 0이면 적지 않을 값
// 사람도 읽을 수 있게 항목마다, 목록은 한 건마다 줄을 바꾼 JSON
const render = (o: Json) => `{\n${Object.entries(o).map(([k, v]) => `${JSON.stringify(k)}: ${Array.isArray(v) && v.length ? `[\n${v.map((x) => JSON.stringify(x)).join(",\n")}\n]` : JSON.stringify(v)}`).join(",\n")}\n}`;

interface Ask { reader: Reader; project: Project; config: Config; at: number; isAlive: boolean; here: { session: string; turn: TurnHead | undefined } | null } // here: 지금 묻고 있는 세션과 턴
type Answer = Json & { notes: (string | false)[]; fill?: (room: number) => Json }; // fill: 다른 항목을 다 적고 남은 바이트에 맞춰 긴 목록을 채운다
const bytes = (text: string) => Buffer.byteLength(text);
const fit = (list: Json[], room: number) => { let n = 0; while (n < list.length && (room -= bytes(JSON.stringify(list[n])) + 2) >= 0) n++; return list.slice(0, n); };

const numbered = (t: Pick<TurnHead, "agent" | "number">) => ({ [t.agent === null ? "turn" : "subagent_turn"]: t.number });
const turnItem = (t: TurnHead, now: number) => compact({
  ...numbered(t), outcome: t.outcome, error_type: t.error_type, trigger: t.trigger === "user" ? null : t.trigger ?? "unseen", started_at: clock(t.started_at), duration_ms: turnLength(t, now), tool_calls: t.tool_calls, tool_errors: t.tool_errors,
});
const dollars = (micros: number | null) => micros === null ? null : micros / 1e6;
const tokenItem = (u: UsageSum | Omit<UsageSum, "requests" | "completed" | "measured">) => { const t = tokens(u); return t && compact({ total: t.total, input: u.input_tokens, cache_read: u.cache_read_tokens, cache_write: u.cache_write_tokens, output: u.output_tokens, reasoning: u.reasoning_tokens, estimated_cost_usd: dollars(u.cost_usd_micros) }); };
// 연속 실패는 MCP 서버째로 묶는다
const flagItem = ({ rule, name, command, count }: AlertRow): Json => ({ rule, [rule === "turn_failed" ? "error_type" : rule === "failing" && name.startsWith("mcp__") ? "server" : "tool"]: (rule === "failing" ? name.replace(/^mcp__/, "") : name) || null, command: command || null, count });
const asker = ({ here }: Ask, session: string): Json => here?.session === session ? { this_conversation: true, current_turn: here.turn?.agent === null ? here.turn.number : null } : {};
// 다른 프로젝트의 것이든, 형식이 틀렸든, 정말 없든 똑같이 답한다.
function sessionKey({ reader, project }: Ask, name: unknown): string {
  const number = /^\s*(?:s-?)?(\d{1,9})\s*$/i.exec(String(name))?.[1], key = number === undefined ? null : reader.numbered(project.id, Number(number));
  if (key === null) throw new Refusal("이 프로젝트에 없는 세션입니다. list_sessions로 세션 번호를 확인하세요.");
  return key;
}
const badCursor = () => new Refusal("cursor에는 바로 앞 답의 next_cursor를 그대로 넣으세요.");

function listSessions(args: Json, ask: Ask): Answer {
  const { reader, project, at } = ask, scope = [project.id], cursor = args.cursor as string | undefined;
  if (args.session !== undefined) {
    const { session: s, turns } = reader.session(scope, sessionKey(ask, args.session))!, end = cursor === undefined ? turns.length : /^\d{1,9}$/.test(cursor) ? Number(cursor) : NaN, start = Math.max(0, end - SESSIONS);
    if (!(end <= turns.length)) throw badCursor();
    return { session: `S-${s.number}`, client: s.client, ...asker(ask, s.id), turns: turns.slice(start, end).reverse().map((t) => turnItem(t, at)), next_cursor: start > 0 ? String(start) : null, notes: [] };
  }
  if (cursor !== undefined && !/^\d{1,16}:s_[0-9a-f]{16}$/.test(cursor)) throw badCursor();
  const { items, next } = reader.sessions(scope, { client: args.client as Client | undefined, days: args.days as number | undefined, before: cursor, limit: SESSIONS });
  return {
    sessions: items.map((s) => compact({
      session: `S-${s.number}`, client: s.client, surface: s.surface, ...asker(ask, s.id), started_at: clock(s.started_at), last_active_at: clock(s.last_at),
      turns: s.turns, tool_calls: s.tool_calls, tool_errors: s.tool_errors, latest_turn: s.latest && turnItem(s.latest, at),
    })),
    next_cursor: next, notes: [],
  };
}

const UNNAMED = "(unknown)";
const timed = (calls: Call[], now: number) => calls.some((c) => !c.background && c.started_at !== null && (c.ended_at !== null || c.outcome === "running")) ? busy(calls, now) : null; // 구간을 하나도 모르면 0이 아니라 모름이다
type Numbered = { c: Call; n: number };
// 이름별로 묶은 줄. 셸 명령은 종류별로, 모델 요청은 용도별로 나눈다. 시간이 오래 걸린 순서다.
function summary(calls: Numbered[], now: number) {
  const length = ({ c }: Numbered) => c.background ? -1 : callLength(c, now) ?? -1;
  return [...Map.groupBy(calls, ({ c }) => `${c.name ?? ""}\n${c.command ?? ""}\n${c.purpose ?? ""}`).values()].map((list) => {
    const all = list.map(({ c }) => c), { type, name, command, purpose } = all[0]!, failed = all.filter((c) => c.outcome === "error"), longest = list.reduce((a, b) => length(b) > length(a) ? b : a);
    const time_ms = timed(all, now), row = { errors: failed.length, time_ms, error_ms: timed(failed, now), longest: length(longest) >= 0 ? { n: longest.n, ms: length(longest) } : null };
    return { failed: failed.length > 0, time: time_ms ?? -1, item: compact(type === "tool"
      ? { tool: name ?? UNNAMED, command, calls: all.length, ...row, same_input_again: some(all.filter((c) => (c.repeat ?? 1) > 1).length), last_outcome: failed.length ? all.at(-1)!.outcome : null }
      : { model: name ?? UNNAMED, purpose: usual(purpose), requests: all.length, ...row }) };
  }).sort((a, b) => b.time - a.time);
}
// 서버가 알려 준 내부 단계. 많으면 실패한 것과 오래 걸린 것을 남기고 시작한 순서로 적는다.
function stepItems({ steps, more_steps = 0 }: Call, origin: number): Json {
  if (!steps) return {};
  const kept = new Set([...steps].sort((a, b) => Number(b.outcome === "error") - Number(a.outcome === "error") || b.duration_ms - a.duration_ms).slice(0, STEPS)), names = new Map(steps.map((s) => [s.id, s.name]));
  return { server_steps: steps.filter((s) => kept.has(s)).map((s) => compact({ step: s.name, inside: s.under && names.get(s.under), start_ms: s.started_at - origin, duration_ms: s.duration_ms, outcome: s.outcome === "success" ? null : s.outcome, error_type: s.error_type })), more_steps: some(steps.length - kept.size + more_steps) };
}
const usual = (purpose: string | null) => purpose === "sampling" ? null : purpose; // 보통의 요청이면 적지 않는다
function callItem({ c, n }: Numbered, origin: number, now: number, isOwn: boolean): Json {
  const from = (at: number | null) => at === null ? null : at - origin, wait = waited(c), tool = c.type === "tool", by = c.decided_by, isNotable = c.decision !== null && (c.decision !== "accept" || !!by?.startsWith("user"));
  return compact({
    n, [tool ? "tool" : "model"]: c.name ?? UNNAMED, command: c.command, subagent: !isOwn && c.agent !== null, start_ms: from(c.started_at), end_ms: c.started_at === null || c.duration_ms === null ? from(c.ended_at) : null, duration_ms: callLength(c, now),
    outcome: c.outcome, error_type: c.error_type, exit_code: c.exit_code, status_code: c.status_code, evidence: tool && c.outcome !== "success" ? c.evidence : null, signals_disagree: c.conflict, background: c.background, same_input: (c.repeat ?? 1) > 1 ? c.repeat : null,
    ...(isNotable && { decision: c.decision, decided_by: by }), approval_wait_ms: wait && wait[1] - wait[0], time_source: tool && c.time_source === "hook" ? "hook" : null,
    purpose: usual(c.purpose), attempt: (c.attempt ?? 1) > 1 ? c.attempt : null, ttft_ms: c.ttft_ms, input: c.input_tokens, cache_read: c.cache_read_tokens, output: c.output_tokens, ...stepItems(c, origin),
  });
}

function showTurn(args: Json, ask: Ask): Answer {
  const { reader, project, at, here, config, isAlive } = ask, scope = [project.id], key = args.session === undefined ? here?.session : sessionKey(ask, args.session);
  if (key === undefined) throw new Refusal("지금 대화를 기록에서 찾지 못했습니다. list_sessions로 세션 번호를 확인해 session에 넣으세요.");
  const { session: s, turns: all } = reader.session(scope, key)!, isSub = args.subagent === true, turns = all.filter((t) => (t.agent !== null) === isSub), now = here?.session === key ? here.turn : undefined;
  if (args.session === undefined && args.turn === undefined && !isSub && now?.number === 1) throw new Refusal("이 대화에는 앞선 턴이 없습니다. 다른 대화에서 한 작업이면 list_sessions로 찾으세요.");
  const number = args.turn as number | undefined ?? (!isSub && now?.agent === null && now.number > 1 ? now.number - 1 : undefined), found = number === undefined ? turns.at(-1) : turns.find((t) => t.number === number);
  if (!found) throw new Refusal(turns.length ? `없는 턴입니다. 이 세션의 ${isSub ? "하위 에이전트 " : ""}턴은 1부터 ${turns.length}까지입니다.` : isSub ? "이 세션에는 따로 기록한 하위 에이전트의 턴이 없습니다." : "이 세션에는 아직 턴이 없습니다.");
  const d = reader.turn(scope, key, found.id, { offset: 0, limit: 1e9 })!, { turn: t, time, count, unknown: u, gaps } = d;
  const calls = d.calls.map((c, i): Numbered => ({ c, n: i + 1 })), order = new Map(calls.map(({ c, n }) => [c.id, n])), show = (args.show ?? "all") as (typeof LISTS)[number], matching = calls.filter(({ c }) => show === "all" || (show === "tools" ? c.type === "tool" : c.outcome === "error"));
  const from = args.from as number | undefined, start = from === undefined ? 0 : matching.filter(({ n }) => n < from).length;
  const fill = show === "none" ? undefined : (room: number) => { // 번호를 주면 거기서부터, 아니면 마지막 호출에서 거슬러 올라가며 채운다
    const page = (from === undefined ? matching.slice(-CALLS).reverse() : matching.slice(start, start + CALLS)).map((x) => callItem(x, t.started_at, at, t.agent !== null)), listed = fit(page, room - 60);
    if (from === undefined) listed.reverse();
    const earlier = from === undefined ? matching.length - listed.length : start, later = matching.length - earlier - listed.length;
    return { calls: listed, not_listed: earlier || later ? compact({ earlier: some(earlier), later: some(later) }) : null };
  };
  const tools = summary(calls.filter(({ c }) => c.type === "tool"), at), kept = tools.filter((r, i) => i < TURN_TOOLS || r.failed).slice(0, 2 * TURN_TOOLS), waits = calls.flatMap(({ c }) => { const w = waited(c); return w ? [w] : []; }), { tool_calls: _calls, tool_errors: _errors, ...head } = turnItem(t, at); // 도구 횟수는 totals에 적는다
  return {
    session: `S-${s.number}`, client: s.client, ...(here?.session === key && { this_conversation: true }), turns_in_session: all.filter((x) => x.agent === null).length, ...head, ...(now?.id === t.id && { is_current_turn: true }),
    totals: compact({ tool_calls: count.tools, tool_errors: t.tool_errors, tool_ms: time.tools, tool_error_ms: t.tool_errors ? time.errors : null, model_requests: count.models, model_errors: some(count.errors - t.tool_errors), model_ms: time.models, approval_wait_ms: some(union(waits)) }),
    tokens: tokenItem(t),
    flagged: d.alerts.length ? d.alerts.slice(0, TURN_FINDINGS).map((a) => compact({ ...flagItem(a), start_ms: a.started_at - t.started_at, duration_ms: (a.ended_at ?? at) - a.started_at, ongoing: a.ended_at === null, n: a.call && order.get(a.call) })) : null, more_flagged: some(d.alerts.length - TURN_FINDINGS),
    unconfirmed: Object.values(u).some((n) => n > 0) ? compact({ results: some(u.results), intervals: some(u.intervals), usage: some(u.usage), hook_timed: some(u.hook_timed) }) : null,
    ...(from === undefined && { tools: kept.map((r) => r.item), more_tools: some(tools.length - kept.length), models: summary(calls.filter(({ c }) => c.type === "model"), at).map((r) => r.item) }),
    show: show === "all" ? null : show, calls: show === "none" ? null : [], not_listed: null,
    web: isAlive ? `http://127.0.0.1:${config.port}/#/sessions/${key}/${t.id}` : null, ...(fill && { fill }),
    notes: [
      t.trigger === null && "이 턴은 시작을 보지 못하고 도중부터 기록했습니다.",
      gaps.length > 0 && `이 턴 중에 수집기가 꺼져 있던 구간이 ${gaps.length}번 있습니다. 도구 기록은 나중에 채워질 수 있지만 그동안의 토큰은 빠집니다.`,
      u.results > 0 && `도구 ${u.results}건은 성공했는지 실패했는지 알려 주는 신호가 오지 않았습니다.`,
      u.intervals > 0 && `${u.intervals}건은 시작이나 끝을 확인하지 못해 시간 합계에서 뺐습니다.`,
      u.usage > 0 && `완료된 모델 요청 ${t.requests_completed}건 중 ${u.usage}건은 토큰을 받지 못해, 토큰은 일부만 더한 값입니다.`,
      u.hook_timed > 0 && `도구 ${u.hook_timed}건은 시작과 종료 신호가 온 시각으로 재서, 승인을 기다린 시간이 섞였을 수 있습니다.`,
      t.inferred && "종료 신호가 없어, 마지막 모델 요청이 실패한 것을 보고 오류로 끝났다고 판단했습니다.",
      calls.some(({ c }) => c.background) && "백그라운드로 돌린 명령은 시간 합계에 넣지 않았습니다.",
      d.alerts.length > 0 && FLAGGED,
      count.errors > 0 && "오류 원문과 입력 내용은 저장하지 않으므로, 실패한 까닭은 이 기록으로 알 수 없습니다.",
    ],
  };
}

const FLAGGED = "flagged는 규칙에 걸린 모양입니다. 원문을 저장하지 않으므로 정말 문제였는지와 그 까닭은 이 기록으로 알 수 없습니다.";
const BEFORE = "요청한 기간의 앞부분은 기록을 시작하기 전입니다. 그때의 작업은 0건이 아니라 알 수 없는 것입니다.";
const missed = (gaps: unknown[]) => gaps.length > 0 && `이 기간에 수집기가 꺼져 있던 구간이 ${gaps.length === 20 ? "20번 이상" : `${gaps.length}번`} 있어서 실제보다 적을 수 있습니다.`;

function toolStats(args: Json, { reader, project }: Ask): Answer {
  const scope = [project.id], days = args.days as number | undefined ?? 7, client = args.client as Client | undefined, sort = (args.sort_by ?? "calls") as (typeof SORTS)[number], d = reader.tools(scope, { client, days });
  const value = (r: ToolRow) => ({ calls: r.calls, errors: r.error, total_ms: r.total_ms, median_ms: r.median_ms, p95_ms: r.p95_ms, longest_ms: r.longest && r.longest.ms })[sort] ?? -1;
  const rows = [...d.rows].sort((a, b) => value(b) - value(a) || b.calls - a.calls);
  const sum = (list: ToolRow[]) => ({ calls: list.reduce((a, r) => a + r.calls, 0), errors: list.reduce((a, r) => a + r.error, 0) });
  const grouped = (label: string, name: (r: ToolRow) => string | undefined) => [...Map.groupBy(rows.filter((r) => name(r) !== undefined), (r) => name(r)!)].map(([key, list]) => ({ [label]: key, ...sum(list), ...(list.some((r) => r.total_ms !== null) && { total_ms: list.reduce((a, r) => a + (r.total_ms ?? 0), 0) }) })).sort((a, b) => b.calls - a.calls);
  const sessions = new Map<string, ReturnType<Reader["session"]>>();
  const place = (session: string, turn: string | null) => { // 가장 긴 호출이 있던 세션과 턴의 번호
    if (!sessions.has(session)) sessions.set(session, reader.session(scope, session));
    const s = sessions.get(session)!, t = s.turns.find((x) => x.id === turn); return { session: `S-${s.session.number}`, ...(t && numbered(t)) };
  };
  const steps = d.steps.slice(0, STAT_STEPS).map((r) => compact({ tool: r.tool, unlinked: r.tool === null, client: client || r.client === null ? null : r.client, step: r.name, calls: r.calls, errors: some(r.errors), median_ms: r.median_ms, total_ms: r.total_ms, longest: r.longest && { ms: r.longest.ms, ...place(r.longest.session, r.longest.turn) } })), loose = d.steps.reduce((n, r) => n + (r.tool === null ? r.calls : 0), 0);
  const folded = rows.some((r) => r.folded > 0), clients = grouped("client", (r) => r.client), servers = grouped("server", (r) => /^mcp__(.+?)__/.exec(r.name ?? "")?.[1]);
  const fill = (room: number) => {
    const tools = fit(rows.slice(0, STAT_TOOLS).map((r) => { const rate = failureRate(r); return compact({
      tool: r.name ?? UNNAMED, client: client ? null : r.client, calls: r.calls, errors: r.error, failure_rate: rate === null ? null : Number(rate.toFixed(4)), denied: some(r.denied), interrupted: some(r.interrupted), unfinished: some(r.unfinished), unknown: some(r.unknown), counts_only: some(r.folded),
      median_ms: r.median_ms, p95_ms: r.p95_ms, total_ms: r.total_ms, longest: r.longest && { ms: r.longest.ms, ...place(r.longest.session, r.longest.turn) },
    }); }), room - 80), rest = rows.slice(tools.length);
    return { tools, other_tools: rest.length ? { tools: rest.length, ...sum(rest) } : null };
  };
  return {
    days, from: clock(d.from), client: client ?? null, total: sum(rows), by_client: clients.length > 1 ? clients : null, mcp_servers: servers.length ? servers.slice(0, SERVERS) : null, more_servers: some(servers.length - SERVERS), server_steps: steps.length ? steps : null, more_steps: some(d.steps.length - STAT_STEPS), tools: [], other_tools: null,
    per_day: days > 1 && days <= LISTED_DAYS && rows.length ? d.buckets.filter((b) => b.calls > 0).map((b) => ({ date: date(b.from), calls: b.calls, errors: b.errors })) : null, fill,
    notes: [
      d.from < project.created_at && BEFORE,
      loose > 0 && `서버가 알려 준 내부 단계 ${loose}건은 어느 호출에서 실행된 것인지 확인하지 못해 unlinked로 따로 적었습니다.`,
      d.steps_missed > 0 && `한 호출에서 너무 많이 생긴 내부 단계 ${d.steps_missed}건은 저장하지 않아 횟수에서 빠졌습니다.`,
      folded && "보존 기간이 지난 날은 횟수와 실패만 남아 있어서, 시간은 그 뒤의 기록으로만 계산했습니다.",
      missed(d.gaps),
    ],
  };
}

function tokenUsage(args: Json, { reader, project }: Ask): Answer {
  const days = args.days as number | undefined ?? 7, client = args.client as Client | undefined, d = reader.usage([project.id], { client, days });
  const item = (u: UsageSum) => ({ ...tokenItem(u), model_requests: u.requests, without_usage: some(u.completed - u.measured) }), brief = (u: UsageSum) => ({ tokens: tokens(u)?.total ?? null, estimated_cost_usd: dollars(u.cost_usd_micros), model_requests: u.requests, without_usage: some(u.completed - u.measured) });
  const active = d.buckets.filter((b) => b.requests > 0), first = Math.max(d.from, project.created_at), was = d.before && tokens(d.before.total)?.total, is = d.before && tokens(d.before.now)?.total;
  const months = days <= LISTED_DAYS ? null : [...Map.groupBy(d.buckets.filter((b) => b.to > first), (b) => date(b.from).slice(0, 7))].map(([month, list]) => compact({ month, days: list.length, ...brief(list.reduce<UsageSum>(addUsage, noUsage())) }));
  const fill = (room: number) => ({ heaviest_turns: fit(d.heaviest.map((t) => compact({ session: `S-${t.number}`, [t.agent === null ? "turn" : "subagent_turn"]: t.turn_number, client: client ? null : t.client, started_at: clock(t.started_at), ...brief(t) })), room - 40) });
  return {
    days, from: clock(d.from), client: client ?? null, total: compact({ ...item(d.total), user_requests: d.asked }), by_model: d.models.slice(0, MODELS).map((m) => compact({ client: client ? null : m.client, model: m.name ?? UNNAMED, ...item(m) })), more_models: some(d.models.length - MODELS),
    previous_period: d.before && compact({ from: clock(d.before.from), to: clock(d.before.to), ...brief(d.before.total), tokens_change: was && is ? Number((is / was - 1).toFixed(4)) : null }),
    per_day: days > 1 && days <= LISTED_DAYS && active.length ? active.map((b) => compact({ date: date(b.from), ...brief(b) })) : null, per_month: months, heaviest_turns: [], fill: d.heaviest.length ? fill : () => ({ heaviest_turns: null }),
    notes: [
      d.total.requests === 0 && "이 기간에는 모델 요청 기록이 없습니다.",
      d.from < project.created_at && BEFORE,
      d.before === null && "바로 앞의 같은 길이는 기록을 시작하기 전이 섞여 있어 견주지 않았습니다.",
      d.total.measured < d.total.completed && `완료된 모델 요청 ${d.total.completed}건 중 ${d.total.completed - d.total.measured}건은 토큰을 받지 못해, 토큰은 일부만 더한 값입니다.`,
      d.total.cost_usd_micros !== null && d.models.some((m) => m.client === "codex") && "비용은 Claude Code의 것만 더했습니다. Codex는 비용을 알려 주지 않습니다.",
      missed(d.gaps),
    ],
  };
}

function anomalies(args: Json, { reader, project, at }: Ask): Answer {
  const days = args.days as number | undefined ?? 7, client = args.client as Client | undefined, d = reader.alerts([project.id], { client, days, limit: FINDINGS }), found = Object.values(d.counts).reduce((a, b) => a + b, 0);
  const fill = (room: number) => {
    const flagged = fit(d.items.map((a) => compact({ ...flagItem(a), client: client ? null : a.client, session: `S-${a.number}`, [a.agent === null ? "turn" : "subagent_turn"]: a.turn_number, started_at: clock(a.started_at), duration_ms: (a.ended_at ?? at) - a.started_at, ongoing: a.ended_at === null })), room - 40);
    return { flagged, not_listed: some(found - flagged.length) };
  };
  return {
    days, from: clock(d.from), client: client ?? null, found, by_rule: found ? d.counts : null, flagged: found ? [] : null, not_listed: null,
    unlike_usual: d.trends.length ? d.trends.map((t) => t.rule === "slower" ? compact({ rule: t.rule, client: client ? null : t.client, tool: t.name, calls: t.calls, median_ms: t.median_ms, usual_median_ms: t.usual_ms }) : { rule: t.rule, tokens: t.tokens, usual_tokens: t.usual, compared_days: t.days }) : null, ...(found && { fill }),
    notes: [
      !found && !d.trends.length ? "이 기간에 규칙에 걸린 것이 없습니다." : found > 0 && FLAGGED,
      d.from < project.created_at ? BEFORE : days > project.retention_days && `세부 기록은 ${project.retention_days}일만 남기므로 그보다 앞은 찾지 못합니다.`,
      missed(d.gaps),
    ],
  };
}
const HANDLERS: Record<string, (args: Json, ask: Ask) => Answer> = { list_sessions: listSessions, get_turn: showTurn, get_tool_stats: toolStats, get_token_usage: tokenUsage, detect_anomalies: anomalies };

// 모델이 넣은 인자를 도구의 설명과 맞춰 본다. 모르는 인자를 못 본 체하면, 다른 프로젝트를 물은 것에 이 프로젝트의 값으로 답하게 된다.
function checked({ name, inputSchema: { properties } }: Tool, input: unknown): Json {
  if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) throw new Refusal("인자는 이름과 값의 묶음이어야 합니다.");
  const out: Json = {};
  for (const [k, given] of Object.entries((input ?? {}) as Json)) {
    const rule = Object.hasOwn(properties, k) ? properties[k]! : null;
    if (!rule) throw new Refusal(`${name}에 없는 인자가 있습니다. 쓸 수 있는 인자는 ${Object.keys(properties).join(", ")}입니다. 프로젝트는 고를 수 없고, 이 대화를 연 폴더의 것만 읽습니다.`);
    if (given === undefined || given === null || given === "") continue; // 쓰지 않을 인자를 빈 값으로 채워 보내는 모델이 있다
    const v = rule.type === "integer" && /^\d{1,9}$/.test(String(given)) ? Number(given) : rule.type === "boolean" && /^(true|false)$/.test(String(given)) ? String(given) === "true" : rule.type === "string" && typeof given === "number" ? String(given) : given; // 숫자나 참거짓을 문자열로 보내도 받는다
    if (rule.enum ? !rule.enum.includes(v as string) : rule.type === "integer" ? !Number.isInteger(v) || (v as number) < rule.minimum! || (v as number) > rule.maximum! : typeof v !== rule.type)
      throw new Refusal(rule.enum ? `${k}에는 ${rule.enum.join(", ")} 중 하나를 쓰세요.` : rule.type === "integer" ? `${k}에는 ${rule.minimum}부터 ${rule.maximum} 사이의 정수를 쓰세요.` : `${k}의 형식이 맞지 않습니다.`);
    out[k] = v;
  }
  return out;
}

export interface QueryOptions { client: Client; home: string; startDir: string; config?: () => Config | null; now?: () => number }

export function createQuery({ client, home, startDir, config = watchConfig(home), now = Date.now }: QueryOptions) {
  // 물을 때마다 다시 판정한다. 도중에 폴더의 등록을 해제하면 그때부터 읽지 못한다.
  const current = () => { const c = config(), project = c && findProject(startDir, c.projects); return c && project ? { config: c, project } : null; };

  // 지금 묻고 있는 세션과 턴. 두 제품이 요청에 실어 보내는 호출 ID로 찾는다. 공식 문서에 없는 값이라 없으면 표시하지 않고 넘어간다.
  // 이 호출을 알린 훅이 아직 저장되는 중일 수 있어 기다린다. 보통 0.2초 안에 오지만, 수집기가 큰 턴을 최대 1초까지 모아 저장하고 PC가 바쁘면 더 늦으므로 2초까지 본다.
  // 끝내 오지 않은 대화는 훅이 끊긴 것일 수 있으니 그 뒤로는 짧게만 기다린다.
  let tries = 40;
  async function asking(reader: Reader, c: Config, project: Project, meta: Json | undefined, canCome: boolean): Promise<Ask["here"]> {
    const call = pseudonymizer(Buffer.from(c.secret, "hex"))("c", meta?.[client === "claude" ? "claudecode/toolUseId" : "callId"]);
    if (call === null) return null;
    for (let i = 0; i < (canCome ? tries : 1); i++) {
      if (i) await sleep(50);
      const hit = reader.caller(project.id, call);
      if (hit) { tries = 40; return { session: hit.session, turn: reader.session([project.id], hit.session)?.turns.find((t) => t.id === hit.turn) }; }
    }
    if (canCome) tries = 10;
    return null;
  }

  async function run(tool: Tool, input: unknown, meta: Json | undefined): Promise<string> {
    const place = current();
    if (!place) throw new Refusal("이 폴더는 LoopScope에 등록돼 있지 않아 읽을 기록이 없습니다.");
    const { config: c, project } = place, args = checked(tool, input), file = paths(home).db;
    if (!existsSync(file)) throw new Refusal("아직 저장한 기록이 없습니다. loopscope start로 수집기를 켜야 기록이 쌓입니다.");
    const [{ DatabaseSync }, { Reader }, { SCHEMA_VERSION }] = await Promise.all([import("node:sqlite"), import("./query.ts"), import("./store.ts")]);
    const db = new DatabaseSync(file, { readOnly: true, timeout: 3_000 });
    try {
      if ((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version !== SCHEMA_VERSION) throw new Refusal("LoopScope의 버전이 바뀌어 이 대화에서는 기록을 읽을 수 없습니다. loopscope start를 실행한 뒤 새 대화에서 다시 물어보세요.");
      const isOn = isActive(c, project.id, now()), seen = new Reader(db, now), alive = seen.aliveAt(), isAlive = alive !== null && now() - alive < STALE_MS;
      const here = !PLACED.has(tool.name) ? null : await asking(seen, c, project, meta, isOn && isAlive), at = now();
      const { notes, fill, ...body } = HANDLERS[tool.name]!(args, { reader: new Reader(db, () => at), project, config: c, at, isAlive, here });
      const said = [
        !isAlive && `수집기가 꺼져 있어 ${alive === null ? "" : `${clock(alive)} 이후의 `}기록이 아직 들어오지 않았습니다. loopscope start로 켜면 도구 기록은 채워지지만 그동안의 토큰은 빠집니다.`,
        !isOn && `이 프로젝트의 기록을 꺼 두었습니다. ${clock(Math.min(project.off_at ?? Infinity, c.paused_at ?? Infinity))} 이후의 작업은 기록에 없습니다.`,
        Array.isArray(body.sessions) && !body.sessions.length && (Object.keys(args).length ? "조건에 맞는 세션이 없습니다." : "아직 기록이 없습니다."),
        ...notes,
      ].filter((v) => typeof v === "string");
      const out = { project: project.alias, as_of: clock(at), recorded_since: clock(project.created_at), ...body, notes: said.length ? said : null };
      return render(compact({ ...out, ...fill?.(BYTES - bytes(render(compact(out)))) }));
    } finally { db.close(); }
  }

  async function call(params: Json | undefined): Promise<Json> {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) throw new ProtocolError(-32602, "Unknown tool");
    const say = (text: string, isError = false) => ({ content: [{ type: "text", text }], ...(isError && { isError }) });
    try { return say(await run(tool, params?.arguments, params?._meta as Json | undefined)); }
    catch (e) { return say(e instanceof Refusal ? e.message : "기록을 읽지 못했습니다. loopscope doctor로 원인을 확인하세요.", true); } // 오류의 원문에는 경로가 들어 있을 수 있다
  }

  // MCP 요청 하나에 답한다. 등록하지 않은 폴더에서는 도구도 설명도 내놓지 않는다.
  async function answer(method: unknown, params: Json | undefined): Promise<Json> {
    switch (method) {
      case "initialize": {
        const place = current(), asked = params?.protocolVersion;
        return { protocolVersion: PROTOCOLS.includes(asked as string) ? asked : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: QUERY_SERVER, title: "LoopScope", version: VERSION }, ...(place && { instructions: introduction(place.project.alias) }) };
      }
      case "ping": return {};
      case "tools/list": return { tools: current() ? TOOLS : [] };
      case "tools/call": return call(params);
      default: throw new ProtocolError(-32601, "Method not found");
    }
  }
  return { answer };
}

export function serve(client: Client, home: string) {
  const query = createQuery({ client, home, startDir: (client === "claude" && process.env.CLAUDE_PROJECT_DIR) || process.cwd() });
  const send = (m: Json) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  createInterface({ input: process.stdin }).on("line", (line) => {
    let m: Json;
    try { m = JSON.parse(line) as Json; } catch { return; }
    if (typeof m !== "object" || m === null || m.id === undefined || m.method === undefined) return; // 알림에는 답하지 않는다
    query.answer(m.method, m.params as Json | undefined).then((result) => send({ id: m.id, result }), (e: unknown) => send({ id: m.id, error: e instanceof ProtocolError ? { code: e.code, message: e.message } : { code: -32603, message: "Internal error" } }));
  }).on("close", () => process.exit(0));
  process.stdout.on("error", () => {}); // 제품이 먼저 끝나 관이 닫힌 경우
}

if (import.meta.main) {
  const [client, home] = process.argv.slice(2);
  if (client === "claude" || client === "codex") serve(client, homePath(home));
  else process.exit(2);
}
