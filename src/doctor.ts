// 기록이 되지 않을 때 어디가 문제인지 찾는다. 읽기만 하고 아무것도 고치지 않는다.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { autostartState, isAutostartOld } from "./autostart.ts";
import { paths, readConfig, type Config } from "./config.ts";
import { probe } from "./control.ts";
import { findEchoLoop } from "./echoloop.ts";
import type { Client } from "./events.ts";
import { LABEL, inspect, presentClients } from "./install/index.ts";
import { approvals } from "./install/codex.ts";
import { readState } from "./install/files.ts";

export type Level = "ok" | "warn" | "fail";
export interface Check { level: Level; area: string; text: string; fix?: string }
export const HOOKS = 13;

// 아직 수집기에 전달되지 않은 이벤트
export function waiting(home: string): { files: number; bytes: number; oldest: number | null } {
  let files = 0, bytes = 0, oldest: number | null = null;
  try { for (const f of readdirSync(paths(home).outbox)) try { const s = statSync(join(paths(home).outbox, f)); files++; bytes += s.size; oldest = Math.min(oldest ?? Infinity, s.mtimeMs); } catch { /* 그사이 전달됐다 */ } } catch { /* 아직 없다 */ }
  return { files, bytes, oldest };
}
export const ago = (at: number, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 10 ? "방금" : s < 60 ? `${s}초 전` : s < 3600 ? `${Math.floor(s / 60)}분 전` : s < 86_400 ? `${Math.floor(s / 3600)}시간 전` : `${Math.floor(s / 86_400)}일 전`;
};
export const span = (ms: number) => { const m = Math.floor(ms / 60_000); return m < 1 ? "1분 미만" : m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${Math.floor(m / 1440)}일 ${Math.floor((m % 1440) / 60)}시간`; };

export async function diagnose(home: string, now = Date.now()): Promise<Check[]> {
  const out: Check[] = [], add = (level: Level, area: string, text: string, fix?: string) => out.push({ level, area, text, ...(fix && { fix }) });
  let config: Config | null;
  try { config = readConfig(home); } catch (e) { add("fail", "설정", (e as Error).message); return out; }
  if (!config) { add("fail", "설정", `설정이 없습니다: ${home}`, "loopscope init"); return out; }

  const active = config.projects.filter((p) => p.off_at === null);
  if (config.paused_at !== null) add("warn", "설정", "전체 기록을 멈춰 두었습니다", "loopscope on --all");
  if (!active.length) add("warn", "설정", "기록 중인 프로젝트가 없습니다", "기록할 폴더에서 loopscope on");
  for (const p of active) if (!existsSync(p.root)) add("warn", "설정", `프로젝트 ${p.alias}의 폴더가 없습니다: ${p.root}`, `loopscope off ${p.alias}`);
  if (active.length && config.paused_at === null) add("ok", "설정", `프로젝트 ${active.length}개 기록 중`);

  const p = await probe(config), status = p.state === "on" ? p.status : null;
  if (status) add("ok", "수집기", `켜져 있음 (포트 ${config.port})`);
  else if (p.state === "off") add("fail", "수집기", "꺼져 있습니다. 훅 이벤트는 보관되지만 OTel은 사라집니다", "loopscope start");
  else add("fail", "수집기", `포트 ${config.port}에서 LoopScope가 아닌 프로그램이 응답합니다`, "loopscope init --port <다른 번호> 후 loopscope connect");
  if (existsSync(paths(home).db)) {
    try { const db = new DatabaseSync(paths(home).db, { readOnly: true, timeout: 5000 }), r = db.prepare("PRAGMA quick_check").get() as { quick_check: string }; db.close(); if (r.quick_check === "ok") add("ok", "수집기", "저장소 이상 없음"); else add("fail", "수집기", "저장소 파일이 손상됐습니다"); }
    catch (e) { add("fail", "수집기", `저장소를 열지 못했습니다: ${(e as Error).message}`); }
  }
  const box = waiting(home);
  if (status && box.oldest !== null && now - box.oldest > 60_000) add("warn", "수집기", `전달되지 않은 보관 파일이 ${box.files}개 있습니다`, "loopscope stop 후 loopscope start");
  const gap = status?.gaps.find((g) => now - g.ended_at < 86_400_000 && (g.dropped || g.ended_at - g.started_at > 60_000));
  if (gap) add("warn", "수집기", gap.dropped ? `보관 한도를 넘어 이벤트 ${gap.dropped}건을 버렸습니다 (${ago(gap.ended_at, now)})` : `${span(gap.ended_at - gap.started_at)} 동안 꺼져 있었습니다 (${ago(gap.ended_at, now).replace(/ 전$/, " 전에")} 다시 켜짐)`);

  if (autostartState() === "blocked") add("warn", "수집기", "로그인할 때 자동 실행이 Windows 시작프로그램에서 꺼져 있습니다", "Windows 설정 > 앱 > 시작프로그램에서 켜기");
  if (isAutostartOld(home)) add("warn", "수집기", "로그인할 때 자동 실행이 옛 위치를 가리킵니다", "일반 터미널에서 loopscope autostart on");

  if (config.notify && config.notify.on_at !== null) {
    const { sent_at = null, failed_at = null } = status?.notify ?? {};
    if (!findEchoLoop(config.notify.echoloop)) add("fail", "휴대폰 알림", "EchoLoop을 찾지 못해 보낼 수 없습니다", "EchoLoop을 다시 설치한 뒤 loopscope alert on");
    else if (failed_at !== null && failed_at > (sent_at ?? 0)) add("warn", "휴대폰 알림", `마지막 알림을 보내지 못했습니다 (${ago(failed_at, now)})`, "echoloop status로 연결을 보고 loopscope alert test");
    else add("ok", "휴대폰 알림", sent_at === null ? "켜 두었고 아직 보낸 것이 없음" : `마지막으로 보낸 때 ${ago(sent_at, now)}`);
  }

  const installed = readState(home);
  for (const client of ["claude", "codex"] as Client[]) {
    const label = LABEL[client];
    if (!installed[client]) { if (presentClients().includes(client)) add("warn", label, "연결하지 않았습니다", `loopscope connect ${client}`); continue; }
    const problems = inspect(client, config, home), { query } = installed[client];
    for (const text of problems) add("fail", label, text, `loopscope connect ${client}${query === false ? " --record-only" : ""}`);
    if (!problems.length) add("ok", label, `훅 ${HOOKS}개, 수집용 서버${query ? "와 조회용 서버" : ""}, OTel 설정이 맞음`);
    if (!query) add("ok", label, `조회용 서버는 연결하지 않음. 대화에서 기록을 물어보려면 loopscope connect ${client}`);
    if (client === "codex" && !problems.length) {
      const n = await approvals(home), trusted = (n?.trusted ?? 0) + (n?.managed ?? 0);
      if (!n) add("warn", label, "codex 명령을 실행하지 못해 훅 승인 상태를 확인하지 못했습니다");
      else if (trusted < HOOKS) add("fail", label, `훅 ${HOOKS}개 중 ${HOOKS - trusted}개가 승인되지 않아 동작하지 않습니다`, "터미널에서 codex를 열고 /hooks에서 승인");
      else add("ok", label, `훅 ${HOOKS}개 모두 승인됨`);
    }
    if (!status) continue;
    const seen = (source: "hook" | "otel") => status.signals.find((s) => s.client === client && s.source === source)?.last_at ?? null, hook = seen("hook"), otel = seen("otel");
    if (hook === null) add("warn", label, "아직 받은 기록이 없습니다", "등록한 폴더에서 새 세션을 열어 요청을 하나 보내기");
    else {
      add("ok", label, `마지막 신호: 훅 ${ago(hook, now)}, OTel ${otel === null ? "없음" : ago(otel, now)}`);
      const last = status.latest.find((x) => x.client === client);
      // Codex 앱과 VS Code 확장은 OTel 설정을 켤 때 한 번만 읽는다. 훅은 새 대화를 열 때마다 읽으므로 훅만 온다.
      if (last && !last.otel) add("warn", label, `마지막 작업(${ago(last.ended_at, now)})에 OTel이 오지 않아 ${client === "codex" ? "도구의 성공 여부와 실행 시간이" : "토큰과 모델 요청이"} 빠졌습니다`, client === "codex" ? "ChatGPT(Codex) 앱이나 VS Code를 완전히 종료했다가 다시 열기" : "세션을 새로 열기");
    }
  }
  return out;
}
