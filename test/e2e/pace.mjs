// 이벤트가 생긴 뒤 화면에 나타나기까지의 시간을 잰다. 먼저 npm run build로 만든다. 사용법: node test/e2e/pace.mjs [--events=3000] [--rate=100]
// 한 세션의 한 턴에 도구 호출을 계속 보내고, 브라우저가 그 줄을 실제로 그린 시각을 적는다. 호출 하나는 시작과 끝, 이벤트 두 개다.
// 보내는 쪽과 화면이 같은 PC라서 시각을 그대로 견줄 수 있다. 완료 기준: 1만 건을 초당 100건씩, P95 2초 이내, 누락 0건
import { join, resolve } from "node:path";
import { startCollector } from "../../dist/collector.js";
import { HEADER } from "../../dist/config.js";
import { openBrowser } from "./lib/browser.mjs";
import { RAW, sleep, until } from "./lib/common.mjs";
import { Session, seed } from "../../dist/demo.js";
import { freePort, report, verdict } from "./lib/lab.mjs";

const opt = (k, d) => Number(process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d), CALLS = Math.round(opt("events", 3000) / 2), RATE = opt("rate", 100), pct = (list, p) => { const s = [...list].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)] ?? NaN; }, ms = (n) => `${Math.round(n)}ms`;
const home = join(RAW, "pace", "home"), port = await freePort(), at = `http://127.0.0.1:${port}/`, { config, projects } = seed(home, { port, days: 15 }), collector = await startCollector({ home, webDir: resolve("dist/web"), log: () => {} });
const post = (path, body = {}) => fetch(at + path, { method: "POST", headers: { "content-type": "application/json", [HEADER]: config.key }, body: JSON.stringify(body) }), s = new Session(projects.docs, "claude", Date.now()), send = async (events) => { if ((await post("ingest", { intake: "0".repeat(16), client: "claude", sessions: [s.key], events })).status !== 200) throw new Error("수집기가 거절함"); }, failed = []; // 보내다 난 오류는 모아 두었다가 끝에서 알린다. 그래야 브라우저를 닫고 끝난다
const { check, note, print } = report(`화면 반영 (이벤트 ${CALLS * 2}건, 초당 ${RATE}건)`), browser = await openBrowser(), page = await browser.page();
try {
  s.turn(); for (const e of s.out) e.at = Date.now(); await send(s.out.splice(0)); await page.open(`${at}#c=${(await (await post("v1/invite")).json()).code}`); await page.sees("턴 시간"); await page.open(`${at}#/sessions/${s.key}`); await page.sees("아직 도구나 모델을 쓰지 않았습니다");
  // 그려진 줄마다 처음 보인 시각과, 결과가 나온 것을 처음 본 시각을 적는다. 그린 다음 순간의 시각을 쓴다.
  await page.run(() => { const seen = (window.seen = new Map()); let due = false; const look = () => { due = false; const now = Date.now(); for (const a of document.querySelectorAll("a[data-call]")) { const id = a.dataset.call, v = seen.get(id) ?? { start: now, end: null }; if (v.end === null && a.closest("tr").innerText.includes("성공")) v.end = now; seen.set(id, v); } }; new MutationObserver(() => { if (!due) { due = true; requestAnimationFrame(() => setTimeout(look)); } }).observe(document.body, { subtree: true, childList: true, characterData: true }); });
  const sent = new Map(), begin = Date.now(), every = 2000 / RATE; let n = 0; const base = { project: projects.docs, client: "claude", source: "hook", session: s.key, turn: s.turnId, tool: "Read" }, id = (p, k, w) => `${p}_${(0xa000000 + k).toString(16).padStart(w, "0")}`, jobs = [];
  for (let k = 0; k < CALLS; k++) { // 정한 시각에 보낸다. 늦어지면 밀린 것을 바로 보내 전체 속도를 지킨다
    const wait = begin + k * every - Date.now(); if (wait > 0) await sleep(wait); const call = id("c", k, 16), start = Date.now(); sent.set(call, { start, end: 0 }); jobs.push(send([{ ...base, id: id("e", 2 * k, 24), kind: "tool.started", at: start, call }]).catch((e) => failed.push(e)));
    jobs.push(sleep(15 + (k % 7) * 40).then(() => { const end = Date.now(); sent.get(call).end = end; n++; return send([{ ...base, id: id("e", 2 * k + 1, 24), kind: "tool.finished", at: end, call, outcome: "success", duration_ms: end - start, evidence: "PostToolUse" }]); }).catch((e) => failed.push(e)));
  }
  await Promise.all(jobs); if (failed.length) throw new Error(`보내지 못한 것 ${failed.length}건: ${failed[0].cause?.message ?? failed[0].message}`); const took = (Date.now() - begin) / 1000, won = CALLS.toLocaleString("ko-KR"); await page.wait((t) => document.querySelector("[role=main]").innerText.replace(/\s+/g, " ").includes(t), `도구 ${won}회`); await page.wait(() => !document.querySelector("table").innerText.includes("실행 중")); await sleep(300);
  const seen = new Map(await page.run(() => [...window.seen])), starts = [], ends = []; let missing = 0; for (const [k, v] of sent) { const x = seen.get(k); if (!x || x.end === null) { missing++; continue; } starts.push(x.start - v.start); ends.push(x.end - v.end); } const all = [...starts, ...ends];
  check("화면에 나타나기까지 P95 2초 이내", pct(all, 0.95) <= 2000, `P50 ${ms(pct(all, 0.5))}, P95 ${ms(pct(all, 0.95))}, 최대 ${ms(Math.max(...all))}`); check("빠진 것이 없음", missing === 0 && n === CALLS, `호출 ${won}건 가운데 화면에서 결과를 보지 못한 것 ${missing}건`);
  check("보낸 속도가 정한 속도와 같음 (이 시험이 성립하는 조건)", Math.abs((CALLS * 2) / took / RATE - 1) < 0.05, `${took.toFixed(1)}초 동안 초당 ${((CALLS * 2) / took).toFixed(0)}건`); check("화면 오류가 없음", !page.problems.length, page.problems.slice(0, 2).join(" / ")); note(`시작이 보이기까지 P95 ${ms(pct(starts, 0.95))}, 끝이 보이기까지 P95 ${ms(pct(ends, 0.95))}`);
} catch (e) { check("시험을 끝까지 진행", false, e.stack); }
await browser.close(); await collector.stop(); verdict(print());
