// 같은 기록을 웹과 조회용 서버로 읽어 견주는 시험의 준비. 오래 걸려서 시험은 파일 둘로 나눠 나란히 돌린다.
import { join } from "node:path";
import { expect } from "vitest";
import type { TurnHead, UsageSum } from "../src/api.ts";
import { startCollector } from "../src/collector.ts";
import type { AlertRow } from "../src/detect.ts";
import { clock, createQuery } from "../src/mcp.ts";
import { VIEW_HEADER, viewKey } from "../src/web.ts";
import { Session, heavy, seed } from "../src/demo.ts";
import { freePort, tempDir } from "./helpers.ts";
import { running } from "./lab.ts";

// eslint 없이도 읽기 쉽게, 답은 형식을 정하지 않은 JSON으로 다룬다.
export type Any = any; // eslint-disable-line
export type Query = ReturnType<typeof createQuery>;
export const call = async (q: Query, name: string, args: unknown = {}, meta?: unknown) => { const r = await q.answer("tools/call", { name, arguments: args, ...(meta !== undefined && { _meta: meta }) }) as Any; return { text: r.content[0].text as string, isError: !!r.isError, count: r.content.length }; };
export const ask = async (q: Query, name: string, args: unknown = {}, meta?: unknown): Promise<Any> => { const r = await call(q, name, args, meta); if (r.isError) throw new Error(r.text); return JSON.parse(r.text); };
export const strip = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== false));
export const some = (n: number) => n || null;

export const NAMES = ["docs-kit", "shop-api", "release-notes"], CLIENTS = [undefined, "claude", "codex"];
export async function twin() {
  const now = Date.now(), home = join(tempDir(), "home"), port = await freePort(), { config, projects } = seed(home, { port, now }), ids = [projects.docs, projects.shop, projects.notes];
  const c = await startCollector({ home, now: () => now, scanMs: 1e6 }); running.push(c); // 두 쪽이 같은 시각을 보게 한다
  const live = new Session(projects.docs, "claude", now - 90_000); live.turn().model().tool("Bash", 900, { command: "test", outcome: "error" }).tool("Bash", 40_000, { command: "build", end: false, wait: 700 }); // 아직 일하는 중인 턴
  const sub = new Session(projects.docs, "codex", now - 300_000); sub.turn().model(); const parent = sub.turnId; sub.turnId = `t_${"f".repeat(16)}`; sub.emit("agent.started", { turn: sub.turnId, agent: `a_${"f".repeat(16)}` }); sub.model(500, { agent: `a_${"f".repeat(16)}` }).tool("shell", 200, { command: "read" }); sub.emit("agent.ended", { turn: sub.turnId, agent: `a_${"f".repeat(16)}` }); sub.turnId = parent; sub.model().end();
  const midway = new Session(projects.docs, "claude", now - 40 * 60_000); midway.turnId = `t_${"e".repeat(16)}`; midway.tool("Bash", 300, { command: "git" }).model().end(); // 도중에 등록해서 시작을 보지 못한 턴
  c.store.append([...live.out, ...sub.out, ...midway.out, ...heavy(projects.shop, now - 3 * 3_600_000).out]);
  const headers = { [VIEW_HEADER]: viewKey(config.secret) }, get = async <T>(path: string): Promise<T> => { const r = await fetch(`http://127.0.0.1:${port}/v1/${path}`, { headers }); expect(r.status, path).toBe(200); return await r.json() as Any; };
  const queries = NAMES.map((name, i) => createQuery({ client: i % 2 ? "codex" : "claude", home, startDir: join(home, "folders", name, "src"), now: () => now }));
  return { now, home, get, ids, queries };
}

export const turnOfWeb = (t: TurnHead, now: number) => strip({ [t.agent === null ? "turn" : "subagent_turn"]: t.number, outcome: t.outcome, error_type: t.error_type, trigger: t.trigger === "user" ? null : t.trigger ?? "unseen", started_at: clock(t.started_at), duration_ms: (t.ended_at ?? (t.outcome === "running" ? now : t.last_at)) - t.started_at, tool_calls: t.tool_calls, tool_errors: t.tool_errors });
export const sumOf = (u: UsageSum) => { const parts = [u.input_tokens, u.cache_read_tokens, u.cache_write_tokens, u.output_tokens]; return parts.every((v) => v === null) ? null : parts.reduce<number>((a, b) => a + (b ?? 0), 0); }, cost = (u: UsageSum) => u.cost_usd_micros === null ? null : u.cost_usd_micros / 1e6;
export const flag = (a: AlertRow, now: number) => ({ rule: a.rule, [a.rule === "turn_failed" ? "error_type" : a.rule === "failing" && a.name.startsWith("mcp__") ? "server" : "tool"]: (a.rule === "failing" ? a.name.replace("mcp__", "") : a.name) || null, command: a.command || null, count: a.count, duration_ms: (a.ended_at ?? now) - a.started_at, ongoing: a.ended_at === null });
