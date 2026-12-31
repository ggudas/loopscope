// 공개 데모에서 수집기 대신 화면의 요청에 답하는 부분. 답은 site/bake.mjs가 진짜 수집기에 물어서 받아 적어 둔다. 여기서는 목록을 거르고 필요한 만큼 자르기만 한다.
import { SHOWS, type AlertPage, type Call, type Connection, type SessionDetail, type SessionItem, type SessionPage, type ToolStats, type TurnDetail, type UsageStats } from "../../src/api.ts";

export interface Baked {
  now: number; zone: number; // 기록의 지금, 만든 곳의 시간대(UTC보다 앞선 분)
  sessions: SessionItem[]; details: Record<string, SessionDetail>; connection: Connection; // sessions: 마지막 활동이 가까운 순서
  turns: Record<string, TurnDetail>; stats: Record<string, ToolStats | UsageStats | AlertPage>; // 열쇠: 세션/턴, 화면/기간/제품
}

// 다른 시간대에서 열어도 기록을 만든 곳의 시계로 읽은 날짜와 시각이 그대로 보이게, 보는 곳에서 같은 날짜와 시각이 되는 때로 옮긴다.
export const sameClock = (t: number, zone: number) => { const d = new Date(t + zone * 60_000); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()).getTime(); };
export const write = (body: unknown, zone: number) => JSON.stringify(body, (_, v: unknown) => typeof v === "number" && v > 1.5e12 ? sameClock(v, zone) : v);

// 없는 것은 null로 답한다.
export function answer(data: Baked, url: string): unknown {
  const { pathname, searchParams: q } = new URL(url, "http://demo.invalid"), [what = "", id, , turn] = pathname.split("/").slice(2);
  if (what === "connection") return data.connection;
  if (what !== "sessions") return data.stats[`${what}/${q.get("days") ?? 7}/${q.get("client") ?? ""}`] ?? null;
  return turn ? part(data, id!, turn, q) : id ? data.details[id] ?? null : list(data, q);
}

const whole = (v: string | null, or: number) => { const n = Number(v); return v === null || !Number.isInteger(n) ? or : n; };
function list({ now, sessions }: Baked, q: URLSearchParams): SessionPage {
  const client = q.get("client"), text = (q.get("q") ?? "").trim().toLowerCase(), number = /^(?:s-?)?(\d{1,9})$/.exec(text)?.[1], limit = whole(q.get("limit"), 20);
  const found = sessions.filter((s) => (!client || s.client === client) && (!text || s.number === Number(number) || s.alias.toLowerCase().includes(text))), items = found.slice(0, limit), last = items.at(-1);
  return { now, items, next: found.length > limit && last ? `${last.last_at}:${last.id}` : null };
}
function part({ turns, details }: Baked, session: string, turn: string, q: URLSearchParams): TurnDetail | null {
  const key = turn === "latest" ? details[session]?.turns.findLast((t) => t.agent === null)?.id : turn, all = turns[`${session}/${key}`]; if (!all) return null;
  const show = SHOWS.find((s) => s === q.get("show")) ?? "all", limit = whole(q.get("limit"), 50), failed = (c: Call) => c.outcome === "error", visible = show === "all" ? all.calls : all.calls.filter(show === "tools" ? (c) => c.type === "tool" : failed);
  const total = visible.length, near = visible.findIndex((c) => c.id === q.get("around")), start = Math.min(Math.max(0, q.has("offset") ? whole(q.get("offset"), 0) : near < 0 ? total - limit : Math.min(near - (limit >> 1), total - limit)), total);
  return { ...all, show, offset: start, total, calls: visible.slice(start, start + limit), failures: visible.flatMap((c, i) => failed(c) ? [{ id: c.id, at: c.started_at ?? c.ended_at ?? all.range.from, offset: i }] : []).slice(-200) };
}
