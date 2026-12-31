// SQLite 저장소. 수집기 한 프로세스만 쓴다. 이벤트를 넣는 것과 관련 호출·턴을 다시 계산하는 것을 한 트랜잭션으로 끝낸다.
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { RETENTION_DAYS, TOTALS_MONTHS, type Project } from "./config.ts";
import { RULES_VERSION, deriveOrphan, deriveTurn, type CallRow, type Row, type TurnRow } from "./derive.ts";
import { LIMITS, detect, type AlertRow } from "./detect.ts";
import { COLUMNS, FIELDS, STEP_FIELDS, type CleanEvent, type Client, type Step } from "./events.ts";

const DAY = 86_400_000;
export const SCHEMA_VERSION = 3;
const TOKENS = ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens"] as const;
const SUMS = [...TOKENS, "cost_usd_micros", "completed", "measured"] as const; // 일별 합계에서 더하는 값. completed: 완료된 모델 요청, measured: 그중 토큰을 알려 준 것

const TURN_COLUMNS = {
  key: "TEXT NOT NULL", agent: "TEXT", trigger: "TEXT", outcome: "TEXT NOT NULL", error_type: "TEXT", inferred: "INTEGER NOT NULL", settled: "INTEGER NOT NULL",
  started_at: "INTEGER NOT NULL", ended_at: "INTEGER", last_at: "INTEGER NOT NULL", tool_calls: "INTEGER NOT NULL", tool_errors: "INTEGER NOT NULL",
  requests: "INTEGER NOT NULL", requests_completed: "INTEGER NOT NULL", requests_with_usage: "INTEGER NOT NULL",
  input_tokens: "INTEGER", cache_read_tokens: "INTEGER", cache_write_tokens: "INTEGER", output_tokens: "INTEGER", reasoning_tokens: "INTEGER", cost_usd_micros: "INTEGER",
} satisfies Record<keyof TurnRow, string>;
const CALL_COLUMNS = {
  key: "TEXT NOT NULL", type: "TEXT NOT NULL", turn: "TEXT", agent: "TEXT", name: "TEXT", command: "TEXT", repeat: "INTEGER", purpose: "TEXT", attempt: "INTEGER",
  outcome: "TEXT NOT NULL", error_type: "TEXT", exit_code: "INTEGER", status_code: "INTEGER", evidence: "TEXT", conflict: "INTEGER NOT NULL",
  decision: "TEXT", decided_by: "TEXT", approval_at: "INTEGER", background: "INTEGER NOT NULL",
  started_at: "INTEGER", ended_at: "INTEGER", duration_ms: "INTEGER", ttft_ms: "INTEGER", time_source: "TEXT",
  input_tokens: "INTEGER", cache_read_tokens: "INTEGER", cache_write_tokens: "INTEGER", output_tokens: "INTEGER", reasoning_tokens: "INTEGER", cost_usd_micros: "INTEGER",
} satisfies Record<keyof CallRow, string>;
const CALL_NAMES = Object.keys(CALL_COLUMNS) as (keyof CallRow)[];
const ALERT_COLUMNS = { rule: "TEXT NOT NULL", name: "TEXT NOT NULL", command: "TEXT NOT NULL", count: "INTEGER", call: "TEXT", started_at: "INTEGER NOT NULL", at: "INTEGER NOT NULL", ended_at: "INTEGER" } satisfies Record<keyof AlertRow, string>;
const ALERT_NAMES = Object.keys(ALERT_COLUMNS) as (keyof AlertRow)[], STEP_NAMES = Object.keys(STEP_FIELDS) as (keyof Step)[];
const columns = (o: Record<string, string>) => Object.entries(o).map(([k, t]) => `${k} ${t}`).join(", ");

// 통계는 기간 안의 호출을 모두 훑는다. 필요한 칼럼을 색인에 모두 넣어 표를 따로 읽지 않게 한다.
const CALLS_TIME = "CREATE INDEX calls_time ON calls(project, type, coalesce(ended_at, started_at), client, name, outcome, background, duration_ms)";
// 턴의 호출을 모을 때와, 세션이 끝났는지처럼 드문 이벤트를 찾을 때 이벤트 표를 훑지 않게 한다.
const EVENTS_CALL = "CREATE INDEX events_call ON events(session, call, turn)", EVENTS_KIND = "CREATE INDEX events_kind ON events(session, kind, at)";
// 이상 징후(턴의 호출에서 계산), 알림을 보낸 기록, 직접 만든 서버의 내부 단계
const WATCHING = `
  CREATE TABLE alerts(session TEXT NOT NULL, project TEXT NOT NULL, client TEXT NOT NULL, turn TEXT NOT NULL, ${columns(ALERT_COLUMNS)}, PRIMARY KEY(session, turn, rule, name, command)) STRICT, WITHOUT ROWID;
  CREATE INDEX alerts_time ON alerts(project, at);
  CREATE TABLE notices(name TEXT PRIMARY KEY, project TEXT, at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
  CREATE TABLE steps(${STEP_NAMES.map((k) => `${k} ${STEP_FIELDS[k]!.type}${STEP_FIELDS[k]!.required ? " NOT NULL" : ""}`).join(", ")}, PRIMARY KEY(step)) STRICT, WITHOUT ROWID;
  CREATE INDEX steps_call ON steps(project, call);
  CREATE INDEX steps_time ON steps(project, at);
`;
const SCHEMA = `
  CREATE TABLE meta(name TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT, WITHOUT ROWID;
  CREATE TABLE projects(id TEXT PRIMARY KEY, alias TEXT NOT NULL, enabled INTEGER NOT NULL, retention_days INTEGER NOT NULL, created_at INTEGER NOT NULL, last_number INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID;
  CREATE TABLE events(seq INTEGER PRIMARY KEY, ${COLUMNS.map((c) => `${c} ${FIELDS[c]!.type}${FIELDS[c]!.required ? " NOT NULL" : ""}`).join(", ")}, received_at INTEGER NOT NULL) STRICT;
  CREATE UNIQUE INDEX events_id ON events(id);
  CREATE INDEX events_turn ON events(session, turn, kind);
  ${EVENTS_CALL};
  ${EVENTS_KIND};
  CREATE INDEX events_time ON events(session, at);
  CREATE TABLE sessions(key TEXT PRIMARY KEY, project TEXT NOT NULL, client TEXT NOT NULL, client_version TEXT, surface TEXT, started_at INTEGER NOT NULL, last_at INTEGER NOT NULL, closed_at INTEGER, number INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID;
  CREATE INDEX sessions_recent ON sessions(project, last_at);
  CREATE UNIQUE INDEX sessions_number ON sessions(project, number);
  CREATE TABLE turns(session TEXT NOT NULL, project TEXT NOT NULL, client TEXT NOT NULL, ${columns(TURN_COLUMNS)}, PRIMARY KEY(session, key)) STRICT, WITHOUT ROWID;
  CREATE INDEX turns_recent ON turns(project, started_at);
  CREATE TABLE calls(session TEXT NOT NULL, project TEXT NOT NULL, client TEXT NOT NULL, ${columns(CALL_COLUMNS)}, PRIMARY KEY(session, key)) STRICT, WITHOUT ROWID;
  CREATE INDEX calls_turn ON calls(session, turn);
  ${CALLS_TIME};
  CREATE TABLE gaps(id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, dropped INTEGER NOT NULL) STRICT;
  CREATE TABLE daily_totals(date TEXT NOT NULL, project TEXT NOT NULL, client TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL, errors INTEGER NOT NULL, ${TOKENS.map((t) => `${t} INTEGER`).join(", ")}, cost_usd_micros INTEGER, completed INTEGER NOT NULL DEFAULT 0, measured INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(date, project, client, type, name)) STRICT, WITHOUT ROWID;
  ${WATCHING}
`;

// 이전 버전의 저장소를 지금 형식으로 바꾼다. 결과는 위의 SCHEMA로 새로 만든 것과 같아야 한다.
const MIGRATIONS: Record<number, string> = {
  // 세션마다 사람이 읽을 번호를 붙인다. 이미 있는 세션은 시작한 순서로 매긴다. 색인도 바꾼다.
  2: `
    ALTER TABLE projects ADD COLUMN last_number INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN number INTEGER NOT NULL DEFAULT 0;
    UPDATE sessions SET number = n.i FROM (SELECT key, row_number() OVER (PARTITION BY project ORDER BY started_at, key) AS i FROM sessions) n WHERE n.key = sessions.key;
    UPDATE projects SET last_number = (SELECT coalesce(max(number), 0) FROM sessions WHERE project = projects.id);
    CREATE UNIQUE INDEX sessions_number ON sessions(project, number);
    DROP INDEX calls_name;
    ${CALLS_TIME};
    DROP INDEX events_call;
    ${EVENTS_CALL};
    ${EVENTS_KIND};
  `,
  // 비용과, 토큰을 알려 준 요청의 수도 합계에 남긴다. 이상 징후는 계산 규칙의 버전이 바뀌었으므로 곧이어 저장한 이벤트로 채운다.
  3: `
    ALTER TABLE daily_totals ADD COLUMN cost_usd_micros INTEGER;
    ALTER TABLE daily_totals ADD COLUMN completed INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE daily_totals ADD COLUMN measured INTEGER NOT NULL DEFAULT 0;
    ${WATCHING}
  `,
};

export const localDate = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
export interface Appended { stored: number; duplicate: number; expired: number }
type Value = string | number | null;

export class Store {
  readonly db: DatabaseSync;
  #now: () => number;
  #cache = new Map<string, StatementSync>();
  #retention = new Map<string, number>();
  #sessions = new Map<string, string>(); // 세션 → 프로젝트
  #agents = new Map<string, string>(); // Codex 하위 에이전트 → 부모 세션
  #written = new Map<string, CallRow>(); // 최근에 쓴 호출. 다시 계산한 값이 그대로면 쓰지 않는다. calls 표에서 지우거나 되돌릴 때 함께 비운다

  constructor(file: string, now: () => number = Date.now) {
    this.#now = now;
    this.db = new DatabaseSync(file);
    // secure_delete: 지운 기록이 파일 안에 남지 않게 한다. NORMAL: 프로세스가 죽어도 커밋한 내용은 남는다.
    this.db.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON; PRAGMA temp_store = MEMORY;");
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version > SCHEMA_VERSION) throw new Error("더 새로운 버전의 LoopScope가 만든 저장소입니다");
    if (version < SCHEMA_VERSION) this.#transaction(() => {
      if (version === 0) this.db.exec(SCHEMA); else for (let v = version + 1; v <= SCHEMA_VERSION; v++) this.db.exec(MIGRATIONS[v]!);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      if (version === 0) this.setMeta("rules", RULES_VERSION);
    });
    if (this.meta("rules") !== RULES_VERSION) this.rebuild();
    for (const r of this.#all("SELECT key, project FROM sessions")) this.#sessions.set(r.key as string, r.project as string);
    for (const r of this.#all("SELECT DISTINCT agent, session FROM events WHERE client = 'codex' AND agent IS NOT NULL")) this.#agents.set(r.agent as string, r.session as string);
  }

  #sql(text: string) { let s = this.#cache.get(text); if (!s) this.#cache.set(text, (s = this.db.prepare(text))); return s; }
  #all(text: string, ...args: Value[]) { return this.#sql(text).all(...args) as Record<string, Value>[]; }
  #get(text: string, ...args: Value[]) { return this.#sql(text).get(...args) as Record<string, Value> | undefined; }
  #run(text: string, ...args: Value[]) { return Number(this.#sql(text).run(...args).changes); }
  #transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const out = work(); this.db.exec("COMMIT"); return out; } catch (e) { this.#written.clear(); try { this.db.exec("ROLLBACK"); } catch { /* 이미 되돌려졌다 */ } throw e; }
  }
  meta(name: string): number | null { return (this.#get("SELECT value FROM meta WHERE name = ?", name)?.value as number | undefined) ?? null; }
  setMeta(name: string, value: number) { this.#run("INSERT INTO meta VALUES(?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", name, value); }

  projectOf(session: string): string | null { return this.#sessions.get(session) ?? null; }
  parentOf(agent: string): string | null { return this.#agents.get(agent) ?? null; }

  // 끝났다는 기록이 없는 세션
  openSessions() { return this.#all("SELECT key, project, client FROM sessions WHERE closed_at IS NULL") as unknown as { key: string; project: string; client: Client }[]; }
  // 세션에서 마지막으로 있었던 일의 시각과, 마지막으로 받은 시각
  lastSeen(session: string) { return this.#get("SELECT max(at) AS at, max(received_at) AS received_at FROM events WHERE session = ? AND kind NOT IN ('session.closed', 'session.ended')", session) as unknown as { at: number | null; received_at: number | null }; }

  syncProjects(projects: readonly Project[]) {
    this.#retention = new Map(projects.map((p) => [p.id, p.retention_days]));
    this.#transaction(() => {
      for (const p of projects) this.#run("INSERT INTO projects(id, alias, enabled, retention_days, created_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET alias = excluded.alias, enabled = excluded.enabled, retention_days = excluded.retention_days", p.id, p.alias, p.off_at === null ? 1 : 0, p.retention_days, p.created_at);
    });
  }
  #cutoff(project: string) { return this.#now() - (this.#retention.get(project) ?? RETENTION_DAYS) * DAY; }

  // 같은 ID의 이벤트는 한 번만 넣는다. 보존 기간이 지난 이벤트는 이미 합계로 접었을 수 있어 받지 않는다.
  append(events: readonly CleanEvent[]): Appended {
    const result: Appended = { stored: 0, duplicate: 0, expired: 0 }, fresh: CleanEvent[] = [], now = this.#now();
    if (!events.length) return result;
    const insert = `INSERT INTO events(${COLUMNS.join(", ")}, received_at) VALUES(${COLUMNS.map(() => "?").join(", ")}, ?) ON CONFLICT(id) DO NOTHING`;
    this.#transaction(() => {
      for (const e of events) {
        if (e.at < this.#cutoff(e.project) || e.at > now + DAY) { result.expired++; continue; }
        const values = COLUMNS.map((c) => (e as unknown as Record<string, Value | undefined>)[c] ?? null);
        if (this.#run(insert, ...values, now)) { result.stored++; fresh.push(e); } else result.duplicate++;
      }
      for (const [session, list] of Map.groupBy(fresh, (e) => e.session)) this.#update(session, list);
    });
    for (const e of fresh) { this.#sessions.set(e.session, e.project); if (e.client === "codex" && e.agent) this.#agents.set(e.agent, e.session); }
    return result;
  }

  // 새 이벤트가 영향을 주는 턴과 호출만 다시 계산한다.
  #update(session: string, fresh: CleanEvent[]) {
    const { project, client } = fresh[0]!, turns = new Set<string>(), orphans = new Set<string>();
    for (const e of fresh) {
      if (e.turn) turns.add(e.turn);
      if (!e.call) continue;
      const home = this.#home(session, e.call);
      if (home) turns.add(home); else orphans.add(e.call);
    }
    // 세션이 끝나거나 다음 턴이 시작되면 끝을 모르던 턴의 상태가 바뀔 수 있다.
    if (fresh.some((e) => /^(session\.(closed|ended)|turn\.started|agent\.started|tool\.background_ended)$/.test(e.kind))) {
      for (const r of this.#all("SELECT key FROM turns WHERE session = ? AND settled = 0", session)) turns.add(r.key as string);
      if (fresh.some((e) => /^session\.(closed|ended)$/.test(e.kind))) for (const r of this.#all("SELECT key FROM calls WHERE session = ? AND turn IS NULL", session)) if (!this.#home(session, r.key as string)) orphans.add(r.key as string); // 이번에 턴을 알게 된 호출은 뺀다
    }
    // Codex의 턴이 무엇으로 시작했는지는 그 앞에 온 훅에도 달려 있다. 앞선 훅이 뒤늦게 오면 다시 본다.
    const oldest = client === "codex" ? fresh.reduce((a, e) => e.source === "hook" ? Math.min(a, e.at) : a, Infinity) : Infinity;
    if (oldest < Infinity) for (const r of this.#all("SELECT key FROM turns WHERE session = ? AND agent IS NULL AND last_at >= ?", session, oldest)) turns.add(r.key as string);
    this.#session(session, project, client);
    this.#derive(session, project, client, turns, orphans);
  }

  // 호출이 속한 턴. 백그라운드 완료 알림은 다른 턴에서 오므로 근거로 쓰지 않는다.
  // +at: 시각 색인으로 줄을 세우지 못하게 한다. 그 색인을 고르면 세션의 이벤트를 처음부터 훑는다.
  #home(session: string, call: string) {
    return (this.#get("SELECT turn FROM events WHERE session = ? AND call = ? AND turn IS NOT NULL AND kind <> 'tool.background_ended' ORDER BY +at, id LIMIT 1", session, call)?.turn as string | undefined) ?? null;
  }

  #derive(session: string, project: string, client: Client, turns: Iterable<string>, orphans: Iterable<string>) {
    for (const turn of turns) {
      const own = this.#all("SELECT * FROM events WHERE session = ? AND turn = ?", session, turn) as unknown as Row[];
      this.#run("DELETE FROM alerts WHERE session = ? AND turn = ?", session, turn);
      if (!own.length) { this.#run("DELETE FROM turns WHERE session = ? AND key = ?", session, turn); this.#run("DELETE FROM calls WHERE session = ? AND turn = ?", session, turn); this.#written.clear(); continue; }
      // 이 턴의 호출인데 다른 턴으로, 또는 턴을 모르는 채로 온 이벤트까지 모은다
      const calls = JSON.stringify([...new Set(own.filter((e) => e.call && e.kind !== "tool.background_ended").map((e) => e.call))]);
      const events = [...own, ...this.#all("SELECT * FROM events WHERE session = ? AND call IN (SELECT value FROM json_each(?)) AND turn IS NOT ?", session, calls, turn) as unknown as Row[]];
      const active = events.reduce((a, e) => e.source === "hook" ? Math.max(a, e.at) : a, 0), start = own.reduce((a, e) => Math.min(a, e.at), Infinity);
      const closed = !!this.#get("SELECT 1 FROM events WHERE session = ? AND kind IN ('session.closed', 'session.ended') AND at >= ? LIMIT 1", session, active);
      const superseded = !!this.#get("SELECT 1 FROM events WHERE session = ? AND kind IN ('turn.started', 'tool.background_ended') AND turn <> ? AND at > ? AND turn NOT IN (SELECT turn FROM events WHERE session = ? AND kind = 'agent.started' AND client = 'codex' AND turn IS NOT NULL) LIMIT 1", session, turn, start, session);
      // 수집용 서버는 세션에 붙을 때 첫 훅과 같은 시각으로 session.attached를 남긴다. 그 시각이 이 턴의 첫 훅과 같으면 일하는 도중에 붙은 것이다.
      const first = client === "codex" ? own.reduce((a, e) => e.source === "hook" ? Math.min(a, e.at) : a, Infinity) : Infinity;
      const watched = first < Infinity && !this.#get("SELECT 1 FROM events WHERE session = ? AND kind = 'session.attached' AND at = ? LIMIT 1", session, first) && !!this.#get("SELECT 1 FROM events WHERE session = ? AND at < ? AND source = 'hook' LIMIT 1", session, first);
      const out = deriveTurn(turn, events, { closed, superseded, watched });
      this.#put("turns", session, project, client, out.turn as unknown as Record<string, Value>, TURN_COLUMNS);
      for (const c of out.calls) this.#call(session, project, client, c);
      for (const key of out.hidden) this.#forget(session, key);
      for (const a of detect(out.turn, out.calls, own.map((e) => e.at), this.#now())) this.#run(`INSERT INTO alerts(session, project, client, turn, ${ALERT_NAMES.join(", ")}) VALUES(?, ?, ?, ?, ${ALERT_NAMES.map(() => "?").join(", ")})`, session, project, client, turn, ...ALERT_NAMES.map((n) => a[n]));
    }
    for (const call of orphans) {
      const events = this.#all("SELECT * FROM events WHERE session = ? AND call = ?", session, call) as unknown as Row[];
      const closed = !!this.#get("SELECT 1 FROM events WHERE session = ? AND kind IN ('session.closed', 'session.ended') AND at >= ? LIMIT 1", session, Math.max(...events.map((e) => e.at), 0));
      const row = events.length ? deriveOrphan(call, events, closed) : null;
      if (row) this.#call(session, project, client, row); else this.#forget(session, call);
    }
  }
  // 아무 신호가 오지 않아도 시간이 지나면 이상이 되는 것(승인 대기, 끊긴 신호)이 있다. 진행 중인데 조용한 턴만 다시 본다. 새로 걸린 것이 있는 세션을 돌려준다.
  recheck(): string[] {
    const now = this.#now(), count = (session: string, turn: string) => this.#get("SELECT count(*) AS n FROM alerts WHERE session = ? AND turn = ?", session, turn)!.n as number;
    const quiet = this.#all("SELECT session, key, project, client FROM turns t WHERE outcome = 'running' AND last_at BETWEEN ? AND ? AND NOT EXISTS(SELECT 1 FROM alerts a WHERE a.session = t.session AND a.turn = t.key AND a.rule = 'silent' AND a.ended_at IS NULL)", now - DAY, now - Math.min(LIMITS.waiting, LIMITS.silent) / 2);
    return quiet.length ? this.#transaction(() => quiet.flatMap((t) => { const [session, turn] = [t.session as string, t.key as string], before = count(session, turn); this.#derive(session, t.project as string, t.client as Client, [turn], []); return count(session, turn) > before ? [session] : []; })) : [];
  }
  #call(session: string, project: string, client: Client, row: CallRow) {
    const id = `${session}:${row.key}`, before = this.#written.get(id);
    if (before && CALL_NAMES.every((n) => before[n] === row[n])) return;
    this.#put("calls", session, project, client, row as unknown as Record<string, Value>, CALL_COLUMNS);
    if (this.#written.size >= 20_000) this.#written.clear();
    this.#written.set(id, row);
  }
  #forget(session: string, key: string) { this.#run("DELETE FROM calls WHERE session = ? AND key = ?", session, key); this.#written.delete(`${session}:${key}`); }
  #put(table: "turns" | "calls", session: string, project: string, client: Client, row: Record<string, Value>, definition: Record<string, string>) {
    const names = Object.keys(definition);
    this.#run(`INSERT INTO ${table}(session, project, client, ${names.join(", ")}) VALUES(?, ?, ?, ${names.map(() => "?").join(", ")}) ON CONFLICT(session, key) DO UPDATE SET ${names.filter((n) => n !== "key").map((n) => `${n} = excluded.${n}`).join(", ")}`, session, project, client, ...names.map((n) => row[n] ?? null));
  }

  // 세션을 처음 볼 때 프로젝트 안에서 다음 번호를 붙인다. 지운 세션의 번호는 다시 쓰지 않는다.
  #number(session: string, project: string): number {
    const known = this.#get("SELECT number FROM sessions WHERE key = ?", session)?.number;
    return (known ?? this.#get("UPDATE projects SET last_number = last_number + 1 WHERE id = ? RETURNING last_number AS n", project)?.n ?? this.#get("SELECT coalesce(max(number), 0) + 1 AS n FROM sessions WHERE project = ?", project)!.n) as number;
  }
  #session(session: string, project: string, client: Client, number = this.#number(session, project)) {
    // 처음과 마지막은 색인의 양 끝에서 찾는다. min과 max로 물으면 세션의 이벤트를 모두 훑는다.
    const edge = (only: string, order: "ASC" | "DESC") => (this.#get(`SELECT at FROM events WHERE session = ? AND ${only} ORDER BY at ${order} LIMIT 1`, session)?.at as number | undefined) ?? null, seen = "kind NOT IN ('session.closed', 'session.ended')";
    const closed = this.#get("SELECT max(at) AS at FROM events WHERE session = ? AND kind IN ('session.closed', 'session.ended')", session)!.at as number | null;
    const active = edge("source = 'hook' AND kind <> 'session.ended'", "DESC") ?? 0;
    const about = (name: "client_version" | "surface") => (this.#get(`SELECT ${name} AS v FROM events WHERE session = ? AND kind IN ('session.attached', 'session.described') AND ${name} IS NOT NULL ORDER BY +at DESC, id DESC LIMIT 1`, session)?.v as string | undefined) ?? null;
    const first = edge(seen, "ASC") ?? closed!, latest = edge(seen, "DESC") ?? closed!;
    this.#run("INSERT INTO sessions(key, project, client, client_version, surface, started_at, last_at, closed_at, number) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET client_version = excluded.client_version, surface = excluded.surface, started_at = excluded.started_at, last_at = excluded.last_at, closed_at = excluded.closed_at",
      session, project, client, about("client_version"), about("surface"), first, latest, closed !== null && closed >= active ? closed : null, number);
  }

  // 저장한 이벤트만으로 전부 다시 계산한다. 세션 번호는 이벤트에 없으므로 그대로 옮긴다.
  rebuild() {
    this.#transaction(() => {
      const numbers = new Map(this.#all("SELECT key, number FROM sessions").map((r) => [r.key as string, r.number as number]));
      this.db.exec("DELETE FROM alerts; DELETE FROM calls; DELETE FROM turns; DELETE FROM sessions;"); this.#written.clear();
      for (const s of this.#all("SELECT DISTINCT session, project, client FROM events")) {
        const session = s.session as string, project = s.project as string, client = s.client as Client;
        const turns = this.#all("SELECT DISTINCT turn FROM events WHERE session = ? AND turn IS NOT NULL", session).map((r) => r.turn as string);
        const orphans = this.#all("SELECT DISTINCT call FROM events WHERE session = ? AND call IS NOT NULL", session).map((r) => r.call as string).filter((c) => !this.#home(session, c));
        this.#session(session, project, client, numbers.get(session));
        this.#derive(session, project, client, turns, orphans);
      }
      this.setMeta("rules", RULES_VERSION);
    });
  }

  // 보존 기간이 지난 턴을 일별 합계로 접고 지운다. 접기와 지우기가 한 트랜잭션이라 두 번 세지 않는다.
  purge(): { turns: number; events: number; totals: number } {
    const done = { turns: 0, events: 0, totals: 0 }; this.#written.clear();
    this.#transaction(() => {
      for (const { id } of this.#all("SELECT DISTINCT project AS id FROM sessions")) {
        const project = id as string, cutoff = this.#cutoff(project);
        const add = (at: number, client: Value, type: string, name: Value, errors: number, sums: Record<string, Value>) => this.#run(
          `INSERT INTO daily_totals(date, project, client, type, name, count, errors, ${SUMS.join(", ")}) VALUES(?, ?, ?, ?, ?, 1, ?, ${SUMS.map(() => "?").join(", ")}) ON CONFLICT(date, project, client, type, name) DO UPDATE SET count = count + 1, errors = errors + excluded.errors, ${SUMS.map((t) => `${t} = CASE WHEN excluded.${t} IS NULL THEN ${t} ELSE coalesce(${t}, 0) + excluded.${t} END`).join(", ")}`,
          localDate(at), project, client, type, name ?? "", errors, ...SUMS.map((t) => sums[t] ?? (t === "completed" || t === "measured" ? 0 : null)));
        const fold = (c: Record<string, Value>, fallback: number) => {
          const done = c.type === "model" && c.outcome === "success" ? 1 : 0;
          add((c.ended_at ?? c.started_at ?? fallback) as number, c.client!, c.type as string, c.name!, c.outcome === "error" ? 1 : 0, c.type === "model" ? { ...c, completed: done, measured: done && c.input_tokens !== null ? 1 : 0 } : {});
        };
        for (const t of this.#all("SELECT * FROM turns WHERE project = ? AND last_at < ?", project, cutoff)) {
          const session = t.session as string, turn = t.key as string;
          for (const c of this.#all("SELECT * FROM calls WHERE session = ? AND turn = ?", session, turn)) fold(c, t.started_at as number);
          add(t.started_at as number, t.client!, "turn", t.trigger!, t.outcome === "error" ? 1 : 0, {});
          done.events += this.#run("DELETE FROM events WHERE session = ? AND turn IS NULL AND call IN (SELECT DISTINCT call FROM events WHERE session = ? AND turn = ? AND call IS NOT NULL AND kind <> 'tool.background_ended')", session, session, turn);
          done.events += this.#run("DELETE FROM events WHERE session = ? AND turn = ?", session, turn);
          for (const table of ["calls", "alerts"]) this.#run(`DELETE FROM ${table} WHERE session = ? AND turn = ?`, session, turn);
          this.#run("DELETE FROM turns WHERE session = ? AND key = ?", session, turn);
          done.turns++;
        }
        for (const c of this.#all("SELECT * FROM calls WHERE project = ? AND turn IS NULL AND coalesce(ended_at, started_at, 0) < ?", project, cutoff)) {
          fold(c, cutoff);
          done.events += this.#run("DELETE FROM events WHERE session = ? AND call = ?", c.session!, c.key!);
          this.#run("DELETE FROM calls WHERE session = ? AND key = ?", c.session!, c.key!);
        }
        done.events += this.#run("DELETE FROM events WHERE project = ? AND turn IS NULL AND call IS NULL AND at < ?", project, cutoff);
        for (const s of this.#all("SELECT key, client FROM sessions WHERE project = ? AND started_at < ?", project, cutoff)) {
          if (this.#get("SELECT 1 FROM events WHERE session = ? LIMIT 1", s.key!)) this.#session(s.key as string, project, s.client as Client);
          else { this.#run("DELETE FROM sessions WHERE key = ?", s.key!); this.#sessions.delete(s.key as string); }
        }
      }
      for (const { id } of this.#all("SELECT DISTINCT project AS id FROM steps")) done.events += this.#run("DELETE FROM steps WHERE project = ? AND at < ?", id!, this.#cutoff(id as string));
      this.#run("DELETE FROM notices WHERE at < ?", this.#now() - 40 * DAY);
      const oldest = new Date(this.#now()); oldest.setMonth(oldest.getMonth() - TOTALS_MONTHS);
      done.totals = this.#run("DELETE FROM daily_totals WHERE date < ?", localDate(oldest.getTime()));
      this.#run("DELETE FROM gaps WHERE ended_at < ?", this.#now() - Math.max(RETENTION_DAYS, ...this.#retention.values()) * DAY);
    });
    if (done.events || done.totals) this.scrub();
    return done;
  }

  deleteProject(project: string): number {
    this.#written.clear();
    const n = this.#transaction(() => {
      const events = this.#run("DELETE FROM events WHERE project = ?", project);
      for (const table of ["calls", "turns", "sessions", "daily_totals", "alerts", "notices", "steps"]) this.db.exec(`DELETE FROM ${table} WHERE project = '${project.replaceAll("'", "''")}'`);
      this.#run("DELETE FROM projects WHERE id = ?", project);
      return events;
    });
    for (const [s, p] of this.#sessions) if (p === project) this.#sessions.delete(s);
    for (const [a, s] of this.#agents) if (!this.#sessions.has(s)) this.#agents.delete(a);
    this.#retention.delete(project);
    this.scrub();
    return n;
  }
  // 내부 단계는 부른 쪽의 호출과 따로 저장하고, 읽을 때 호출 ID로 잇는다. 어느 쪽이 먼저 와도 되고, 이을 호출이 없으면 없는 대로 남는다.
  addSteps(steps: readonly Step[]): number {
    const now = this.#now(), fresh = steps.filter((s) => this.#retention.has(s.project) && s.at >= this.#cutoff(s.project) && s.at <= now + DAY);
    return fresh.length ? this.#transaction(() => fresh.reduce((n, s) => n + this.#run(`INSERT INTO steps(${STEP_NAMES.join(", ")}) VALUES(${STEP_NAMES.map(() => "?").join(", ")}) ON CONFLICT(step) DO NOTHING`, ...STEP_NAMES.map((k) => s[k] ?? null)), 0)) : 0;
  }

  // 이 단계들을 부른 세션. 단계는 보통 그 호출이 끝나기 전에 오므로 최근에 움직인 세션만 본다.
  sessionsWith(steps: readonly Step[]): Set<string> {
    const out = new Set<string>();
    for (const [project, list] of Map.groupBy(steps, (s) => s.project)) for (const { session } of this.#all("SELECT DISTINCT session FROM calls WHERE session IN (SELECT key FROM sessions WHERE project = ? ORDER BY last_at DESC LIMIT 20) AND key IN (SELECT value FROM json_each(?))", project, JSON.stringify([...new Set(list.flatMap((s) => s.call ?? []))]))) out.add(session as string);
    return out;
  }

  // 같은 알림을 두 번 보내지 않도록 보낸 것을 적어 둔다. 여러 프로젝트를 모은 알림이면 project는 null이다.
  noticed(name: string): boolean { return !!this.#get("SELECT 1 FROM notices WHERE name = ?", name); }
  notice(name: string, project: string | null = null) { this.#run("INSERT INTO notices(name, project, at) VALUES(?, ?, ?) ON CONFLICT(name) DO NOTHING", name, project, this.#now()); }

  // 지운 내용이 WAL 파일에도 남지 않게 본 파일로 옮기고 비운다.
  scrub() { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); }

  addGap(started_at: number, ended_at: number, dropped = 0) { this.#run("INSERT INTO gaps(started_at, ended_at, dropped) VALUES(?, ?, ?)", started_at, ended_at, dropped); }

  // status와 doctor가 쓰는 요약
  summary(since: number) {
    return {
      projects: this.#all(`SELECT p.id, p.alias,
        (SELECT count(*) FROM sessions s WHERE s.project = p.id AND s.last_at >= ?1) AS sessions,
        (SELECT count(*) FROM turns t WHERE t.project = p.id AND t.started_at >= ?1 AND t.trigger = 'user') AS requests,
        (SELECT count(*) FROM calls c WHERE c.project = p.id AND c.type = 'tool' AND coalesce(c.ended_at, c.started_at) >= ?1) AS calls,
        (SELECT count(*) FROM calls c WHERE c.project = p.id AND c.type = 'tool' AND c.outcome = 'error' AND coalesce(c.ended_at, c.started_at) >= ?1) AS errors,
        (SELECT max(last_at) FROM sessions s WHERE s.project = p.id) AS last_at FROM projects p ORDER BY p.created_at`, since),
      signals: this.#all("SELECT client, source, count(*) AS count, max(received_at) AS last_at FROM events WHERE source <> 'collector' GROUP BY client, source ORDER BY client, source"),
      // 제품마다 마지막으로 끝난 턴에 OTel이 하나라도 왔는지. 신호가 늦게 오는 시간을 빼려고 끝나고 5초가 지난 턴만 본다
      latest: this.#all(`SELECT t.client, t.ended_at, EXISTS(SELECT 1 FROM events e WHERE e.session = t.session AND e.source = 'otel' AND e.at >= t.started_at) AS otel
        FROM (SELECT client, session, started_at, max(ended_at) AS ended_at FROM turns WHERE ended_at <= ? GROUP BY client) t ORDER BY t.client`, this.#now() - 5_000),
      gaps: this.#all("SELECT started_at, ended_at, dropped FROM gaps ORDER BY ended_at DESC LIMIT 5"),
    };
  }
  check(): boolean { return (this.db.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check === "ok"; }
  close() { this.#cache.clear(); try { this.scrub(); } finally { this.db.close(); } }
}
