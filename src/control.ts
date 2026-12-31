// 수집기를 켜고 끄고 상태를 묻는 부분. CLI와 진단이 함께 쓴다.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, HEADER, type Config } from "./config.ts";
import type { Client } from "./events.ts";

export interface Status {
  version: string; pid: number; started_at: number; sessions_open: number; held: number; held_dropped: number;
  projects: { id: string; alias: string; sessions: number; requests: number; calls: number; errors: number; last_at: number | null }[];
  signals: { client: Client; source: "hook" | "otel"; count: number; last_at: number }[];
  latest: { client: Client; ended_at: number; otel: 0 | 1 }[];
  gaps: { started_at: number; ended_at: number; dropped: number }[];
  notify?: { sent_at: number | null; failed_at: number | null }; // 휴대폰 알림을 마지막으로 보낸 때와 보내지 못한 때
}
export type Probe = { state: "on"; status: Status } | { state: "off" } | { state: "other" }; // other: 그 포트에 우리 수집기가 아닌 것이 있다

const call = (config: Config, path: string, init: RequestInit = {}, ms = 5_000) =>
  fetch(`http://127.0.0.1:${config.port}${path}`, { ...init, headers: { [HEADER]: config.key, ...init.headers }, signal: AbortSignal.timeout(ms) });

export async function probe(config: Config): Promise<Probe> {
  try {
    const r = await call(config, "/v1/status"), body = r.ok ? await r.json() as Status : null;
    return typeof body?.pid === "number" ? { state: "on", status: body } : { state: "other" };
  } catch (e) { return (e as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED" ? { state: "off" } : { state: "other" }; }
}
const wait = async <T>(test: () => Promise<T | null | undefined | false>, ms: number): Promise<T | null> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) { const v = await test(); if (v) return v; }
  return null;
};

export async function launch(config: Config, home: string): Promise<Status> {
  const now = await probe(config);
  if (now.state === "on") return now.status;
  let code: number | null = null;
  const child = spawn(process.execPath, [fileURLToPath(new URL("./collector.js", import.meta.url)), home], { cwd: home, detached: true, stdio: "ignore", windowsHide: true });
  child.once("exit", (c) => { code = c ?? 1; }); child.once("error", () => { code = 1; });
  child.unref();
  const status = await wait(async () => { if (code !== null) return "ended" as const; const p = await probe(config); return p.state === "on" && p.status; }, 15_000);
  if (status && status !== "ended") return status;
  if (code === 3) throw new Error(`포트 ${config.port}을 다른 프로그램이 쓰고 있습니다. loopscope init --port <다른 번호>로 바꾼 뒤 loopscope connect를 다시 실행하세요.`);
  throw new Error("수집기가 켜지지 않았습니다. collector.log를 확인하세요.");
}
export async function halt(config: Config): Promise<boolean> {
  if ((await probe(config)).state !== "on") return false;
  await call(config, "/v1/stop", { method: "POST" });
  if (!await wait(async () => (await probe(config)).state === "off", 15_000)) throw new Error("수집기가 15초 안에 꺼지지 않았습니다.");
  return true;
}
// 화면을 여는 주소. 한 번만 쓸 수 있고, 2분이 지나면 쓸 수 없다.
export async function invite(config: Config): Promise<string> {
  const r = await call(config, "/v1/invite", { method: "POST" });
  if (!r.ok) throw new Error(`화면 주소를 받지 못했습니다 (${r.status}). loopscope stop으로 끈 뒤 다시 해 보세요.`);
  return `http://127.0.0.1:${config.port}/#c=${((await r.json()) as { code: string }).code}`;
}
// 기본 브라우저로 연다. LOOPSCOPE_BROWSER에 프로그램을 적으면 그것으로 연다.
export function browse(url: string): Promise<boolean> {
  const own = process.env.LOOPSCOPE_BROWSER, [file, args]: [string, string[]] = own ? [own, [url]] : process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]] : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  return new Promise((ok) => {
    const child = spawn(file, args, { stdio: "ignore", detached: true, windowsHide: true });
    child.once("error", () => ok(false)); child.once("spawn", () => { child.unref(); ok(true); });
  });
}
export async function deleteRecords(config: Config, project: string): Promise<number> {
  const r = await call(config, "/v1/delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project }) }, 120_000);
  if (!r.ok) throw new Error(`기록을 지우지 못했습니다 (${r.status}).`);
  return ((await r.json()) as { events: number }).events;
}

const isFree = (port: number) => new Promise<boolean>((ok) => { const s = createServer().once("error", () => ok(false)).listen(port, "127.0.0.1", () => s.close(() => ok(true))); });
export async function pickPort(from = DEFAULT_PORT): Promise<number> {
  for (let port = from; port < from + 50; port++) if (await isFree(port)) return port;
  throw new Error(`${from}부터 50개 포트가 모두 사용 중입니다. --port로 번호를 지정하세요.`);
}
