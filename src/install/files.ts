// 사용자 설정 파일을 고치고 되돌리는 공통 부분. 고치기 전 내용은 원본 옆에 백업한다.
// 백업을 .loopscope 폴더로 옮기지 않는 이유: 원본에 다른 도구의 인증정보가 들어 있을 수 있다.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SERVER, paths, writeAtomic } from "../config.ts";
import type { Client } from "../events.ts";

export const BACKUP = ".loopscope-backup";
export interface Installed { path: string; existed: boolean; after: string; added: string[]; kept?: string[] } // kept: 연결하기 전부터 있던 Codex 승인 기록
export interface Install { files: Installed[]; node: string; intake: string; installed_at: number; query?: boolean } // query: 조회용 서버도 연결했는지. 0.4.0보다 먼저 연결했으면 없다
export type InstallState = Partial<Record<Client, Install>>;
export interface Edited { text: string; added: string[] } // added: 우리가 새로 넣은 항목. 원래 있던 같은 값은 지우지 않기 위해 적어 둔다

export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const readText = (path: string) => { try { return readFileSync(path, "utf8"); } catch (e) { if ((e as { code?: string }).code === "ENOENT") return null; throw e; } };
const real = (path: string) => existsSync(path) ? realpathSync(path) : path; // 심볼릭 링크로 관리하는 설정은 링크가 가리키는 파일을 고친다

const modeOf = (path: string) => existsSync(path) ? statSync(path).mode & 0o777 : 0o600;

export const readState = (home: string): InstallState => { const t = readText(paths(home).install); return t ? JSON.parse(t) as InstallState : {}; };
export function writeState(home: string, client: Client, install: Install | null) {
  const state = readState(home);
  if (install) state[client] = install; else delete state[client];
  if (Object.keys(state).length) writeAtomic(paths(home).install, JSON.stringify(state, null, 2) + "\n"); else rmSync(paths(home).install, { force: true });
}

// 이미 연결돼 있으면 연결 전 내용에서 다시 시작한다.
export function original(path: string, was: Installed | undefined, strip: (text: string, added: string[]) => string | null): string | null {
  const now = readText(path);
  if (now === null) return null;
  if (was && hash(now) === was.after) return was.existed ? readText(real(path) + BACKUP) ?? strip(now, was.added) : null;
  const left = strip(now, was?.added ?? []);
  return was && !was.existed && /^\s*(\{\s*\})?\s*$/.test(left ?? "") ? null : left; // 우리가 만든 파일이고 남은 내용이 없으면 파일도 지운다
}
export function apply(path: string, before: string | null, edited: Edited): Installed {
  const target = real(path);
  mkdirSync(dirname(target), { recursive: true });
  if (before !== null) writeFileSync(target + BACKUP, before, { mode: 0o600 });
  if (readText(target) !== edited.text) writeAtomic(target, edited.text, modeOf(target));
  return { path, existed: before !== null, after: hash(edited.text), added: edited.added };
}
export function restore(path: string, before: string | null) {
  const target = real(path);
  if (before === null) rmSync(target, { force: true }); else if (readText(target) !== before) writeAtomic(target, before, modeOf(target));
  rmSync(target + BACKUP, { force: true });
}

// ── 제품에 등록한 서버 ──
export type Servers = Record<string, string[]>; // 서버의 이름과, node에 넘길 인자
export const serverLabel = (name: string) => name === SERVER ? "수집용 서버" : "조회용 서버";
export function inspectServers(servers: Servers, find: (name: string) => { command?: string; args?: string[]; enabled?: boolean } | null | undefined): string[] {
  return [...new Set(Object.entries(servers).flatMap(([name, args]) => {
    const s = find(name);
    if (!s) return `${serverLabel(name)}가 등록돼 있지 않습니다`;
    if (s.enabled === false) return name === SERVER ? `${serverLabel(name)}가 꺼져 있습니다 (enabled = false)` : []; // 조회용은 사용자가 꺼 두어도 기록에 지장이 없다
    if (![s.command ?? "", s.args?.[0] ?? ""].every((p) => existsSync(p))) return "등록된 Node나 LoopScope의 위치가 바뀌었습니다";
    return JSON.stringify(s.args) === JSON.stringify(args) ? [] : `${serverLabel(name)}의 등록 내용이 지금 설정과 다릅니다`;
  }))];
}

// ── JSON 설정: 들여쓰기와 줄바꿈 방식을 원본에 맞춘다 ──
export type Json = Record<string, unknown>;
export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export function parseJson(text: string | null, path: string): Json {
  if (text === null || !text.replace(/^\uFEFF/, "").trim()) return {};
  let v: unknown;
  try { v = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw new Error(`JSON 형식이 아니라서 고치지 않았습니다: ${path}`); }
  if (!isObject(v)) throw new Error(`예상한 구조가 아니라서 고치지 않았습니다: ${path}`);
  return v;
}
export function formatJson(value: Json, like: string | null): string {
  const text = JSON.stringify(value, null, /^[ \t]+(?=")/m.exec(like ?? "")?.[0] ?? 2) + (like === null || /\n$/.test(like) || !like.trim() ? "\n" : "");
  return (like?.startsWith("\uFEFF") ? "\uFEFF" : "") + (/\r\n/.test(like ?? "") ? text.replaceAll("\n", "\r\n") : text);
}

// ── 훅 목록: 다른 훅의 순서와 내용은 그대로 두고 맨 뒤에 우리 것을 붙인다(Codex는 순서로 승인 여부를 기억한다) ──
export const isOurs = (hook: unknown, server: string) => isObject(hook) && hook.type === "mcp_tool" && hook.server === server;
export function stripHooks(root: Json, server: string): boolean {
  let removed = false;
  for (const [event, groups] of Object.entries(isObject(root.hooks) ? root.hooks : {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.flatMap((g) => {
      if (!isObject(g) || !Array.isArray(g.hooks) || !g.hooks.some((h) => isOurs(h, server))) return [g];
      removed = true;
      const hooks = g.hooks.filter((h) => !isOurs(h, server));
      return hooks.length ? [{ ...g, hooks }] : [];
    });
    if (kept.length || !groups.length) (root.hooks as Json)[event] = kept; else delete (root.hooks as Json)[event];
  }
  return removed;
}
export function addHooks(root: Json, groups: Record<string, unknown>, path: string) {
  if (root.hooks !== undefined && !isObject(root.hooks)) throw new Error(`hooks가 예상한 구조가 아니라서 고치지 않았습니다: ${path}`);
  const hooks = (root.hooks ??= {}) as Json;
  for (const [event, group] of Object.entries(groups)) {
    const list = hooks[event] ?? [];
    if (!Array.isArray(list)) throw new Error(`hooks.${event}가 예상한 구조가 아니라서 고치지 않았습니다: ${path}`);
    hooks[event] = [...list, group];
  }
}
// 우리 훅이 지금 버전의 내용 그대로 들어 있는 이벤트의 수
export const matchingHooks = (root: Json, groups: Record<string, unknown>) =>
  Object.entries(groups).filter(([event, group]) => { const list = isObject(root.hooks) ? root.hooks[event] : undefined; return Array.isArray(list) && list.some((g) => isDeepStrictEqual(g, group)); }).length;
export const countHooks = (root: Json, server: string) => {
  let ours = 0, others = 0;
  if (isObject(root.hooks)) for (const groups of Object.values(root.hooks)) for (const g of Array.isArray(groups) ? groups : []) for (const h of isObject(g) && Array.isArray(g.hooks) ? g.hooks : []) if (isOurs(h, server)) ours++; else others++;
  return { ours, others };
};
