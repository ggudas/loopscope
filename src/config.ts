// 사용자 폴더 아래 .loopscope의 설정. 키와 가명 처리용 비밀값, 프로젝트 폴더 경로는 이 파일에만 있다.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { NotifyChoice } from "./api.ts";
import { randomProjectId } from "./ids.ts";
import { samePath } from "./project.ts";

export const VERSION = "0.6.0"; // package.json과 같아야 한다. loopscope start와 open은 켜져 있는 수집기의 버전이 다르면 바꿔 켠다
export const HEADER = "x-loopscope-key";
export const SERVER = "loopscope_ingest"; // 두 제품에 등록하는 수집용 서버의 이름
export const QUERY_SERVER = "loopscope"; // 에이전트가 기록을 물어보는 조회용 서버의 이름
export const DEFAULT_PORT = 47600; // 임시 포트 범위(49152부터) 바깥
export const RETENTION_DAYS = 14;
export const TOTALS_MONTHS = 13;

type Span = [from: number, to: number];
export interface Project { id: string; alias: string; root: string; off_at: number | null; was_off?: Span; retention_days: number; created_at: number } // was_off는 마지막으로 꺼 두었던 구간
// EchoLoop으로 보내는 휴대폰 알림. on_at이 null이면 고른 것만 남겨 두고 보내지 않는다.
export interface Notify extends NotifyChoice {
  on_at: number | null; // 켠 시각. 그 전의 일은 보내지 않는다
  echoloop: string; // 켤 때 찾은 EchoLoop 서버 파일
}
export interface Config {
  version: 1;
  key: string; // 훅과 OTel 요청이 우리 것인지 확인하는 키
  secret: string; // 가명 처리용 비밀값
  port: number;
  paused_at: number | null; // 전체를 멈춘 시각
  was_paused?: Span; // 마지막으로 전체를 멈춰 두었던 구간
  names: Record<string, string>; // 저장할 때 바꿔 쓸 도구·MCP 서버·모델 이름
  projects: Project[];
  notify?: Notify; // 켠 적이 없으면 없다
}

export const homePath = (home?: string) => resolve(home ?? process.env.LOOPSCOPE_HOME ?? join(homedir(), ".loopscope"));
export const paths = (home: string) => ({
  config: join(home, "config.json"),
  db: join(home, "loopscope.db"),
  outbox: join(home, "outbox"),
  install: join(home, "install.json"),
  log: join(home, "collector.log"),
});

export function writeAtomic(file: string, text: string, mode = 0o600) {
  const temp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  writeFileSync(temp, text, { mode });
  try { renameSync(temp, file); } catch (e) { rmSync(temp, { force: true }); throw e; }
}

// 손으로 고치다 잘못 적은 값은 고르지 않은 것으로 본다.
function readNotify(v: Partial<Record<keyof Notify, unknown>>): Notify {
  const number = (x: unknown) => typeof x === "number" && x >= 0 && x < Infinity ? x : null, time = (x: unknown) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x) ? x : null;
  return { on_at: number(v.on_at), echoloop: String(v.echoloop ?? ""), findings: v.findings === true, done: number(v.done), tokens: number(v.tokens), daily: time(v.daily), weekly: time(v.weekly) };
}

export function readConfig(home: string): Config | null {
  let raw: string;
  try { raw = readFileSync(paths(home).config, "utf8"); } catch { return null; }
  const c = JSON.parse(raw) as Partial<Config>;
  if (c.version !== 1 || !/^[0-9a-f]{32}$/.test(c.key ?? "") || !/^[0-9a-f]{64}$/.test(c.secret ?? "") || !Number.isInteger(c.port) || !Array.isArray(c.projects)) throw new Error("설정 파일의 형식이 맞지 않습니다: config.json");
  return { ...c, paused_at: c.paused_at ?? null, names: c.names ?? {}, projects: c.projects.map((p) => ({ ...p, off_at: p.off_at ?? null })), ...(c.notify && { notify: readNotify(c.notify) }) } as Config;
}

export function writeConfig(home: string, config: Config) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeAtomic(paths(home).config, JSON.stringify(config, null, 2) + "\n");
}

export const createConfig = (port: number): Config => ({ version: 1, key: randomBytes(16).toString("hex"), secret: randomBytes(32).toString("hex"), port, paused_at: null, names: {}, projects: [] });

export const findByAlias = (config: Config, name: string) => config.projects.find((p) => p.alias === name) ?? config.projects.find((p) => p.alias.toLowerCase() === name.toLowerCase());
export const findByRoot = (config: Config, folder: string) => config.projects.find((p) => samePath(p.root, folder));

export function addProject(config: Config, folder: string, alias?: string): Project {
  const base = (alias ?? basename(resolve(folder))).trim() || "project";
  let name = base;
  for (let n = 2; config.projects.some((p) => p.alias.toLowerCase() === name.toLowerCase()); n++) name = `${base}-${n}`;
  const project: Project = { id: randomProjectId(), alias: name, root: resolve(folder), off_at: null, retention_days: RETENTION_DAYS, created_at: Date.now() };
  config.projects.push(project);
  return project;
}

// 열려 있는 세션에도 on/off가 바로 적용되도록, 쓸 때마다 파일이 바뀌었는지 보고 바뀌었으면 다시 읽는다.
export function watchConfig(home: string) {
  const file = paths(home).config;
  let stamp = "", current: Config | null = null;
  return (): Config | null => {
    let next: string;
    try { const s = statSync(file); next = `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { stamp = ""; return (current = null); }
    if (next !== stamp) {
      try { current = readConfig(home); stamp = next; } catch { return current; } // 쓰는 중이거나 깨졌으면 마지막으로 읽은 값을 쓴다
    }
    return current;
  };
}
// 끈 시각보다 앞선 이벤트는 아직 도착하지 않았을 뿐이므로 받는다.
export function isActive(config: Config | null, project: string, at = Date.now()): boolean {
  const p = config?.projects.find((x) => x.id === project);
  return !!p && at < (p.off_at ?? Infinity) && at < (config!.paused_at ?? Infinity);
}
// 훅은 수집용 서버가 걸러 보내지만 OTel은 허용하지 않은 폴더의 것도 수집기까지 온다. 등록하기 전이나 꺼 둔 동안에 일어난 것은 켠 뒤에 도착해도 받지 않는다.
// 켠 시각이 지금보다 뒤면 PC 시계가 뒤로 맞춰진 것이므로 견주지 않는다.
export function wasOff(config: Config, project: string, at: number, now = Date.now()): boolean {
  const p = config.projects.find((x) => x.id === project), spans: (Span | undefined)[] = [[0, p?.created_at ?? 0], p?.was_off, config.was_paused];
  return spans.some((s) => s && at >= s[0] && at < s[1] && s[1] <= now);
}
