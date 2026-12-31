// 수집기. PC에 하나만 뜨고, 루프백 주소에서만 받으며, 저장소에 쓰는 유일한 프로세스다.
import { timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyRequest } from "fastify";
import type { Connection } from "./api.ts";
import type { Status } from "./control.ts";
import { HEADER, VERSION, homePath, isActive, paths, wasOff, watchConfig, type Config } from "./config.ts";
import { parseEvent, parseStep, type CleanEvent, type Client } from "./events.ts";
import { createFilter, logRecords, type Filter, type Filtered } from "./filter.ts";
import { randomEventId } from "./ids.ts";
import { readState } from "./install/files.ts";
import { createNotifier, type NotifierOptions } from "./notify.ts";
import { LOST_FILE, SEGMENT } from "./outbox.ts";
import { Store, type Appended } from "./store.ts";
import { attachWeb } from "./web.ts";

const HOLD_MS = 30_000, HOLD_MAX = 5_000; // 훅보다 먼저 온 OTel을 기다려 주는 시간과 개수
const ALIVE_MS = 10_000, HOUR = 3_600_000, CLOSE_MS = 3_000;
const RECHECK_MS = 30_000; // 아무 신호가 없어도 시간이 지나면 이상이 되는 것(승인 대기, 끊긴 신호)을 다시 보는 간격
const NOTIFY_MS = 15_000; // 휴대폰으로 보낼 것이 생겼는지 보는 간격
const UNSEEN_MS = 30_000; // 살아 있는 수집용 서버가 다시 연결하는 간격(최대 15초)보다 넉넉히 길어야 한다

export interface CollectorOptions { home: string; log?: (line: string) => void; batchMs?: number; scanMs?: number; recheckMs?: number; notifyMs?: number; send?: NotifierOptions["send"]; closeMs?: number; unseenMs?: number; now?: () => number; webDir?: string }
interface Held { event: Filtered; thread: string | null; until: number }

export async function startCollector({ home, log = () => {}, batchMs = 40, scanMs = 5_000, recheckMs = RECHECK_MS, notifyMs = NOTIFY_MS, send, closeMs = CLOSE_MS, unseenMs = UNSEEN_MS, now = Date.now, webDir = fileURLToPath(new URL("./web/", import.meta.url)) }: CollectorOptions) {
  const file = paths(home), readConfig = watchConfig(home), first = readConfig();
  if (!first) throw new Error("설정이 없습니다. 먼저 loopscope init을 실행하세요.");
  mkdirSync(file.outbox, { recursive: true, mode: 0o700 });

  const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024, keepAliveTimeout: 0, forceCloseConnections: true, onProtoPoisoning: "remove", onConstructorPoisoning: "remove" });
  // 포트를 먼저 잡는다. 이미 다른 수집기가 떠 있으면 저장소를 열지 않고 끝낸다.
  let store: Store | null = null, stopping = false;
  type Link = { intake: string; client: Client | "server"; sessions: Set<string> }; // server: 계측 SDK를 쓰는 서버. 자기를 부른 세션을 모른다
  const links = new Map<Socket, Link>(); // 수집용 서버마다 연결 하나
  let config: Config = first, filter: Filter = createFilter({ secret: Buffer.from(first.secret, "hex"), names: first.names });
  const current = () => {
    const c = readConfig();
    if (c && c !== config) {
      const was = config, at = now();
      config = c; filter = createFilter({ secret: Buffer.from(c.secret, "hex"), names: c.names }); store?.syncProjects(c.projects);
      // 기록을 끄면 그 뒤는 볼 수 없으므로, 열려 있던 세션은 끈 시각에 관찰이 끝난 것으로 남긴다.
      const ended: CleanEvent[] = [];
      for (const { client, sessions } of links.values()) if (client !== "server") for (const session of sessions) {
        const project = store?.projectOf(session), p = c.projects.find((x) => x.id === project);
        if (project && p && isActive(was, project, at) && !isActive(c, project, at)) ended.push({ id: randomEventId(), project, client, source: "collector", kind: "session.closed", at: Math.min(p.off_at ?? at, c.paused_at ?? at), session });
      }
      if (ended.length && !stopping) void save(ended);
      web.notify("all");
    }
    return config;
  };

  // ── 저장: 짧게 모았다가 한 트랜잭션으로 넣고, 커밋한 뒤에 답한다 ──
  let queue: CleanEvent[] = [], waiting: ((r: Appended | null) => void)[] = [], timer: NodeJS.Timeout | null = null, cost = 0;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    const events = queue, done = waiting;
    if (!events.length) { for (const f of done) f({ stored: 0, duplicate: 0, expired: 0 }); waiting = []; return; }
    queue = []; waiting = [];
    let result: Appended | null = null;
    const started = performance.now();
    try { result = store!.append(events); } catch (e) { log(`저장 실패: ${(e as Error).name} ${(e as { errcode?: number }).errcode ?? ""}`); }
    cost = performance.now() - started;
    for (const f of done) f(result);
    if (result?.stored) { web.notify(new Set(events.map((e) => e.session))); release(); }
  };
  const save = (events: CleanEvent[]) => new Promise<Appended | null>((ok) => {
    queue.push(...events); waiting.push(ok);
    if (queue.length >= 1000) flush();
    else timer ??= setTimeout(flush, Math.min(1000, Math.max(batchMs, cost * 4))); // 계산이 오래 걸리는 큰 턴에서는 덜 자주 저장한다
  });

  // ── OTel: 훅으로 확인한 세션의 것만 저장한다 ──
  let held: Held[] = [], dropped = 0;
  const described = new Set<string>();
  const settle = ({ event, thread }: { event: Filtered; thread: string | null }): CleanEvent | null => {
    let e = event, project = store!.projectOf(event.session);
    if (!project && thread) {
      const parent = store!.parentOf(thread); // Codex의 하위 에이전트는 별도 대화로 온다. 부모 세션에 붙인다.
      if (parent) { project = store!.projectOf(parent); e = { ...event, session: parent, agent: thread }; }
    }
    return project ? { ...e, project } : null;
  };
  const admit = (list: { event: Filtered; thread: string | null }[]) => {
    const out: CleanEvent[] = [];
    for (const item of list) {
      const e = settle(item);
      if (!e) { held.push({ ...item, until: now() + HOLD_MS }); continue; }
      if (!isActive(config, e.project, e.at) || wasOff(config, e.project, e.at, now())) continue;
      if (e.kind === "session.described") { if (e.agent || described.has(e.id)) continue; described.add(e.id); }
      const clean = parseEvent(e);
      if (clean) out.push(clean);
    }
    if (held.length > HOLD_MAX) dropped += held.splice(0, held.length - HOLD_MAX).length;
    return out;
  };
  // 새 세션이나 에이전트가 확인되면 기다리던 OTel을 다시 본다.
  const release = () => {
    if (!held.length) return;
    const known = held.filter((h) => settle(h));
    if (!known.length) return;
    const set = new Set(known); held = held.filter((h) => !set.has(h));
    void save(admit(known));
  };

  // ── 연결: 수집용 서버가 세션마다 연결을 열어 두므로, 끊기면 그 세션의 프로세스가 끝난 것이다 ──
  const lost = (socket: Socket) => {
    const link = links.get(socket), at = now();
    links.delete(socket);
    if (link && !stopping) confirm(link, at);
  };
  // 연결만 끊긴 세션은 곧 다시 연결한다. 그 시간을 준 뒤에도 연결이 없으면 끝난 것으로 본다.
  // 수집기가 바쁘거나 절전 상태여서 멈춰 있던 동안에는 새 연결을 볼 수 없다. 짧게 나누어 기다려서 그 시간을 세지 않는다.
  const confirm = (link: Link, at: number, left = closeMs) => {
    setTimeout(() => {
      if (stopping) return;
      if (left > 100) return confirm(link, at, left - 100);
      void drain(link.intake).then(() => { // 보내지 못하고 죽었을 수 있으므로 보관 파일부터 읽는다
        const open = new Set([...links.values()].flatMap((l) => [...l.sessions]));
        const events: CleanEvent[] = [];
        for (const session of link.sessions) {
          const project = store?.projectOf(session);
          if (link.client !== "server" && !open.has(session) && project && isActive(config, project, at)) events.push({ id: randomEventId(), project, client: link.client, source: "collector", kind: "session.closed", at, session });
        }
        if (events.length && !stopping) void save(events);
      });
    }, Math.min(left, 100));
  };

  // PC나 수집기가 꺼진 사이에 끝난 세션은 끊기는 순간을 볼 수 없다. 연결 없이 남아 있으면 마지막 활동 시각에 관찰이 끝난 것으로 닫는다.
  // 살아 있던 세션을 잘못 닫아도 다음 훅이 오면 닫힌 시각보다 뒤의 활동이 생겨 저절로 되돌아간다.
  const sweep = () => {
    if (stopping || !store || performance.now() - ready < unseenMs) return;
    const open = new Set([...links.values()].flatMap((l) => [...l.sessions])), events: CleanEvent[] = [];
    for (const s of store.openSessions()) {
      if (open.has(s.key)) continue;
      const { at, received_at } = store.lastSeen(s.key);
      if (at !== null && now() - (received_at ?? 0) >= unseenMs) events.push({ id: randomEventId(), project: s.project, client: s.client, source: "collector", kind: "session.closed", at, session: s.key });
    }
    if (events.length) void save(events);
  };

  // ── 보관 파일: 이름을 바꿔 가져온 뒤 읽는다. 주인이 살아 있어도 새 파일에 이어 쓰므로 잃는 것이 없다 ──
  let draining: Promise<unknown> = Promise.resolve();
  const drain = (intake?: string, minAge = 0): Promise<void> => (draining = draining.then(() => collect(intake, minAge)).catch((e: Error) => log(`보관 파일 처리 실패: ${e.name}`))) as Promise<void>;
  async function collect(intake: string | undefined, minAge: number) {
    const taken: string[] = [];
    let names: string[];
    try { names = readdirSync(file.outbox); } catch { return; }
    for (const f of names) {
      const path = join(file.outbox, f), owner = SEGMENT.exec(f)?.[1];
      if (f.endsWith(".importing")) { taken.push(path); continue; } // 지난번에 읽다가 멈춘 파일
      if (f !== LOST_FILE && (!owner || (intake && owner !== intake))) continue;
      try { if (now() - statSync(path).mtimeMs < minAge) continue; const to = `${path}.${process.pid}.importing`; renameSync(path, to); taken.push(to); } catch { /* 그사이 주인이 보내고 지웠다 */ }
    }
    if (!taken.length) return;
    await new Promise((ok) => setTimeout(ok, 100)); // 이름을 바꾸기 직전에 열린 파일에 쓰던 것이 끝나기를 기다린다
    for (const path of taken) {
      let text: string;
      try { text = readFileSync(path, "utf8"); } catch { continue; }
      const rows = text.split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as unknown] : []; } catch { return []; } }); // 마지막 줄은 쓰다 만 것일 수 있다
      if (path.includes(LOST_FILE)) for (const r of rows as { at?: unknown; lost?: unknown }[]) { if (Number.isSafeInteger(r.at) && Number.isSafeInteger(r.lost)) store!.addGap(r.at as number, r.at as number, r.lost as number); }
      else if (!await accept(rows)) return; // 저장하지 못했으면 파일을 남겨 다음에 다시 한다
      rmSync(path, { force: true });
    }
  }
  const accept = async (rows: unknown[]): Promise<Pick<Appended, "stored" | "duplicate" | "expired"> | null> => {
    const events = rows.map(parseEvent).filter((e) => e !== null).filter((e) => e.source === "hook" && isActive(config, e.project, e.at)), steps = rows.map(parseStep).filter((s) => s !== null).filter((s) => isActive(config, s.project, s.at));
    if (!steps.length) return events.length ? await save(events) : { stored: 0, duplicate: 0, expired: 0 };
    let stored = 0; try { stored = store!.addSteps(steps); } catch (e) { log(`단계 저장 실패: ${(e as Error).name} ${(e as { errcode?: number }).errcode ?? ""}`); return null; }
    if (stored) { const sessions = store!.sessionsWith(steps); if (sessions.size) web.notify(sessions); }
    const rest = events.length ? await save(events) : { stored: 0, duplicate: 0, expired: 0 };
    return rest && { stored: stored + rest.stored, duplicate: steps.length - stored + rest.duplicate, expired: rest.expired };
  };

  // ── 요청 ──
  const authorized = (r: FastifyRequest) => {
    const given = Buffer.from(String(r.headers[HEADER] ?? "")), key = Buffer.from(current().key);
    return given.length === key.length && timingSafeEqual(given, key);
  };
  app.addHook("onRequest", async (request, reply) => {
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(request.headers.host ?? "")) return reply.code(403).send();
    if (request.routeOptions.config?.access) { const code = web.allow(request); if (code !== null) return reply.code(code).send(); }
    // 브라우저가 연 웹페이지에서 오는 요청을 막는다. 두 제품과 CLI는 Origin을 보내지 않는다.
    else if (request.headers.origin !== undefined) return reply.code(403).send();
    else if (!authorized(request)) return reply.code(401).send();
    if (stopping || !store) return reply.code(503).send();
  });
  app.setErrorHandler((error: { statusCode?: number; name?: string }, _request, reply) => { const code = error.statusCode ?? 500; if (code >= 500) log(`요청 처리 실패: ${error.name}`); void reply.code(code).send(); });
  app.setNotFoundHandler((_request, reply) => { void reply.code(404).send(); });

  app.post("/ingest", async (request, reply) => {
    const body = request.body as { intake?: unknown; client?: unknown; sessions?: unknown; events?: unknown } | null, socket = request.raw.socket;
    if (typeof body?.intake !== "string" || !/^[0-9a-f]{16}$/.test(body.intake) || (body.client !== "claude" && body.client !== "codex" && body.client !== "server") || !Array.isArray(body.events)) return reply.code(400).send();
    if (!links.has(socket)) { links.set(socket, { intake: body.intake, client: body.client, sessions: new Set() }); socket.once("close", () => lost(socket)); }
    const link = links.get(socket)!;
    for (const s of link.client !== "server" && Array.isArray(body.sessions) ? body.sessions : []) if (typeof s === "string" && /^s_[0-9a-f]{16}$/.test(s)) link.sessions.add(s);
    const result = await accept(body.events);
    return result ?? reply.code(503).send();
  });

  app.post("/otlp/v1/logs", async (request) => {
    const list: { event: Filtered; thread: string | null }[] = [];
    for (const { client, version, at, name, attrs } of logRecords(request.body)) {
      if (!client) continue;
      const e = filter.otel(client, at, name, attrs);
      if (e) list.push(e);
      const about = filter.described(client, at, attrs, version ?? attrs["app.version"]);
      if (about && !described.has(about.id)) list.push({ event: about, thread: filter.id("a", attrs["conversation.id"]) });
    }
    const events = admit(list);
    if (events.length) await save(events);
    return {};
  });
  app.post("/otlp/v1/*", async () => ({})); // 켜지 않은 신호가 와도 읽지 않고 받은 것으로 한다

  const midnight = () => new Date(now()).setHours(0, 0, 0, 0), openSessions = () => new Set([...links.values()].flatMap((l) => [...l.sessions])).size;
  app.get("/v1/status", async () => {
    flush();
    return { version: VERSION, pid: process.pid, started_at: startedAt, sessions_open: openSessions(), held: held.length, held_dropped: dropped, notify: notifier.status(), ...store!.summary(midnight()) };
  });
  app.post("/v1/delete", async (request, reply) => {
    const id = (request.body as { project?: unknown } | null)?.project;
    if (typeof id !== "string" || config.projects.some((p) => p.id === id)) return reply.code(409).send(); // 설정에서 먼저 뺀 프로젝트만 지운다
    await drain(); flush();
    const events = store!.deleteProject(id); web.notify("all");
    return { events };
  });
  app.post("/v1/stop", async () => { setTimeout(() => void stop(), 50); return { pid: process.pid }; });

  const alerting = (): Connection["notify"] => { if (!config.notify) return null; const { on_at, echoloop: _, ...chosen } = config.notify; return { on: on_at !== null, ...chosen, ...notifier.status() }; }; // 파일 위치는 화면에 주지 않는다
  const web = attachWeb(app, {
    file: file.db, dir: webDir, now, config: current,
    connection: () => {
      const s = store!.summary(midnight()) as unknown as Pick<Status, "projects" | "signals" | "latest" | "gaps">, installed = readState(home);
      const at = (client: Client, source: "hook" | "otel") => s.signals.find((x) => x.client === client && x.source === source)?.last_at ?? null;
      return {
        collector: { version: VERSION, started_at: startedAt, sessions_open: openSessions() }, gaps: s.gaps, notify: alerting(),
        clients: (["claude", "codex"] as const).map((client) => { const l = s.latest.find((x) => x.client === client); return { client, connected: !!installed[client], hook_at: at(client, "hook"), otel_at: at(client, "otel"), latest: l ? { ended_at: l.ended_at, otel: l.otel === 1 } : null }; }),
        projects: s.projects.filter((p) => config.projects.some((x) => x.id === p.id)).map((p) => ({ ...p, recording: isActive(config, p.id, now()), retention_days: config.projects.find((x) => x.id === p.id)!.retention_days })),
      };
    },
  });

  await app.listen({ host: "127.0.0.1", port: first.port });
  const startedAt = now(), ready = performance.now();
  try { store = new Store(file.db, now); } catch (e) { await app.close(); throw e; }
  store.syncProjects(config.projects);
  const notifier = createNotifier({ home, store, config: current, now, log, send });

  // 꺼져 있던 동안의 OTel은 되살릴 수 없으므로 공백으로 남긴다.
  const before = store.meta("alive_at");
  if (before !== null && startedAt - before > 2 * ALIVE_MS) store.addGap(before, startedAt);
  const beat = () => { try { store!.setMeta("alive_at", now()); } catch { /* 다음에 다시 쓴다 */ } };
  const clear = () => { try { const n = store!.purge(); if (n.events) { log(`보존 기간이 지난 턴 ${n.turns}개를 합계로 접음`); web.notify("all"); } } catch (e) { log(`보존 처리 실패: ${(e as Error).name}`); } };
  const recheck = () => { try { const found = store!.recheck(); if (found.length) web.notify(new Set(found)); } catch (e) { log(`다시 보기 실패: ${(e as Error).name}`); } };
  beat(); clear();
  const timers = [
    setInterval(beat, ALIVE_MS), setInterval(clear, HOUR), setInterval(recheck, recheckMs), setInterval(() => void notifier.tick(), notifyMs), setInterval(() => void drain(undefined, 3_000).then(sweep), scanMs),
    setInterval(() => { current(); const t = now(); const keep = held.filter((h) => h.until > t); dropped += held.length - keep.length; held = keep; }, 1_000),
  ];
  await drain();
  log(`시작 (포트 ${first.port})`);

  let ended: Promise<void> | null = null;
  function stop() {
    return (ended ??= (async () => {
      stopping = true;
      for (const t of timers) clearInterval(t);
      await draining; flush();
      web.close(); await app.close(); await notifier.close();
      beat(); store!.close(); log("정지");
    })());
  }
  return { port: first.port, stop, store, notifier, stats: () => ({ held: held.length, dropped, links: links.size }) };
}

if (import.meta.main) {
  const home = homePath(process.argv[2]), file = paths(home).log;
  try { if (statSync(file).size > 1_000_000) writeFileSync(file, ""); } catch { /* 처음 실행 */ }
  const log = (line: string) => { try { appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); } catch { /* 기록하지 못해도 계속한다 */ } };
  // 예상하지 못한 오류로 어긋난 상태에서 계속 돌지 않는다. 저장이 확인되지 않은 훅 이벤트는 보관 파일에 남아 있다.
  for (const event of ["uncaughtException", "unhandledRejection"]) process.on(event, (e: Error) => { log(`예상하지 못한 오류로 종료: ${e?.name}`); process.exit(1); });
  try {
    const c = await startCollector({ home, log });
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void c.stop().then(() => process.exit(0)));
  } catch (e) {
    const busy = (e as { code?: string }).code === "EADDRINUSE";
    log(busy ? "시작하지 못함: 포트를 이미 쓰고 있음" : `시작하지 못함: ${(e as Error).name}`);
    process.exit(busy ? 3 : 1);
  }
}
