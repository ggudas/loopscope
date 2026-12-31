// 저장한 기록을 읽는 부분. 웹과 조회용 MCP가 이 함수들만 쓰므로 같은 범위를 물으면 같은 값이 나온다.
// 볼 수 있는 프로젝트를 매번 받는다. 범위 밖의 ID와 없는 ID는 똑같이 null로 답한다.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { Alert, AlertPage, Call, FailedTool, Gap, SessionDetail, SessionHead, SessionPage, Show, StepItem, StepRow, ToolRow, ToolStats, Trend, TurnDetail, TurnHead, TurnRef, UsageStats, UsageSum } from "./api.ts";
import { isShell } from "./commands.ts";
import { RETENTION_DAYS } from "./config.ts";
import { USUAL, type AlertRow, type Rule } from "./detect.ts";
import type { Client } from "./events.ts";
import { addUsage, busy, noUsage, tokens, union } from "./measure.ts";
import { localDate } from "./store.ts";

type Value = string | number | null;
type Record_ = Record<string, Value>;
export type Scope = readonly string[]; // 볼 수 있는 프로젝트 ID

export interface SessionQuery { client?: Client | undefined; days?: number | undefined; search?: string | undefined; before?: string | undefined; limit: number } // days: 오늘을 하루로 세어 최근 며칠 안에 활동이 있었던 세션
export interface TurnQuery { show?: Show | undefined; offset?: number | undefined; around?: string | undefined; limit: number } // offset이 없으면 around에 준 호출의 앞뒤를, 그것도 없으면 마지막 부분을 준다
export interface ToolQuery { client?: Client | undefined; days: number }
export interface AlertQuery extends ToolQuery { limit: number }
export type Finished = TurnRef & UsageSum & { outcome: string; error_type: string | null; started_at: number; ended_at: number; tool_calls: number; tool_errors: number }

const DAY = 86_400_000, HOUR = 3_600_000;
const IN = "IN (SELECT value FROM json_each(?))";
const HEAD = "s.key AS id, s.number, s.project, p.alias, s.client, s.client_version AS version, s.surface, s.started_at, s.last_at, s.closed_at";
const USAGE = ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "cost_usd_micros"] as const;
const CALL = ["type", "name", "agent", "command", "repeat", "purpose", "attempt", "outcome", "error_type", "exit_code", "status_code", "evidence", "decision", "decided_by", "approval_at", "started_at", "ended_at", "duration_ms", "ttft_ms", "time_source", ...USAGE] as const;
const ALERT = ["rule", "name", "command", "count", "call", "started_at", "at", "ended_at"] as const;
const HEAVIEST = 10, STEPS = 50; // STEPS: 호출 하나에 싣는 내부 단계의 수

// 사용자 시간대의 자정
export const midnight = (ms: number, shift = 0) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + shift).getTime(); };
const dayOf = (date: string) => { const [y, m, d] = date.split("-").map(Number); return new Date(y!, m! - 1, d).getTime(); }; // 일별 합계의 날짜가 시작하는 때
const earlier = (ms: number, days: number) => { const d = new Date(ms); d.setDate(d.getDate() - days); return d.getTime(); }; // 며칠 전의 같은 시각
// 최근 며칠. 오늘을 하루로 센다. 하루를 볼 때는 시간별로, 그보다 길면 날짜별로 나눈다.
const period = (now: number, days: number) => {
  const from = midnight(now, 1 - days), end = midnight(now, 1);
  return { from, to: now + 1, edges: days === 1 ? Array.from({ length: Math.ceil((end - from) / HOUR) + 1 }, (_, i) => Math.min(from + i * HOUR, end)) : Array.from({ length: days + 1 }, (_, i) => midnight(from, i)) };
};
const isKey = (kind: string, v: string) => new RegExp(`^${kind}_[0-9a-f]{16}$`).test(v);

export class Reader {
  #db: DatabaseSync;
  #now: () => number;
  #cache = new Map<string, StatementSync>();
  constructor(db: DatabaseSync, now: () => number = Date.now) { this.#db = db; this.#now = now; }

  #sql(text: string) { let s = this.#cache.get(text); if (!s) this.#cache.set(text, (s = this.#db.prepare(text))); return s; }
  #all(text: string, ...args: Value[]) { return this.#sql(text).all(...args) as Record_[]; }
  #get(text: string, ...args: Value[]) { return this.#sql(text).get(...args) as Record_ | undefined; }
  // 한 답에 쓰는 여러 조회를 같은 시점의 내용으로 읽는다.
  #snapshot<T>(work: () => T): T { this.#db.exec("BEGIN"); try { return work(); } finally { this.#db.exec("COMMIT"); } }

  #turnHead(r: Record_): TurnHead {
    return { id: r.key as string, number: r.number as number, agent: r.agent as string | null, trigger: r.trigger as string | null, outcome: r.outcome as string, error_type: r.error_type as string | null, inferred: r.inferred === 1, started_at: r.started_at as number, ended_at: r.ended_at as number | null, last_at: r.last_at as number, tool_calls: r.tool_calls as number, tool_errors: r.tool_errors as number };
  }
  #head(scope: Scope, session: string) {
    return isKey("s", session) ? this.#get(`SELECT ${HEAD} FROM sessions s JOIN projects p ON p.id = s.project WHERE s.key = ? AND s.project ${IN}`, session, JSON.stringify(scope)) as unknown as SessionHead | undefined : undefined;
  }
  #projects(projects: string) { return this.#all(`SELECT id, alias, retention_days, created_at FROM projects WHERE id ${IN} ORDER BY created_at, id`, projects) as unknown as { id: string; alias: string; retention_days: number; created_at: number }[]; }
  #alerts(session: string, turn: string) { return this.#all(`SELECT ${ALERT.join(", ")} FROM alerts WHERE session = ? AND turn = ? ORDER BY at, rule`, session, turn) as unknown as AlertRow[]; }
  #gaps(from: number, to: number) { return this.#all("SELECT started_at, ended_at, dropped FROM gaps WHERE ended_at >= ? AND started_at <= ? ORDER BY started_at DESC LIMIT 20", from, to).reverse() as unknown as Gap[]; }

  // 마지막 활동이 가까운 순서. before에는 앞 페이지의 next를 넣는다.
  sessions(scope: Scope, { client, days, search = "", before, limit }: SessionQuery): SessionPage {
    const [, at, key] = /^(\d{1,16}):(s_[0-9a-f]{16})$/.exec(before ?? "") ?? [], text = search.trim(), number = /^(?:s-?)?(\d{1,9})$/i.exec(text)?.[1];
    return this.#snapshot(() => {
      const rows = this.#all(
        `SELECT ${HEAD} FROM sessions s JOIN projects p ON p.id = s.project
        WHERE s.project ${IN} AND s.client = coalesce(?, s.client) AND s.last_at >= ? AND (s.last_at, s.key) < (coalesce(?, 9e15), coalesce(?, ''))
          AND (? = '' OR s.number = ? OR instr(lower(p.alias), lower(?)) > 0)
        ORDER BY s.last_at DESC, s.key DESC LIMIT ?`,
        JSON.stringify(scope), client ?? null, days === undefined ? 0 : midnight(this.#now(), 1 - days), at === undefined ? null : Number(at), key ?? null, text, number === undefined ? null : Number(number), text, limit + 1);
      const shown = rows.slice(0, limit), keys = JSON.stringify(shown.map((r) => r.id)), by = (sql: string) => new Map(this.#all(sql, keys).map((r) => [r.session as string, r]));
      const sums = by(`SELECT session, sum(agent IS NULL) AS turns, sum(tool_calls) AS calls, sum(tool_errors) AS errors FROM turns WHERE session ${IN} GROUP BY session`);
      const loose = by(`SELECT session, count(*) AS calls, sum(outcome = 'error') AS errors FROM calls WHERE session ${IN} AND turn IS NULL AND type = 'tool' GROUP BY session`); // 어느 턴인지 모르는 호출
      const latest = by(`SELECT * FROM (SELECT *, row_number() OVER (PARTITION BY session ORDER BY started_at DESC, key DESC) AS i FROM turns WHERE session ${IN} AND agent IS NULL) WHERE i = 1`);
      const items = shown.map((r) => {
        const id = r.id as string, sum = (k: string) => ((sums.get(id)?.[k] ?? 0) as number) + ((loose.get(id)?.[k] ?? 0) as number), t = latest.get(id), turns = sum("turns");
        return { ...(r as unknown as SessionHead), turns, tool_calls: sum("calls"), tool_errors: sum("errors"), latest: t ? this.#turnHead({ ...t, number: turns }) : null };
      }), last = items.at(-1);
      return { now: this.#now(), items, next: rows.length > limit && last ? `${last.last_at}:${last.id}` : null };
    });
  }

  #turns(session: string) { return this.#all("SELECT *, row_number() OVER (PARTITION BY agent IS NULL ORDER BY started_at, key) AS number FROM turns WHERE session = ? ORDER BY started_at, key", session); }
  session(scope: Scope, id: string): SessionDetail | null {
    return this.#snapshot(() => {
      const session = this.#head(scope, id);
      if (!session) return null;
      const turns = this.#turns(id);
      return { now: this.#now(), session, usage: turns.map(turnUsage).reduce(addUsage, noUsage()), turns: turns.map((t) => this.#turnHead(t)) };
    });
  }

  // 여러 세션에 흩어진 턴에 세션과 턴의 번호를 붙인다
  #refs(rows: Record_[]): (TurnRef & { row: Record_ })[] {
    const sessions = JSON.stringify([...new Set(rows.map((r) => r.session))]), heads = new Map(this.#all(`SELECT ${HEAD} FROM sessions s JOIN projects p ON p.id = s.project WHERE s.key ${IN}`, sessions).map((s) => [s.id, s as unknown as SessionHead])), turns = new Map([...heads.keys()].map((s) => [s, new Map(this.#turns(s as string).map((t) => [t.key, t]))]));
    return rows.map((row) => {
      const { id, number, project, alias, client } = heads.get(row.session!)!, t = turns.get(row.session!)!.get(row.turn!)!;
      return { row, session: id, number, project, alias, client, turn: row.turn as string, turn_number: t.number as number, agent: t.agent as string | null };
    });
  }

  // turn에는 턴의 ID나 latest(사용자의 마지막 턴)를 넣는다.
  turn(scope: Scope, id: string, turn: string, { show = "all", offset, around, limit }: TurnQuery): TurnDetail | null {
    return this.#snapshot(() => {
      const session = this.#head(scope, id);
      if (!session) return null;
      const list = this.#turns(id), t = turn === "latest" ? list.findLast((x) => x.agent === null) : list.find((x) => x.key === turn);
      if (!t) return null;
      const now = this.#now(), running = t.outcome === "running";
      const all = this.#all("SELECT key, type, name, command, outcome, background, started_at, ended_at, time_source FROM calls WHERE session = ? AND turn = ? ORDER BY coalesce(started_at, ended_at, 0), key", id, t.key!);
      const time = (test: (c: Record_) => boolean) => busy(all.filter(test) as unknown as Call[], now);
      const isTool = (c: Record_) => c.type === "tool", failed = (c: Record_) => c.outcome === "error", ended = (c: Record_) => !["running", "denied", "not_run", "unclosed"].includes(c.outcome as string) && c.background === 0;
      const visible = show === "all" ? all : all.filter(show === "tools" ? isTool : failed), total = visible.length, near = around === undefined ? -1 : visible.findIndex((c) => c.key === around);
      const start = Math.min(Math.max(0, offset ?? (near < 0 ? total - limit : Math.min(near - (limit >> 1), total - limit))), total);
      const keys = visible.slice(start, start + limit).map((c) => c.key as string), steps = this.#steps(session.project, keys), rows = new Map(this.#all(`SELECT * FROM calls WHERE session = ? AND key ${IN}`, id, JSON.stringify(keys)).map((c) => [c.key as string, c]));
      const points = all.flatMap((c) => c.background === 1 ? [c.started_at] : [c.started_at, c.ended_at]).filter((v) => v !== null) as number[];
      const from = points.reduce((a, b) => Math.min(a, b), t.started_at as number), to = running ? now : points.reduce((a, b) => Math.max(a, b), (t.ended_at ?? t.last_at) as number);
      const number = (k: string) => t[k] as number;
      return {
        now, session,
        turn: { ...this.#turnHead(t), requests: number("requests"), requests_completed: number("requests_completed"), requests_with_usage: number("requests_with_usage"), ...usage(t) },
        range: { from, to },
        time: { tools: time(isTool), models: time((c) => !isTool(c)), errors: time((c) => isTool(c) && failed(c)) },
        count: { all: all.length, tools: all.filter(isTool).length, models: all.filter((c) => !isTool(c)).length, errors: all.filter(failed).length },
        unknown: {
          results: all.filter((c) => isTool(c) && c.outcome === "unknown").length, intervals: all.filter((c) => ended(c) && (c.started_at === null || c.ended_at === null)).length,
          usage: number("requests_completed") - number("requests_with_usage"), hook_timed: all.filter((c) => isTool(c) && ended(c) && c.time_source === "hook").length,
        },
        gaps: this.#gaps(from, to), failed_tools: failedTools(all.filter(isTool)),
        failures: visible.flatMap((c, i) => failed(c) ? [{ id: c.key as string, at: (c.started_at ?? c.ended_at ?? from) as number, offset: i }] : []).slice(-200),
        alerts: this.#alerts(id, t.key as string),
        show, offset: start, total, calls: keys.map((k) => ({ ...toCall(rows.get(k)!), ...steps.get(k) })),
      };
    });
  }

  // 호출마다, 그 호출을 받은 서버가 남긴 내부 단계
  #steps(project: string, calls: string[]): Map<string, Pick<Call, "steps" | "more_steps">> {
    const all = this.#all(`SELECT call, step AS id, parent AS under, name, at AS started_at, duration_ms, outcome, error_type, missed FROM steps WHERE project = ? AND call ${IN} ORDER BY at, step`, project, JSON.stringify(calls)) as unknown as (StepItem & { call: string; missed: number | null })[];
    return new Map([...Map.groupBy(all, (s) => s.call)].map(([call, list]) => {
      const kept = list.length > STEPS && new Set([...list].sort((a, b) => Number(b.outcome === "error") - Number(a.outcome === "error") || b.duration_ms - a.duration_ms).slice(0, STEPS)), more = Math.max(0, list.length - STEPS) + list.reduce((n, s) => n + (s.missed ?? 0), 0);
      return [call, { steps: list.filter((s) => !kept || kept.has(s)).map(({ call: _, missed: __, ...s }) => s), ...(more && { more_steps: more }) }];
    }));
  }

  // 조회용 MCP가 쓰는 것: 세션 번호로 세션 찾기, 호출 ID로 그 호출이 있는 턴 찾기, 수집기가 마지막으로 살아 있던 시각
  numbered(project: string, number: number): string | null { return (this.#get("SELECT key FROM sessions WHERE project = ? AND number = ?", project, number)?.key as string | undefined) ?? null; }
  // LoopScope 자신의 호출은 calls에 없으므로 이벤트에서 찾는다. 최근 세션만 본다.
  caller(project: string, call: string) { return (this.#get("SELECT session, turn FROM events WHERE session IN (SELECT key FROM sessions WHERE project = ? ORDER BY last_at DESC LIMIT 50) AND call = ? AND turn IS NOT NULL LIMIT 1", project, call) ?? null) as { session: string; turn: string } | null; }
  aliveAt(): number | null { return (this.#get("SELECT value FROM meta WHERE name = 'alive_at'")?.value as number | undefined) ?? null; }

  // 최근 며칠의 도구 통계. 오늘을 하루로 세고 사용자 시간대의 자정에서 자른다. 호출이 끝난 시각을, 끝을 모르면 시작한 시각을 기준으로 넣는다.
  // 결과별, 날짜별로 따로 물으면 같은 기록을 여러 번 훑는다. 색인만으로 한 번 읽어 여기서 센다.
  tools(scope: Scope, { client, days }: ToolQuery): ToolStats {
    return this.#snapshot(() => {
      const now = this.#now(), { from, to, edges } = period(now, days), projects = JSON.stringify(scope), who = client ? [client] : [], only = client ? "AND client = ?" : "";
      const buckets = edges.slice(0, -1).map((a, i) => ({ from: a, to: edges[i + 1]!, calls: 0, errors: 0 })), rows = new Map<string, ToolRow & { times: number[] }>();
      const row = (product: Value, name: Value) => {
        const key = `${product}\n${name ?? ""}`; let out = rows.get(key);
        if (!out) rows.set(key, (out = { client: product as Client, name: (name as string | null) || null, calls: 0, success: 0, error: 0, denied: 0, interrupted: 0, unfinished: 0, unknown: 0, folded: 0, median_ms: null, p95_ms: null, total_ms: null, longest: null, times: [] }));
        return out;
      };
      const live = this.#sql(`SELECT client, name, outcome, background, duration_ms, coalesce(ended_at, started_at), session, key FROM calls WHERE project ${IN} AND type = 'tool' ${only} AND coalesce(ended_at, started_at) >= ? AND coalesce(ended_at, started_at) < ?`);
      live.setReturnArrays(true);
      for (const [product, name, outcome, background, ms, at, session, call] of live.iterate(projects, ...who, from, to) as unknown as Iterable<Value[]>) {
        const out = row(product!, name!), bucket = buckets[bucketOf(edges, at as number)]!;
        out.calls++; bucket.calls++; if (outcome === "error") bucket.errors++;
        out[outcome === "success" || outcome === "error" || outcome === "denied" || outcome === "interrupted" || outcome === "unknown" ? outcome : "unfinished"]++;
        if (background || typeof ms !== "number") continue; // 백그라운드 명령은 사람이 기다린 시간이 아니다
        out.times.push(ms); out.total_ms = (out.total_ms ?? 0) + ms;
        if (!out.longest || ms > out.longest.ms) out.longest = { ms, session: session as string, turn: null, call: call as string };
      }
      // 보존 기간이 지난 호출은 날짜별 횟수와 실패만 남아 있다.
      const dates = new Map(buckets.map((b) => [localDate(b.from), b]));
      for (const r of this.#all(`SELECT date, client, name, sum(count) AS calls, sum(errors) AS errors FROM daily_totals WHERE project ${IN} AND type = 'tool' ${only} AND date >= ? AND date <= ? GROUP BY date, client, name`, projects, ...who, localDate(from), localDate(now))) {
        const out = row(r.client!, r.name!), n = r.calls as number, errors = r.errors as number, bucket = days === 1 ? buckets[0] : dates.get(r.date as string);
        out.calls += n; out.folded += n; out.error += errors; if (bucket) { bucket.calls += n; bucket.errors += errors; }
      }
      const names = this.#projects(projects), kept = names.length ? Math.min(...names.map((p) => p.retention_days)) : RETENTION_DAYS;
      return {
        now, from, to, days, detail_from: now - kept * DAY, projects: names.map(({ id, alias }) => ({ id, alias })),
        rows: [...rows.values()].map(({ times, ...r }) => ({ ...r, median_ms: median(times), p95_ms: p95(times), longest: r.longest && { ...r.longest, turn: this.#get("SELECT turn FROM calls WHERE session = ? AND key = ?", r.longest.session, r.longest.call)!.turn as string | null } }))
          .sort((a, b) => b.calls - a.calls || (a.name ?? "").localeCompare(b.name ?? "") || a.client.localeCompare(b.client)),
        buckets, steps: this.#stepRows(projects, client, from, to), steps_missed: this.#get(`SELECT coalesce(sum(missed), 0) AS n FROM steps WHERE project ${IN} AND at >= ? AND at < ?`, projects, from, to)!.n as number, gaps: this.#gaps(from, to),
      };
    });
  }

  // 단계 이름별 합계. 어느 호출의 것인지 알면 그 도구 아래에 묶고, 모르면 도구를 비워 둔다. 제품을 고르면 모르는 것은 뺀다.
  #stepRows(projects: string, client: Client | undefined, from: number, to: number): StepRow[] {
    const steps = this.#all(`SELECT name, duration_ms AS ms, outcome, call FROM steps WHERE project ${IN} AND at >= ? AND at < ?`, projects, from, to), wanted = new Set(steps.map((s) => s.call)), calls = new Map<Value, Record_>();
    if (!steps.length) return [];
    // 호출 ID로 바로 찾는 색인은 없으므로 색인만으로 한 번 훑어 맞춘다. 자정을 넘겨 실행 중인 호출도 찾도록 하루 앞부터 본다.
    for (const c of this.#sql(`SELECT client, name, session, key FROM calls WHERE project ${IN} AND type = 'tool' AND coalesce(ended_at, started_at) >= ?`).iterate(projects, from - DAY) as unknown as Iterable<Record_>) if (wanted.has(c.key!)) calls.set(c.key!, c);
    const list = steps.map((s) => ({ ms: s.ms as number, isError: s.outcome === "error", name: s.name as string, of: calls.get(s.call!) })).filter((s) => !client || s.of?.client === client);
    return [...Map.groupBy(list, (s) => `${s.of?.client ?? ""}\n${s.of?.name ?? ""}\n${s.name}`).values()].map((g): StepRow => {
      const { of, name } = g[0]!, top = g.reduce((a, b) => b.ms > a.ms ? b : a), at = top.of && { session: top.of.session as string, call: top.of.key as string };
      return {
        client: (of?.client ?? null) as Client | null, tool: (of?.name ?? null) as string | null, name, calls: g.length, errors: g.filter((s) => s.isError).length, median_ms: median(g.map((s) => s.ms))!, total_ms: g.reduce((n, s) => n + s.ms, 0),
        longest: at ? { ms: top.ms, ...at, turn: this.#get("SELECT turn FROM calls WHERE session = ? AND key = ?", at.session, at.call)!.turn as string | null } : null,
      };
    }).sort((a, b) => b.total_ms - a.total_ms);
  }

  // 모델 요청을 하나씩. 보존 기간이 지난 날은 일별 합계가 한 줄이다. 그때는 하루의 어느 때인지 모르므로 자정으로 친다.
  *#requests(projects: string, client: Client | undefined, from: number, to: number): Generator<UsageSum & { project: string; client: Client; name: string | null; at: number }> {
    const who = client ? [client] : [], only = client ? "AND client = ?" : "";
    yield* this.#sql(`SELECT project, client, name, coalesce(ended_at, started_at) AS at, 1 AS requests, outcome = 'success' AS completed, outcome = 'success' AND input_tokens IS NOT NULL AS measured, ${USAGE.join(", ")}
      FROM calls WHERE project ${IN} AND type = 'model' ${only} AND coalesce(ended_at, started_at) >= ? AND coalesce(ended_at, started_at) < ?`).iterate(projects, ...who, from, to) as unknown as Iterable<UsageSum & { project: string; client: Client; name: string | null; at: number }>;
    for (const r of this.#all(`SELECT date, project, client, name, count AS requests, completed, measured, ${USAGE.join(", ")} FROM daily_totals WHERE project ${IN} AND type = 'model' ${only} AND date >= ? AND date <= ?`, projects, ...who, localDate(from), localDate(to - 1))) yield { ...(r as unknown as UsageSum & { project: string; client: Client; name: string }), at: dayOf(r.date as string) };
  }

  // 최근 며칠의 모델 사용량. 날짜를 자르는 방법은 도구 통계와 같다. 보존 기간이 지난 날은 일별 합계에서 이어서 센다.
  usage(scope: Scope, { client, days }: ToolQuery): UsageStats {
    return this.#snapshot(() => {
      const now = this.#now(), { from, to, edges } = period(now, days), projects = JSON.stringify(scope), who = client ? [client] : [], only = client ? "AND client = ?" : "", names = this.#projects(projects);
      // 견줄 기간은 며칠 전의 같은 시각까지다. 오늘은 아직 끝나지 않았기 때문이다. 합계로 접은 날은 자를 수 없어 하루를 통째로 넣는다.
      const before = { from: midnight(from, -days), to: earlier(to, days) }, same = new Set(names.filter((p) => p.created_at <= before.from).map((p) => p.id));
      const total = noUsage(), then = noUsage(), current = noUsage(), models = new Map<string, UsageStats["models"][number]>(), places = new Map(names.map((p) => [p.id, { ...noUsage(), id: p.id, alias: p.alias, asked: 0 }])), buckets = edges.slice(0, -1).map((a, i) => ({ from: a, to: edges[i + 1]!, ...noUsage() }));
      for (const r of this.#requests(projects, client, before.from, to)) {
        const key = `${r.client}\n${r.name ?? ""}`;
        if (r.at < from) { if (r.at < before.to && same.has(r.project)) addUsage(then, r); continue; }
        if (!models.has(key)) models.set(key, { client: r.client, name: r.name || null, ...noUsage() });
        for (const sum of [total, models.get(key)!, places.get(r.project)!, buckets[bucketOf(edges, r.at)]!, ...(same.has(r.project) ? [current] : [])]) addUsage(sum, r);
      }
      for (const r of [...this.#all(`SELECT project, count(*) AS n FROM turns WHERE project ${IN} AND trigger = 'user' ${only} AND started_at >= ? AND started_at < ? GROUP BY project`, projects, ...who, from, to), ...this.#all(`SELECT project, sum(count) AS n FROM daily_totals WHERE project ${IN} AND type = 'turn' AND name = 'user' ${only} AND date >= ? AND date <= ? GROUP BY project`, projects, ...who, localDate(from), localDate(now))]) places.get(r.project as string)!.asked += r.n as number;
      const most = (a: UsageSum, b: UsageSum) => (tokens(b)?.total ?? -1) - (tokens(a)?.total ?? -1) || b.requests - a.requests;
      const heavy = this.#all(`SELECT *, key AS turn FROM turns WHERE project ${IN} ${only} AND started_at >= ? AND started_at < ? AND requests_with_usage > 0 ORDER BY coalesce(input_tokens, 0) + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0) + coalesce(output_tokens, 0) DESC, session, key LIMIT ?`, projects, ...who, from, to, HEAVIEST);
      return {
        now, from, to, days, total, asked: [...places.values()].reduce((n, p) => n + p.asked, 0), models: [...models.values()].sort(most), projects: [...places.values()].filter((p) => p.requests || p.asked).sort(most), buckets,
        heaviest: this.#refs(heavy).map(({ row, ...ref }) => ({ ...ref, started_at: row.started_at as number, ...turnUsage(row) })),
        before: same.size ? { ...before, projects: [...same], total: then, now: current } : null, gaps: this.#gaps(from, to),
      };
    });
  }

  // 최근 며칠 동안 규칙에 걸린 것과, 오늘이 평소와 다른 점
  alerts(scope: Scope, { client, days, limit }: AlertQuery): AlertPage {
    return this.#snapshot(() => {
      const now = this.#now(), { from, to } = period(now, days), projects = JSON.stringify(scope), who = client ? [client] : [], where = `project ${IN} ${client ? "AND client = ?" : ""} AND at < ? AND (at >= ? OR ended_at IS NULL)`;
      const rows = this.#all(`SELECT * FROM alerts WHERE ${where} ORDER BY at DESC, session, turn, rule, name, command LIMIT ?`, projects, ...who, to, from, limit);
      return {
        now, from, to, days, projects: this.#projects(projects).map(({ id, alias }) => ({ id, alias })), counts: Object.fromEntries(this.#all(`SELECT rule, count(*) AS n FROM alerts WHERE ${where} GROUP BY rule`, projects, ...who, to, from).map((r) => [r.rule as Rule, r.n as number])),
        items: this.#found(rows), trends: this.#trends(now, projects, client), gaps: this.#gaps(from, to),
      };
    });
  }
  #found(rows: Record_[]): Alert[] { return this.#refs(rows).map(({ row, ...ref }) => ({ ...ref, ...Object.fromEntries(ALERT.map((k) => [k, row[k]])) }) as unknown as Alert); }

  // 휴대폰 알림이 쓰는 것: 방금 규칙에 걸린 것, 방금 끝난 내 요청 가운데 오래 걸린 것
  recent(scope: Scope, since: number): Alert[] { return this.#snapshot(() => this.#found(this.#all(`SELECT * FROM alerts WHERE project ${IN} AND at >= ? ORDER BY at, session, turn, rule, name, command`, JSON.stringify(scope), since))); }
  finished(scope: Scope, { since, until, longerThan }: { since: number; until: number; longerThan: number }): Finished[] {
    return this.#snapshot(() => this.#refs(this.#all(`SELECT *, key AS turn FROM turns WHERE project ${IN} AND agent IS NULL AND trigger = 'user' AND outcome IN ('completed', 'error') AND ended_at BETWEEN ? AND ? AND ended_at - started_at >= ? ORDER BY ended_at, session, key`, JSON.stringify(scope), since, until, longerThan))
      .map(({ row, ...ref }) => ({ ...ref, ...turnUsage(row), outcome: row.outcome as string, error_type: row.error_type as string | null, started_at: row.started_at as number, ended_at: row.ended_at as number, tool_calls: row.tool_calls as number, tool_errors: row.tool_errors as number })));
  }
  #trends(now: number, projects: string, client: Client | undefined): Trend[] {
    const { slower, surge } = USUAL, today = midnight(now), start = midnight(now, 1 - USUAL.days), who = client ? [client] : [], only = client ? "AND client = ?" : "", out: Trend[] = [];
    // 셸 명령은 무엇을 실행했느냐에 따라 시간이 달라지므로 견주지 않는다.
    const times = this.#all(`SELECT client, name, coalesce(ended_at, started_at) >= ? AS now, duration_ms AS ms FROM calls WHERE project ${IN} AND type = 'tool' ${only} AND coalesce(ended_at, started_at) >= ? AND coalesce(ended_at, started_at) <= ? AND background = 0 AND duration_ms IS NOT NULL AND name IS NOT NULL AND outcome IN ('success', 'error')`, today, projects, ...who, start, now).filter((r) => !isShell(r.name));
    for (const list of Map.groupBy(times, (r) => `${r.client}\n${r.name}`).values()) {
      const [a, b] = [1, 0].map((now) => list.filter((r) => r.now === now).map((r) => r.ms as number)) as [number[], number[]];
      if (a.length < slower.today || b.length < slower.before) continue;
      const calls = a.length, median_ms = median(a)!, usual_ms = median(b)!;
      if (median_ms >= usual_ms * slower.times && median_ms - usual_ms >= slower.ms) out.push({ rule: "slower", client: list[0]!.client as Client, name: list[0]!.name as string, calls, median_ms, usual_ms });
    }
    // 일하지 않은 날은 평소에 넣지 않는다.
    const used = new Map<string, number>(); for (const r of this.#requests(projects, client, start, now + 1)) { const n = tokens(r)?.total, day = localDate(r.at); if (n) used.set(day, (used.get(day) ?? 0) + n); }
    const day = localDate(now), current = used.get(day) ?? 0; used.delete(day); const usual = median([...used.values()]);
    if (usual !== null && used.size >= surge.days && current >= usual * surge.times) out.push({ rule: "token_surge", tokens: current, usual, days: used.size });
    return out;
  }
}

const turnUsage = (t: Record_): UsageSum => ({ requests: t.requests as number, completed: t.requests_completed as number, measured: t.requests_with_usage as number, ...usage(t) });

function failedTools(calls: Record_[]): FailedTool[] {
  const groups = Map.groupBy(calls, (c) => `${c.name ?? ""}\n${c.command ?? ""}`);
  return [...groups.values()].flatMap((list) => {
    const failed = list.filter((c) => c.outcome === "error"), { name, command } = list[0]!, last = list.at(-1)!;
    const spans = failed.flatMap((c) => c.background === 0 && c.started_at !== null && c.ended_at !== null ? [[c.started_at as number, c.ended_at as number] as const] : []);
    return failed.length ? [{ name: name as string | null, command: command as string | null, calls: list.length, errors: failed.length, error_ms: spans.length ? union(spans) : null, last: { id: last.key as string, outcome: last.outcome as string } }] : [];
  }).sort((a, b) => b.errors - a.errors).slice(0, 10);
}
// 100번 중 95번이 이 시간 안에 끝난다. 시간을 아는 호출이 20번은 되어야 가장 긴 호출과 구별된다.
const p95 = (v: number[]) => v.length < 20 ? null : Math.round(v.sort((a, b) => a - b)[Math.ceil(v.length * 0.95) - 1]!);
const median = (v: number[]) => { if (!v.length) return null; v.sort((a, b) => a - b); return Math.round((v[(v.length - 1) >> 1]! + v[v.length >> 1]!) / 2); };
const bucketOf = (edges: number[], at: number) => { let a = 0, b = edges.length - 1; while (b - a > 1) { const m = (a + b) >> 1; if (edges[m]! <= at) a = m; else b = m; } return a; };
const usage = (r: Record_) => Object.fromEntries(USAGE.map((k) => [k, r[k]])) as unknown as Pick<Call, (typeof USAGE)[number]>;
const toCall = (r: Record_): Call => ({ id: r.key, ...Object.fromEntries(CALL.map((k) => [k, r[k]])), conflict: r.conflict === 1, background: r.background === 1 }) as unknown as Call;
