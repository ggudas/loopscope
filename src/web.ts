// 브라우저 화면이 쓰는 부분: 화면 파일, 조회, 바뀐 것을 알리는 신호. 읽기만 하며, 저장소도 읽기 전용으로 따로 연다.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SHOWS, type Change, type Connection, type Show } from "./api.ts";
import type { Config } from "./config.ts";
import type { Client } from "./events.ts";
import { Reader } from "./query.ts";

// page: 화면 파일. 기록이 없어 키 없이 준다. enter: 일회용 코드로 화면 키를 받는 곳. view: 화면 키가 있어야 한다. 표시가 없는 주소는 수집용 키가 있어야 한다.
declare module "fastify" { interface FastifyContextConfig { access?: "page" | "enter" | "view" } }

export const VIEW_HEADER = "x-loopscope-view";
const CODE_MS = 120_000, COALESCE_MS = 150, BEAT_MS = 15_000, MAX_STREAMS = 16;
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cross-origin-resource-policy": "same-origin", "cross-origin-opener-policy": "same-origin",
};

// 화면 키로는 조회만 할 수 있다. 수집용 키와 따로 두되, 설정의 비밀값에서 만들어 어디에도 저장하지 않는다.
export const viewKey = (secret: string) => createHmac("sha256", Buffer.from(secret, "hex")).update("loopscope:view").digest("hex").slice(0, 32);
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export interface WebOptions {
  file: string; dir: string; now: () => number; config: () => Config;
  connection: () => Omit<Connection, "now">;
}
interface Stream { raw: ServerResponse; pending: Set<string>; all: boolean; at: number }

export function attachWeb(app: FastifyInstance, { file, dir, now, config, connection }: WebOptions) {
  let reader: Reader | null = null, db: DatabaseSync | null = null;
  const read = () => (reader ??= new Reader((db = new DatabaseSync(file, { readOnly: true, timeout: 3_000 })), now));
  const scope = () => config().projects.map((p) => p.id);

  // ── 확인 ── 다른 웹페이지에서 온 요청은 키가 맞아도 받지 않는다.
  const allow = (request: FastifyRequest): number | null => {
    const access = request.routeOptions.config.access, { origin, host, "sec-fetch-site": site, "sec-fetch-mode": mode } = request.headers;
    if (origin !== undefined && origin !== `http://${host}`) return 403;
    if (site !== undefined && site !== "same-origin" && site !== "none" && !(access === "page" && mode === "navigate")) return 403;
    return access !== "view" || same(String(request.headers[VIEW_HEADER] ?? ""), viewKey(config().secret)) ? null : 401;
  };

  // ── 화면 파일 ──
  const send = async (reply: FastifyReply, name: string) => {
    try {
      const body = await readFile(join(dir, name));
      return reply.headers({ ...HEADERS, "content-type": TYPES[extname(name)] ?? "application/octet-stream", "cache-control": name === "index.html" ? "no-cache" : "public, max-age=31536000, immutable" }).send(body);
    } catch { return reply.code(404).type("text/plain; charset=utf-8").send(name === "index.html" ? "화면 파일이 없습니다. LoopScope를 다시 빌드하세요." : ""); }
  };
  const page = { config: { access: "page" as const } }, view = { config: { access: "view" as const } };
  app.get("/", page, (_request, reply) => send(reply, "index.html"));
  app.get<{ Params: { name: string } }>("/assets/:name", page, (request, reply) => /^[\w-]+(\.[\w-]+)+$/.test(request.params.name) ? send(reply, `assets/${request.params.name}`) : reply.code(404).send());

  // ── 들어오기 ── 주소에는 한 번만 쓸 수 있는 코드를 싣는다. 브라우저 기록이나 프로그램 목록에 키가 남지 않는다.
  const codes = new Map<string, number>();
  const invite = () => {
    for (const [code, until] of codes) if (until <= now()) codes.delete(code);
    if (codes.size >= 20) codes.delete(codes.keys().next().value!);
    const code = randomBytes(16).toString("base64url"); codes.set(code, now() + CODE_MS); return code;
  };
  app.post("/v1/invite", async () => ({ code: invite() }));
  app.post("/v1/enter", { config: { access: "enter" } }, async (request, reply) => {
    const code = (request.body as { code?: unknown } | null)?.code, until = typeof code === "string" ? codes.get(code) : undefined;
    if (until === undefined) return reply.code(403).send();
    codes.delete(code as string);
    return until > now() ? { key: viewKey(config().secret) } : reply.code(403).send();
  });

  // ── 조회 ──
  type Query = Record<string, unknown>;
  const text = (v: unknown) => typeof v === "string" && v !== "" ? v.slice(0, 200) : undefined;
  const whole = (v: unknown, min: number, max: number, or: number) => { const n = v === undefined ? or : Number(v); return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : or; };
  const product = (v: unknown): Client | undefined => v === "claude" || v === "codex" ? v : undefined;
  const range = (q: Query) => { const all = scope(), one = text(q.project); return one === undefined ? all : all.includes(one) ? [one] : null; };
  const answer = (reply: FastifyReply, body: unknown) => { void reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff"); return body ?? reply.code(404).send(); };

  app.get<{ Querystring: Query }>("/v1/sessions", view, async ({ query: q }, reply) => { const s = range(q); return answer(reply, s && read().sessions(s, { client: product(q.client), search: text(q.q), before: text(q.before), limit: whole(q.limit, 1, 200, 20) })); });
  app.get<{ Params: { session: string } }>("/v1/sessions/:session", view, async ({ params }, reply) => answer(reply, read().session(scope(), params.session)));
  app.get<{ Params: { session: string; turn: string }; Querystring: Query }>("/v1/sessions/:session/turns/:turn", view, async ({ params, query: q }, reply) =>
    answer(reply, read().turn(scope(), params.session, params.turn, { show: SHOWS.find((s) => s === q.show) satisfies Show | undefined, offset: q.offset === undefined ? undefined : whole(q.offset, 0, 1e9, 0), around: text(q.around), limit: whole(q.limit, 1, 500, 50) })));
  app.get<{ Querystring: Query }>("/v1/tools", view, async ({ query: q }, reply) => { const s = range(q); return answer(reply, s && read().tools(s, { client: product(q.client), days: whole(q.days, 1, 400, 7) })); });
  app.get<{ Querystring: Query }>("/v1/usage", view, async ({ query: q }, reply) => { const s = range(q); const days = whole(q.days, 1, 400, 7), client = product(q.client), n = config().notify; return answer(reply, s && { ...read().usage(s, { client, days }), ...(days === 1 && !client && s.length === config().projects.length && n && n.on_at !== null && { limit: n.tokens }) }); });
  app.get<{ Querystring: Query }>("/v1/alerts", view, async ({ query: q }, reply) => { const s = range(q); return answer(reply, s && read().alerts(s, { client: product(q.client), days: whole(q.days, 1, 400, 7), limit: whole(q.limit, 1, 500, 100) })); });
  app.get("/v1/connection", view, async (_request, reply) => answer(reply, { now: now(), ...connection() }));

  // ── 바뀐 것 알리기 ── 내용은 싣지 않고 어느 세션이 바뀌었는지만 알린다. 받는 쪽이 느리면 모아 두었다가 한 번에 보낸다.
  const streams = new Set<Stream>();
  let timer: NodeJS.Timeout | null = null;
  const push = () => {
    timer = null;
    for (const s of streams) {
      if ((!s.all && !s.pending.size) || s.raw.writableNeedDrain) continue;
      const change: Change = { sessions: s.all || s.pending.size > 200 ? "all" : [...s.pending], at: s.at };
      s.pending.clear(); s.all = false; s.raw.write(`data: ${JSON.stringify(change)}\n\n`);
    }
  };
  const notify = (sessions: Iterable<string> | "all") => {
    if (!streams.size) return;
    for (const s of streams) { s.at = now(); if (sessions === "all") s.all = true; else for (const id of sessions) s.pending.add(id); }
    timer ??= setTimeout(push, COALESCE_MS);
  };
  app.get("/v1/changes", { ...view, exposeHeadRoute: false }, (_request, reply) => {
    if (streams.size >= MAX_STREAMS) { void reply.code(503).send(); return; }
    reply.hijack();
    const raw = reply.raw, stream: Stream = { raw, pending: new Set(), all: false, at: 0 };
    raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }).write(": 연결됨\n\n");
    raw.on("drain", () => { timer ??= setTimeout(push, 0); }).on("error", () => {}).on("close", () => streams.delete(stream));
    streams.add(stream);
  });
  const beat = setInterval(() => { for (const s of streams) if (!s.raw.writableNeedDrain) s.raw.write(":\n\n"); }, BEAT_MS);

  const close = () => { clearInterval(beat); if (timer) clearTimeout(timer); timer = null; for (const s of streams) s.raw.end(); streams.clear(); db?.close(); db = reader = null; };
  return { allow, notify, close, streams: () => streams.size };
}
