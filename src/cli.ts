#!/usr/bin/env node
// loopscope 명령. 사용자 설정을 고치는 명령은 바꿀 내용을 먼저 보여 주고 확인을 받는다.
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import type { NotifyChoice } from "./api.ts";
import { autostartState, insideAgent, isAutostartOld, isSupported, setAutostart } from "./autostart.ts";
import { startCollector } from "./collector.ts";
import { VERSION, addProject, createConfig, findByAlias, findByRoot, homePath, paths, readConfig, writeConfig, type Config, type Notify, type Project } from "./config.ts";
import { browse, deleteRecords, halt, invite, launch, pickPort, probe } from "./control.ts";
import { HOOKS, ago, diagnose, span, waiting } from "./doctor.ts";
import { deliver, findEchoLoop } from "./echoloop.ts";
import type { Client } from "./events.ts";
import { approvals } from "./install/codex.ts";
import { LABEL, inspect, planConnect, planDisconnect, presentClients, type Plan } from "./install/index.ts";
import { readState } from "./install/files.ts";
import { letter } from "./notify.ts";
import { findProject, repositoryRoot, samePath } from "./project.ts";
import { Reader } from "./query.ts";
import { byModel, byProject, failing, findings, found, gather, headline, heaviest, isEmpty, title, trends } from "./report.ts";
import { SCHEMA_VERSION } from "./store.ts";
import { notifyWhen } from "./words.ts";

const HELP = `LoopScope ${VERSION}: Codex와 Claude Code의 작업 과정을 이 PC에만 기록합니다.

구경하기
  loopscope demo                     가상 기록으로 화면을 띄웁니다. 내 설정과 기록은 쓰지 않습니다

처음 쓸 때
  loopscope init [폴더]              설정을 만들고 폴더를 기록 대상으로 등록 (생략하면 지금 폴더)
  loopscope connect [claude|codex]   사용자 설정에 연결. 바꿀 내용을 먼저 보여 줍니다
                                     --record-only를 붙이면 에이전트가 기록을 읽는 조회용 서버는 뺍니다
  loopscope start                    수집기 켜기

기록 대상
  loopscope on [폴더|별칭]           기록 시작, 등록하지 않은 폴더면 등록 (--alias 이름, --days 보존일)
  loopscope off [폴더|별칭]          기록 멈춤. 열려 있는 세션에도 바로 적용됩니다
  loopscope on --all, off --all      전체 재개, 전체 멈춤
  loopscope delete <별칭>            프로젝트의 기록과 합계를 모두 삭제

기록 보기
  loopscope open                     브라우저로 화면 열기. 수집기가 꺼져 있으면 켭니다
  loopscope status                   수집기와 오늘의 기록
  loopscope report [별칭]            토큰, 실패, 이상 징후 요약. 기본은 7일이고 --days로 바꿉니다
  loopscope doctor                   기록이 되지 않을 때 원인 찾기
  대화에서 물어보기                  등록한 폴더에서 연 대화에 "방금 실패한 도구가 뭐야?"처럼 물어봅니다

휴대폰 알림 (EchoLoop을 함께 쓸 때)
  loopscope alert on                 켜기. 이상 징후가 보이면 보냅니다. 더 받을 것은 아래처럼 고르고, off를 쓰면 뺍니다
                                       --done 30       30분 넘게 걸린 작업이 끝났을 때
                                       --tokens 5000만 오늘 쓴 토큰이 이만큼을 넘었을 때
                                       --daily 21:00   매일 하루 보고 (오전이면 전날의 것)
                                       --weekly 09:00  월요일마다 지난 한 주 보고
                                       --findings off  이상 징후는 받지 않기
  loopscope alert                    지금 무엇을 보내는지 보기
  loopscope alert test, alert off    시험 메시지 보내기, 끄기

그 밖에
  loopscope stop                     수집기 끄기
  loopscope autostart on|off         Windows에 로그인할 때 수집기 켜기
  loopscope disconnect [claude|codex] 연결 삭제. 기록은 남습니다

옵션: --yes 묻지 않고 진행, --dry-run 바꿀 내용만 보기, --port 번호 (init, demo에서), --home 저장 폴더, --url 열지 않고 주소만 보기 (open, demo에서)`;

class Stop extends Error {} // 사용자에게 문장으로 알리고 끝낼 상황
const say = (...lines: string[]) => { for (const l of lines) console.log(l); };

const { values: opt, positionals } = (() => {
  try {
    return parseArgs({ allowPositionals: true, options: { yes: { type: "boolean", short: "y" }, "dry-run": { type: "boolean" }, "record-only": { type: "boolean" }, all: { type: "boolean" }, alias: { type: "string" }, days: { type: "string" }, port: { type: "string" }, home: { type: "string" }, url: { type: "boolean" }, findings: { type: "string" }, done: { type: "string" }, tokens: { type: "string" }, daily: { type: "string" }, weekly: { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } } });
  } catch (e) { console.error(`알 수 없는 옵션입니다: ${/'(-[^']*)'/.exec((e as Error).message)?.[1] ?? ""}\nloopscope --help로 사용법을 볼 수 있습니다.`); process.exit(1); }
})();
const [command = "help", target] = positionals, home = homePath(opt.home);

async function ask(question: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Stop("확인을 받을 수 없는 환경이라 멈췄습니다. 내용을 확인했으면 --yes를 붙여 다시 실행하세요.");
  const r = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await r.question(question)).trim(); } finally { r.close(); }
}
const agreed = async () => opt.yes || /^(y|yes|ㅛ|네|예)$/i.test(await ask("진행할까요? (y/N) "));

const settings = (): Config => { const c = readConfig(home); if (!c) throw new Stop("아직 설정이 없습니다. 기록할 폴더에서 loopscope init을 먼저 실행하세요."); return c; };
const number = (name: "port" | "days", min: number, max: number) => {
  if (opt[name] === undefined) return null;
  const n = Number(opt[name]);
  if (!Number.isInteger(n) || n < min || n > max) throw new Stop(`--${name}에는 ${min}부터 ${max} 사이의 정수를 쓰세요.`);
  return n;
};
// 알림에서 고른 것. 적지 않은 것은 전에 고른 대로 둔다. off면 뺀다.
function chosen(was: Notify | undefined): NotifyChoice {
  const pick = <T>(name: "done" | "tokens" | "daily" | "weekly", read: (v: string) => T | null, hint: string): T | null => { const v = opt[name]?.replace(/[\s,]/g, ""); if (v === undefined) return (was?.[name] ?? null) as T | null; if (v === "off") return null; const out = read(v); if (out === null) throw new Stop(`--${name}에는 ${hint} 또는 off를 쓰세요.`); return out; };
  const between = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max ? n : null, time = (v: string) => { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v); return m && `${m[1]!.padStart(2, "0")}:${m[2]}`; };
  if (opt.findings !== undefined && opt.findings !== "on" && opt.findings !== "off") throw new Stop("--findings에는 on 또는 off를 쓰세요.");
  return {
    findings: opt.findings === undefined ? was?.findings ?? true : opt.findings === "on", done: pick("done", (v) => between(Number(v.replace(/분$/, "")), 1, 1440), "1부터 1440 사이의 분"),
    tokens: pick("tokens", (v) => { const m = /^(\d+(?:\.\d+)?)(만|억)?$/.exec(v); return m && between(Math.round(Number(m[1]) * (m[2] === "만" ? 1e4 : m[2] === "억" ? 1e8 : 1)), 1_000, 1e12); }, "1000 이상의 수(예: 5000만)"), daily: pick("daily", time, "21:00 같은 시각"), weekly: pick("weekly", time, "09:00 같은 시각"),
  };
}
const clients = (): Client[] => {
  if (target === undefined || target === "all") return presentClients();
  if (target !== "claude" && target !== "codex") throw new Stop("claude, codex, all 중에서 고르세요.");
  return [target];
};

// ── 기록 대상 ──
function folder(input?: string): string {
  const start = resolve(input ?? process.cwd());
  if (!existsSync(start) || !statSync(start).isDirectory()) throw new Stop(`별칭이나 폴더를 찾지 못했습니다: ${input}`);
  const root = input === undefined ? repositoryRoot(start) ?? start : start;
  if (dirname(root) === root || samePath(root, homedir())) throw new Stop(`${root} 전체는 등록할 수 없습니다. 프로젝트 폴더를 지정하세요.`);
  return root;
}
const find = (c: Config, input?: string): Project | null | undefined => input === undefined ? findProject(process.cwd(), c.projects) : findByAlias(c, input) ?? findByRoot(c, input);
function turnOn(c: Config, input?: string) {
  const days = number("days", 1, 90), known = find(c, input), p = known ?? addProject(c, folder(input), opt.alias);
  if (known && opt.alias && opt.alias !== p.alias) { if (findByAlias(c, opt.alias)) throw new Stop(`이미 쓰고 있는 별칭입니다: ${opt.alias}`); p.alias = opt.alias; }
  if (days !== null) p.retention_days = days;
  if (p.off_at !== null) { p.was_off = [p.off_at, Date.now()]; p.off_at = null; }
  writeConfig(home, c);
  say(`${known ? "기록합니다" : "등록했습니다"}: ${p.alias} (${p.root}), 세부 기록 ${p.retention_days}일 보존`);
}

// ── 수집기 ── 꺼져 있으면 켠다. 켜져 있는 것이 다른 버전이면 LoopScope를 갱신한 뒤이므로 바꿔 켠다.
async function ensure(c: Config) {
  const p = await probe(c), old = p.state === "on" && p.status.version !== VERSION;
  if (p.state === "on" && !old) return { how: "on" as const, status: p.status };
  if (old) await halt(c);
  const status = await launch(c, home);
  if (insideAgent() === "codex") say("Codex 안에서 켠 수집기는 Codex가 끝날 때 함께 꺼집니다. 일반 터미널에서 켜는 것이 좋습니다.");
  return { how: old ? "renewed" as const : "started" as const, status };
}

// ── 연결 ──
async function change(plans: Plan[], done: (clients: Client[]) => Promise<void> | void, notes: string[] = []) {
  for (const p of plans) say(LABEL[p.client], ...p.lines.map((l) => `  ${l}`));
  say(...notes);
  if (opt["dry-run"]) return;
  if (!await agreed()) return say("바꾸지 않았습니다.");
  for (const p of plans) p.run();
  await done(plans.map((p) => p.client));
}

const width = (s: string) => [...s].reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0);
function table(rows: string[][], right: number[] = []) {
  const wide = rows[0]!.map((_, i) => Math.max(...rows.map((r) => width(r[i]!))));
  for (const r of rows) say("  " + r.map((cell, i) => { const pad = " ".repeat(wide[i]! - width(cell)); return right.includes(i) ? pad + cell : cell + pad; }).join("  ").trimEnd());
}

const commands: Record<string, () => Promise<number | void> | number | void> = {
  help: () => say(HELP),

  async init() {
    let c = readConfig(home);
    const port = number("port", 1024, 65_535);
    if (!c) { c = createConfig(port ?? await pickPort()); writeConfig(home, c); say(`설정을 만들었습니다: ${home}`); }
    else if (port !== null && port !== c.port) {
      if ((await probe(c)).state === "on") throw new Stop("수집기가 켜져 있습니다. loopscope stop으로 끈 뒤에 포트를 바꾸세요.");
      c.port = port; writeConfig(home, c); say(`포트를 ${port}으로 바꿨습니다.`, ...(Object.keys(readState(home)).length ? ["연결 설정에도 포트가 적혀 있으므로 loopscope connect를 다시 실행하세요."] : []));
      if (target === undefined) return;
    }
    turnOn(c, target);
    if (!Object.keys(readState(home)).length) say("다음 단계: loopscope connect, loopscope start");
  },

  on() { const c = settings(); if (!opt.all) return turnOn(c, target); if (c.paused_at !== null) { c.was_paused = [c.paused_at, Date.now()]; c.paused_at = null; } writeConfig(home, c); say("전체 기록을 다시 시작했습니다."); },
  off() {
    const c = settings(), now = Date.now();
    if (opt.all) { c.paused_at ??= now; writeConfig(home, c); return say("전체 기록을 멈췄습니다. loopscope on --all로 다시 시작합니다."); }
    const p = find(c, target);
    if (!p) throw new Stop(target ? `등록하지 않은 폴더나 별칭입니다: ${target}` : "지금 폴더는 등록돼 있지 않습니다.");
    p.off_at ??= now; writeConfig(home, c); say(`기록을 멈췄습니다: ${p.alias}. 이미 저장한 기록은 남아 있습니다.`);
  },

  async delete() {
    const c = settings(), p = target === undefined ? undefined : findByAlias(c, target);
    if (!p) throw new Stop(target ? `등록하지 않은 별칭입니다: ${target}` : "지울 프로젝트의 별칭을 적으세요. 예: loopscope delete alpha");
    say(`${p.alias} (${p.root})의 세부 기록과 일별 합계를 모두 지우고 등록을 해제합니다. 되돌릴 수 없습니다. 프로젝트 폴더의 파일은 건드리지 않습니다.`);
    if (!opt.yes && await ask(`지우려면 별칭 ${p.alias}를 입력하세요: `) !== p.alias) return say("지우지 않았습니다.");
    c.projects = c.projects.filter((x) => x !== p); writeConfig(home, c); // 먼저 허용 목록에서 빼야 지우는 동안 새 기록이 들어오지 않는다
    const own = (await probe(c)).state === "off" ? await startCollector({ home }) : null; // 꺼져 있으면 지우는 동안만 켠다
    try { say(`지웠습니다: 이벤트 ${await deleteRecords(c, p.id)}건`); } finally { await own?.stop(); }
  },

  async connect() {
    const c = settings(), list = clients(), query = !opt["record-only"];
    if (!list.length) throw new Stop("Claude Code와 Codex의 사용자 폴더를 찾지 못했습니다.");
    await change(list.map((x) => planConnect(x, c, home, query)), async (done) => {
      say("", "연결했습니다. 고치기 전 내용은 원본 옆에 .loopscope-backup으로 남겼습니다.", "새로 여는 세션부터 기록합니다. 이미 열려 있는 세션은 기록되지 않습니다.");
      if (done.includes("claude")) say("이미 열려 있는 Claude Code 세션에는 훅 실패 알림이 보일 수 있습니다. 작업에는 영향이 없고, 세션을 새로 열면 사라집니다.");
      if (done.includes("codex") && ((await approvals(home))?.trusted ?? 0) < HOOKS) say("Codex는 훅을 승인해야 동작합니다. 터미널에서 codex를 열고 /hooks에서 LoopScope 훅 13개를 승인하세요.");
      if (query) say('등록한 폴더에서 새로 여는 대화에는 "방금 실패한 도구가 뭐야?"처럼 물어볼 수 있습니다.');
      if (done.includes("codex")) say("ChatGPT(Codex) 앱이나 VS Code가 켜져 있으면 완전히 종료했다가 다시 여세요. 그 전에는 Codex 도구의 성공 여부와 실행 시간이 빠집니다.");
      if ((await probe(c)).state !== "on") say("수집기가 꺼져 있습니다. loopscope start로 켜세요.");
      if (!isAutostartOld(home)) return;
      if (insideAgent()) return say("로그인할 때 자동 실행은 아직 옛 위치를 가리킵니다. 일반 터미널에서 loopscope autostart on을 다시 실행하세요.");
      setAutostart(true, home); say("로그인할 때 자동 실행도 지금 위치로 고쳤습니다.");
    }, query ? ["", "조회용 서버(loopscope)는 에이전트가 이 PC의 기록을 읽게 합니다. 대화를 연 폴더의 프로젝트만 읽을 수 있고, 읽은 요약은 그 대화의 AI 모델에 전달됩니다.", "이 서버를 빼려면 --record-only를 붙여 다시 실행하세요."] : []);
  },
  async disconnect() {
    const plans = (target === undefined || target === "all" ? ["claude", "codex"] as Client[] : clients()).map((x) => planDisconnect(x, home)).filter((p) => p !== null);
    if (!plans.length) return say("연결돼 있지 않습니다.");
    await change(plans, () => say("", "연결을 지웠습니다. 저장한 기록은 그대로 있습니다."));
  },

  async start() {
    const c = settings(), { how, status } = await ensure(c);
    say(`수집기${{ on: "가 이미 켜져 있습니다", started: "가 켜졌습니다", renewed: "를 새 버전으로 다시 켰습니다" }[how]} (포트 ${c.port}, 프로세스 ${status.pid}). 화면은 loopscope open으로 엽니다.`);
  },
  async open() {
    const c = settings(), { how } = await ensure(c);
    if (how !== "on") say(how === "started" ? "수집기를 켰습니다." : "수집기를 새 버전으로 다시 켰습니다.");
    const url = await invite(c);
    if (opt.url) return say(url, "한 번만 쓸 수 있는 주소입니다. 2분 안에 브라우저에 붙여 넣으세요.");
    if (!await browse(url)) throw new Stop("브라우저를 열지 못했습니다. loopscope open --url로 주소를 받아 직접 여세요.");
    say(`브라우저에서 화면을 열었습니다: http://127.0.0.1:${c.port}`, "보이지 않으면 loopscope open --url로 주소를 받아 직접 여세요.");
  },
  // 끝낼 때까지 이 창에서 돈다. 설정이 없어도 쓸 수 있다.
  async demo() {
    const port = number("port", 1024, 65_535), { startDemo } = await import("./demo.ts"), d = await startDemo(port ?? undefined);
    const show = async () => { const url = await d.url(); if (opt.url || !await browse(url)) say(url, "한 번만 쓸 수 있는 주소입니다. 2분 안에 브라우저에 붙여 넣으세요."); else say(`브라우저에서 화면을 열었습니다: http://127.0.0.1:${d.port}`); };
    say("가상 프로젝트 세 개의 기록을 띄웁니다. 내 설정과 기록은 쓰지 않습니다."); await show(); say("Enter를 누르면 화면을 다시 열고, q와 Enter를 누르면 끝냅니다.");
    await new Promise<void>((ok, fail) => {
      process.stdin.setEncoding("utf8").on("data", (line: string) => { if (/^[qㅂ]/i.test(line)) ok(); else show().catch(fail); });
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => ok());
    }).finally(() => { process.stdin.pause(); return d.stop(); });
    say("끝냈습니다. 임시로 만든 기록은 지웠습니다.");
  },
  async stop() { say(await halt(settings()) ? "수집기를 껐습니다. 꺼져 있는 동안의 훅 이벤트는 보관했다가 다음에 켤 때 저장합니다." : "수집기가 켜져 있지 않습니다."); },
  autostart() {
    if (target !== "on" && target !== "off") throw new Stop("loopscope autostart on 또는 off로 쓰세요.");
    if (insideAgent()) throw new Stop("Claude나 Codex 안에서 등록하면 그 앱에만 보입니다. 일반 터미널에서 실행하세요.");
    if (target === "on") settings();
    setAutostart(target === "on", home);
    if (target === "off") return say("로그인할 때 켜지 않습니다.");
    say(...(autostartState() === "blocked" ? ["등록했지만 Windows 시작프로그램에서 꺼져 있어 켜지지 않습니다.", "Windows 설정 > 앱 > 시작프로그램에서 켜세요. 목록에는 콘솔 창 호스트로 보일 수 있습니다."] : ["Windows에 로그인할 때 수집기를 켭니다. 끄려면 loopscope autostart off."]));
  },

  async status() {
    const c = settings(), p = await probe(c), s = p.state === "on" ? p.status : null, box = waiting(home), now = Date.now(), installed = readState(home);
    const auto = isSupported ? [{ on: "로그인할 때 자동 실행", blocked: "자동 실행은 Windows 시작프로그램에서 꺼 둠", off: "자동 실행 안 함" }[autostartState()]] : [], detail = (...parts: string[]) => { const all = [...parts, ...auto]; return all.length ? ` (${all.join(", ")})` : ""; };
    say("수집기  " + (s ? "켜짐" + detail(`포트 ${c.port}`, `켠 지 ${span(now - s.started_at)}`, `열린 세션 ${s.sessions_open}개`) : p.state === "off" ? `꺼짐${detail()}. loopscope start로 켜세요` : `포트 ${c.port}을 다른 프로그램이 쓰고 있습니다`));
    for (const x of ["claude", "codex"] as Client[]) {
      const last = Math.max(0, ...(s?.signals.filter((g) => g.client === x).map((g) => g.last_at) ?? []));
      say(`연결    ${LABEL[x]}: ${!installed[x] ? "안 됨" : inspect(x, c, home).length ? "문제 있음. loopscope doctor로 확인하세요" : last ? `마지막 신호 ${ago(last, now)}` : s ? "연결됨, 아직 받은 기록 없음" : "연결됨"}`); // 꺼져 있으면 받은 적이 있는지 모른다
    }
    if (c.notify && c.notify.on_at !== null) say(`알림    ${!s ? "켜 두었지만 수집기가 꺼져 있어 보내지 않습니다" : (s.notify?.failed_at ?? 0) > (s.notify?.sent_at ?? 0) ? "마지막 알림을 보내지 못했습니다. loopscope doctor로 확인하세요" : s.notify?.sent_at ? `켜짐, 마지막으로 보낸 때 ${ago(s.notify.sent_at, now)}` : "켜짐, 아직 보낸 것 없음"}`);
    if (c.paused_at !== null) say("전체 기록을 멈춘 상태입니다. loopscope on --all로 다시 시작합니다.");
    if (box.files && !s) say(`보관 중인 이벤트 파일 ${box.files}개 (${Math.ceil(box.bytes / 1024)}KB)`);
    const gap = s?.gaps[0]; if (gap && now - gap.ended_at < 86_400_000) say(`최근 수집 공백: ${ago(gap.ended_at, now)}까지 ${span(gap.ended_at - gap.started_at)}${gap.dropped ? `, 버린 이벤트 ${gap.dropped}건` : ""}`);
    say("");
    if (!c.projects.length) return say("등록한 프로젝트가 없습니다. 기록할 폴더에서 loopscope on을 실행하세요.");
    table([["프로젝트", "상태", "오늘 요청", "도구 호출", "오류", "마지막 기록"], ...c.projects.map((x) => { const d = s?.projects.find((y) => y.id === x.id); return [x.alias, x.off_at === null ? "기록 중" : "멈춤", ...(d ? [d.requests, d.calls, d.errors].map(String) : ["-", "-", "-"]), d?.last_at ? ago(d.last_at, now) : "-"]; })], [2, 3, 4]);
  },

  // 저장한 것을 읽기만 한다. 수집기가 꺼져 있어도 볼 수 있다.
  report() {
    const c = settings(), days = number("days", 1, 400) ?? 7, p = target === undefined ? null : find(c, target);
    if (p === undefined || (target !== undefined && p === null)) throw new Stop(`등록하지 않은 별칭입니다: ${target}`);
    if (!c.projects.length || !existsSync(paths(home).db)) throw new Stop("아직 기록이 없습니다. loopscope status로 상태를 볼 수 있습니다.");
    const db = new DatabaseSync(paths(home).db, { readOnly: true, timeout: 3_000 });
    try {
      if ((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version !== SCHEMA_VERSION) throw new Stop("저장소가 다른 버전의 것입니다. loopscope start를 실행한 뒤 다시 보세요.");
      const r = gather(new Reader(db), p ? [p.id] : c.projects.map((x) => x.id), days), n = found(r), show = (rows: string[][]) => { if (rows.length > 1) { say(""); table(rows, rows[0]!.map((_, i) => i).slice(1)); } };
      say(`LoopScope ${p ? `${p.alias} ` : ""}보고서: ${title(r)}`, "");
      if (isEmpty(r)) return say("이 기간에는 기록이 없습니다. --days로 기간을 늘려 보세요.");
      say(...headline(r).map((l) => `  ${l}`));
      if (!p && r.usage.projects.length > 1) show(byProject(r));
      show(byModel(r)); show(heaviest(r)); show(failing(r));
      say("", n || r.alerts.trends.length ? `  이상 징후 ${n}건${n > r.alerts.items.length ? ` 중 최근 ${r.alerts.items.length}건` : ""}` : "  이상 징후 없음", ...[...trends(r), ...findings(r)].map((l) => `    ${l}`));
      if (r.usage.gaps.length) say("", `  수집기가 꺼져 있던 구간이 ${r.usage.gaps.length}번 있어 실제보다 적을 수 있습니다.`);
      say("", "  자세한 내용은 loopscope open으로 볼 수 있습니다.");
    } finally { db.close(); }
  },

  // 켜기 전에 시험 메시지를 하나 보내 본다. 가지 않으면 켜지 않는다.
  async alert() {
    const c = settings(), was = c.notify, isOn = !!was && was.on_at !== null, picked = (["findings", "done", "tokens", "daily", "weekly"] as const).some((k) => opt[k] !== undefined), lines = (n: NotifyChoice) => notifyWhen(n).map((l) => `- ${l}`);
    const send = async (entry: string, title: string, more: string[]) => {
      const result = await deliver(entry, letter([{ title, lines: more }]), { cwd: home });
      if (result === "failed" || result === "missing") throw new Stop("EchoLoop이 메시지를 보내지 못했습니다. echoloop status로 연결을 확인하세요.");
      say(result === "sent" ? "휴대폰으로 메시지를 보냈습니다. 왔는지 확인하세요." : "EchoLoop의 답이 없어 보냈는지 알 수 없습니다. 휴대폰을 확인하세요.");
    };
    const entry = () => { const file = findEchoLoop(was?.echoloop, { askNpm: true }); if (!file) throw new Stop("EchoLoop을 찾지 못했습니다. 휴대폰 알림은 EchoLoop으로 보내므로, EchoLoop을 설치하고 echoloop setup을 마친 뒤 다시 실행하세요."); return file; };

    if (target === undefined) {
      if (picked) throw new Stop("고를 때는 on을 함께 쓰세요. 예: loopscope alert on --daily 21:00");
      const s = await probe(c), at = s.state === "on" ? s.status.notify : undefined, now = Date.now();
      if (!was || !isOn) return say(`휴대폰 알림이 꺼져 있습니다.${was ? "" : " EchoLoop을 쓰고 있으면 loopscope alert on으로 켤 수 있습니다."}`);
      say("휴대폰 알림이 켜져 있습니다. EchoLoop으로 보냅니다.", ...lines(was).map((l) => `  ${l}`));
      if (s.state !== "on") say("수집기가 꺼져 있어 지금은 보내지 않습니다. loopscope start로 켜세요.");
      else if (at?.failed_at && at.failed_at > (at.sent_at ?? 0)) say(`마지막 알림을 보내지 못했습니다 (${ago(at.failed_at, now)}). loopscope alert test로 확인하세요.`);
      else say(at?.sent_at ? `마지막으로 보낸 때: ${ago(at.sent_at, now)}` : "아직 보낸 알림이 없습니다.");
      return;
    }
    if (target === "off") { if (!was || !isOn) return say("휴대폰 알림은 이미 꺼져 있습니다."); was.on_at = null; writeConfig(home, c); return say("휴대폰 알림을 껐습니다. 고른 것은 남겨 두었으니 loopscope alert on으로 다시 켤 수 있습니다."); }
    if (target === "test") return send(entry(), "시험 메시지입니다", ["이 메시지가 보이면 알림을 받을 수 있습니다."]);
    if (target !== "on") throw new Stop("loopscope alert on, off, test 중에서 쓰세요.");
    const next = chosen(was), file = entry();
    if (!lines(next).length) throw new Stop("받을 것을 하나 이상 고르세요. 모두 끄려면 loopscope alert off를 쓰세요.");
    say("EchoLoop에 연결해 둔 휴대폰(텔레그램이나 디스코드)으로 이런 때 알립니다.", ...lines(next).map((l) => `  ${l}`), "", "알림에는 프로젝트 별칭, 제품과 도구의 이름, 횟수, 시간, 토큰, 추정 비용이 들어가고, 텔레그램이나 디스코드의 서버를 거칩니다.", "대화 내용과 명령어, 폴더 경로는 저장하지 않으므로 보내지 않습니다. EchoLoop의 설정과 답장 기능은 그대로입니다.", "확인하려고 메시지를 하나 보냅니다.");
    if (opt["dry-run"]) return;
    if (!await agreed()) return say("바꾸지 않았습니다.");
    await send(file, isOn ? "알림 설정을 바꿨습니다" : "알림을 켰습니다", [...lines(next), "", "이 알림에 답장해도 전달되지 않습니다. 끄려면 PC에서 loopscope alert off를 실행하세요."]);
    c.notify = { on_at: Date.now(), echoloop: file, ...next }; writeConfig(home, c);
    const { how } = await ensure(c); say(`${isOn ? "바꾼 대로 보냅니다" : "휴대폰 알림을 켰습니다"}.${how === "on" ? "" : " 꺼져 있던 수집기도 켰습니다."}`);
  },

  async doctor() {
    const list = await diagnose(home), mark = { ok: "정상", warn: "주의", fail: "문제" };
    for (const area of new Set(list.map((x) => x.area))) { say(area); for (const x of list.filter((y) => y.area === area)) { say(`  ${mark[x.level]}  ${x.text}`); if (x.fix) say(`        해결: ${x.fix}`); } }
    const bad = list.filter((x) => x.level === "fail").length;
    say("", bad ? `문제 ${bad}건을 찾았습니다.` : "문제를 찾지 못했습니다.");
    return bad ? 1 : 0;
  },
};

if (opt.version) say(VERSION);
else {
  const run = opt.help ? commands.help! : Object.hasOwn(commands, command) ? commands[command]! : null;
  if (!run) { console.error(`없는 명령입니다: ${command}\nloopscope --help로 사용법을 볼 수 있습니다.`); process.exitCode = 1; }
  else try { process.exitCode = (await run()) || 0; }
  catch (e) { console.error((e as Error).message); if (!(e instanceof Stop) && existsSync(home) && process.env.LOOPSCOPE_DEBUG) console.error((e as Error).stack); process.exitCode = 1; }
}
