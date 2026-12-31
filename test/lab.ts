// 수집기와 가짜 세션을 한 프로세스에서 잇는 시험용 부품
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll } from "vitest";
import { startCollector } from "../src/collector.ts";
import { HEADER, addProject, createConfig, paths, watchConfig, writeConfig } from "../src/config.ts";
import { createIntake } from "../src/intake.ts";
import { Outbox } from "../src/outbox.ts";
import { freePort, tempDir } from "./helpers.ts";

export type Collector = Awaited<ReturnType<typeof startCollector>>;
export const running: { stop: () => Promise<void> }[] = [], boxes: Outbox[] = [];
afterAll(async () => { for (const b of boxes) await b.close(1); for (const c of running) await c.stop(); });

export async function lab() {
  const home = join(tempDir(), "home"), folder = tempDir(), config = createConfig(await freePort()), project = addProject(config, folder, "alpha"); writeConfig(home, config);
  const start = async (more = {}): Promise<Collector> => { const c = await startCollector({ home, batchMs: 5, scanMs: 100, closeMs: 100, ...more }); running.push(c); return c; };
  // 실제 수집용 서버와 같은 부품을 프로세스 없이 잇는다.
  const session = (name: string, client: "claude" | "codex" = "claude", segmentBytes?: number, totalBytes?: number) => {
    const read = watchConfig(home), intake = createIntake({ client, config: read, startDir: folder, version: () => "2.1.337", surface: client === "claude" ? "cli" : undefined });
    const box = new Outbox({ dir: paths(home).outbox, port: () => config.port, key: () => config.key, hello: () => ({ client, sessions: intake.sessions() }), retryMs: 50, ...(segmentBytes && { segmentBytes }), ...(totalBytes && { totalBytes }) }); boxes.push(box);
    const hook = (e: Record<string, unknown>) => { const list = intake.accept({ key: config.key, session_id: name, prompt_id: `${name}-turn`, turn_id: `${name}-turn`, cwd: folder, ...e }); box.add(list); return list; };
    return { hook, box, intake };
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${config.port}${path}`, { method: "POST", headers: { "content-type": "application/json", [HEADER]: config.key, ...headers }, body: JSON.stringify(body) });
  return { home, folder, config, project, start, session, post, files: () => existsSync(paths(home).outbox) ? readdirSync(paths(home).outbox) : [] };
}
export const count = (c: Collector, table: string, where = "1") => (c.store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
export const otlp = (service: string, name: string, attrs: Record<string, unknown>, at = Date.now(), title = name) => ({ resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: service } }, { key: "service.version", value: { stringValue: "0.175.0" } }] }, scopeLogs: [{ logRecords: [{ observedTimeUnixNano: String(at * 1e6), body: { stringValue: title }, attributes: Object.entries({ "event.name": name, ...attrs }).map(([key, v]) => ({ key, value: { stringValue: String(v) } })) }] }] }] });
export const turnOf = (n: number) => [{ hook_event_name: "UserPromptSubmit", prompt: "비밀" }, ...Array.from({ length: n }, (_, i) => [{ hook_event_name: "PreToolUse", tool_use_id: `c${i}`, tool_name: "Bash", tool_input: { command: "npm test" } }, { hook_event_name: "PostToolUse", tool_use_id: `c${i}`, tool_name: "Bash", duration_ms: 5 }]).flat(), { hook_event_name: "Stop" }];
