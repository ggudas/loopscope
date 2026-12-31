// 휴대폰 알림. 무엇을 언제 보낼지 고르고 같은 일은 한 번만 보낸다. 보내는 일은 EchoLoop에 맡긴다(echoloop.ts).
// 별칭, 제품과 도구의 이름, 횟수, 시간, 토큰만 적는다. 원문과 명령어, 폴더 경로는 저장한 적이 없어 보낼 수도 없다.
import { DatabaseSync } from "node:sqlite";
import type { Alert } from "./api.ts";
import { isActive, paths, type Config } from "./config.ts";
import { deliver, findEchoLoop, type Delivery } from "./echoloop.ts";
import { tokens } from "./measure.ts";
import { Reader, midnight, type Finished } from "./query.ts";
import { found, gather, headline, isEmpty, title, trends, type Report } from "./report.ts";
import { localDate, type Store } from "./store.ts";
import { CLIENTS, count, errorType, findingLine, place, span } from "./words.ts";

const MIN = 60_000;
const FRESH_MS = 10 * MIN; // 이보다 지난 일은 보내지 않는다. PC가 절전에서 깨거나 수집기를 다시 켰을 때 지난 일이 몰려오지 않는다
const GAP_MS = 5 * MIN; // 이상 징후는 적어도 이만큼 띄우고, 그사이의 것은 묶어서 보낸다
const AGAIN_MS = 60 * MIN; // 같은 세션에서 같은 것이 또 걸려도 이 동안은 보내지 않는다
const SETTLE_MS = 10_000; // 턴이 끝난 뒤 조금 늦게 오는 토큰을 기다린다
const TOKENS_MS = MIN; // 오늘 쓴 토큰을 다시 세는 간격
const RETRY_MS = 30_000, RETRY_MAX_MS = 5 * MIN; // 보내지 못했을 때 다시 해 보는 간격. 실패할 때마다 두 배로 늘린다
const LINES = 8; // 메시지 하나에 싣는 이상 징후의 수

export interface Block { title: string; lines: string[] }
// EchoLoop은 마크다운을 읽는다. 휴대폰에서 다른 알림과 구별되도록 이름을 앞에 적는다.
export const letter = (blocks: Block[]) => blocks.map((b, i) => [`**${i ? "" : "LoopScope · "}${b.title}**`, ...b.lines].join("\n")).join("\n\n").slice(0, 3_500);

const who = (x: Alert | Finished) => `${place(x)} (${CLIENTS[x.client]})`;
const findingsBlock = (list: Alert[], now: number): Block => ({ title: `이상 징후${list.length > 1 ? ` ${count(list.length)}건` : ""}`, lines: [...list.slice(0, LINES).map((a) => `- ${findingLine(a, now)}\n  ${who(a)}`), ...(list.length > LINES ? [`- 그 밖에 ${count(list.length - LINES)}건`] : [])] });
function finishedBlock(t: Finished): Block {
  const used = tokens(t), why = t.outcome === "error" && errorType(t.error_type);
  return { title: t.outcome === "error" ? "작업이 오류로 끝났습니다" : "작업이 끝났습니다", lines: [`- ${who(t)}`, `- ${[span(t.ended_at - t.started_at), `도구 ${count(t.tool_calls)}회${t.tool_errors ? ` (실패 ${count(t.tool_errors)}회)` : ""}`, used && `토큰 ${count(used.total)}`].filter(Boolean).join(", ")}`, ...(why ? [`- ${why}`] : [])] };
}
export function reportBlocks(r: Report): Block[] {
  const { usage: u, alerts: a } = r, n = found(r), used = u.projects.filter((p) => tokens(p));
  return [
    { title: `${r.days === 1 ? "하루" : "주간"} 보고 · ${title(r)}`, lines: [...headline(r), ...(used.length > 1 ? [`프로젝트별 토큰: ${used.slice(0, 5).map((p) => `${p.alias} ${count(tokens(p)!.total)}`).join(", ")}`] : []), ...(r.days === 1 ? trends(r) : [])].map((l) => `- ${l}`) },
    ...(n ? [{ title: `이상 징후 ${count(n)}건`, lines: [...a.items.map((x) => `- ${findingLine(x, a.now)}\n  ${who(x)}`), ...(n > a.items.length ? [`- 그 밖에 ${count(n - a.items.length)}건`] : [])] }] : []),
  ];
}

// 가장 가까이 지나간 정해 둔 시각. 주간 보고는 월요일만 센다.
function lastDue(now: number, time: string, isWeekly: boolean): number {
  const [h, m] = time.split(":").map(Number) as [number, number], d = new Date(now);
  for (let back = 0; back <= 7; back++) { const due = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back, h, m); if (due.getTime() <= now && (!isWeekly || due.getDay() === 1)) return due.getTime(); }
  return -Infinity;
}

export interface NotifierOptions { home: string; store: Store; config: () => Config; now: () => number; log: (line: string) => void; send?: ((message: string) => Promise<Delivery>) | undefined }
export function createNotifier({ home, store, config, now, log, send = (message) => deliver(findEchoLoop(config().notify?.echoloop), message, { cwd: home }) }: NotifierOptions) {
  let db: DatabaseSync | null = null, reader: Reader | null = null, asOf: number | null = null, running: Promise<void> | null = null, isClosed = false;
  let grouped = -Infinity, counted = -Infinity, waitUntil = -Infinity, failures = 0;
  const told = new Map<string, number>(); // 이상 징후를 마지막으로 알린 때
  const read = () => (reader ??= new Reader((db = new DatabaseSync(paths(home).db, { readOnly: true, timeout: 3_000 })), () => asOf ?? now()));

  // 보냈거나 보냈을 수도 있으면 다시 보내지 않는다. 보내지 못한 것이 분명할 때만 나중에 다시 한다.
  async function post(blocks: Block[], keys: { key: string; project?: string }[]): Promise<boolean> {
    const result = await send(letter(blocks)), t = now(), isDone = result === "sent" || result === "unknown";
    if (isClosed) return false;
    if (isDone) for (const { key, project } of keys) store.notice(key, project ?? null);
    store.setMeta(result === "sent" ? "notify_sent_at" : "notify_failed_at", t);
    if (result !== "sent") log(`알림: ${{ failed: "EchoLoop이 보내지 못함", unknown: "EchoLoop의 답이 없음", missing: "EchoLoop을 찾지 못함" }[result]}`);
    failures = isDone ? 0 : failures + 1; waitUntil = isDone ? -Infinity : t + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (failures - 1));
    return isDone;
  }

  async function work() {
    const c = config(), n = c.notify, t = now();
    if (!n || n.on_at === null || t < waitUntil) return;
    const since = Math.max(n.on_at, t - FRESH_MS), active = c.projects.filter((p) => isActive(c, p.id, t)).map((p) => p.id), blocks: Block[] = [], keys: { key: string; project?: string }[] = [];
    if (active.length) {
      const ended = n.done === null ? [] : read().finished(active, { since, until: t - SETTLE_MS, longerThan: n.done * MIN }).filter((x) => !store.noticed(`done:${x.session}/${x.turn}`));
      for (const x of ended) { blocks.push(finishedBlock(x)); keys.push({ key: `done:${x.session}/${x.turn}`, project: x.project }); }

      if (n.findings && t - grouped >= GAP_MS) {
        const list: Alert[] = [], own = new Set(keys.map((k) => k.key));
        for (const a of read().recent(active, since)) {
          const key = `alert:${a.session}/${a.turn}/${a.rule}/${a.name}/${a.command}`, same = `${a.session}/${a.rule}/${a.name}/${a.command}`, end = `done:${a.session}/${a.turn}`;
          if (store.noticed(key)) continue;
          if (a.ended_at !== null && (a.rule === "waiting" || a.rule === "silent" || a.rule === "long_call" || a.rule === "long_turn")) continue; // 이미 지나간 기다림은 알릴 것이 없다
          if (a.rule === "turn_failed" && (own.has(end) || store.noticed(end))) continue; // 작업이 오류로 끝났다고 알렸다
          if (t - (told.get(same) ?? -Infinity) < AGAIN_MS) { store.notice(key, a.project); continue; }
          list.push(a); keys.push({ key, project: a.project });
        }
        if (list.length) blocks.push(findingsBlock(list, t));
        if (blocks.length && await post(blocks, keys)) { if (list.length) { grouped = t; for (const a of list) told.set(`${a.session}/${a.rule}/${a.name}/${a.command}`, t); } }
      } else if (blocks.length) await post(blocks, keys);
      for (const [key, at] of told) if (t - at >= AGAIN_MS) told.delete(key);
    }
    if (isClosed || now() < waitUntil) return;

    const all = c.projects.map((p) => p.id), limit = `tokens:${localDate(t)}:${n.tokens}`;
    if (n.tokens !== null && Math.abs(t - counted) >= TOKENS_MS && !store.noticed(limit)) {
      counted = t; const used = tokens(read().usage(all, { days: 1 }).total)?.total ?? 0;
      if (used >= n.tokens && !await post([{ title: "오늘 토큰이 정해 둔 한도를 넘었습니다", lines: [`- 지금까지 ${count(used)}, 한도 ${count(n.tokens)}`] }], [{ key: limit }])) return;
    }

    for (const [kind, time, days] of [["daily", n.daily, 1], ["weekly", n.weekly, 7]] as const) {
      if (time === null) continue;
      const due = lastDue(t, time, days === 7), key = `${kind}:${localDate(due)}`;
      if (due < n.on_at || store.noticed(key)) continue;
      // 오전에 받는 하루 보고와 주간 보고는 어제까지, 오후에 받는 하루 보고는 그날 지금까지를 센다. 늦게 보내도 다음 날의 것은 넣지 않는다.
      let r: Report; asOf = days === 7 || time < "12:00" ? midnight(due) - 1 : Math.min(t, midnight(due, 1) - 1);
      try { r = gather(read(), all, days, LINES); } finally { asOf = null; }
      if (isEmpty(r)) store.notice(key); else if (!await post(reportBlocks(r), [{ key }])) return;
    }
  }

  return {
    // 겹쳐 부르면 앞의 것이 끝나기를 기다린다
    tick: (): Promise<void> => isClosed ? Promise.resolve() : (running ??= work().catch((e: Error) => log(`알림 처리 실패: ${e.name}`)).finally(() => { running = null; })),
    status: () => ({ sent_at: store.meta("notify_sent_at"), failed_at: store.meta("notify_failed_at") }),
    // 보내는 중이면 잠깐 기다린다. 보낸 것을 적어 두지 못하면 다시 켰을 때 한 번 더 보내게 된다.
    async close(waitMs = 3_000) { await Promise.race([running, new Promise((ok) => setTimeout(ok, running ? waitMs : 0))]); isClosed = true; db?.close(); db = reader = null; },
  };
}
