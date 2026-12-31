// 공개용 소개 페이지와 데모 시험. 먼저 npm run build와 npm run site로 만든다. 사용법: node test/e2e/site.mjs [--shots=폴더] [--at=이미 올린 주소]
// 같은 가상 기록을 넣은 진짜 수집기의 화면을 나란히 열어, 데모가 진짜 제품과 같은 것을 보여 주는지 글자로 견준다. 사용자의 설정과 기록은 쓰지 않는다.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startCollector } from "../../dist/collector.js";
import { HEADER } from "../../dist/config.js";
import { DEMO_AT, seed } from "../../dist/demo.js";
import { look, openBrowser } from "./lib/browser.mjs";
import { RAW, listen, sleep } from "./lib/common.mjs";
import { freePort, report, verdict } from "./lib/lab.mjs";

const given = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3), dist = resolve("site/dist"), shots = given("shots"); if (!existsSync(join(dist, "index.html"))) { console.error("site/dist가 없습니다. 먼저 npm run site를 실행하세요."); process.exit(2); } if (shots) mkdirSync(shots, { recursive: true });
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".md": "text/plain; charset=utf-8" };
// 주소가 깊은 정적 호스팅(이름.github.io/저장소)처럼 하위 폴더에서 내보낸다.
const host = createServer((req, res) => { const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/deep\/site\//, ""), file = join(dist, name || "index.html"); if (!req.url.startsWith("/deep/site/") || name.includes("..") || !existsSync(file)) { res.writeHead(404).end(); return; } res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file)); });
const local = `http://127.0.0.1:${await listen(host)}/deep/site/`, web = given("at")?.replace(/\/?$/, "/") ?? local, disk = `${pathToFileURL(dist).href}/`;

const home = join(RAW, "site", "home"), port = await freePort(), at = `http://127.0.0.1:${port}/`, begun = Date.now(), { config, sessions: S } = seed(home, { port, now: DEMO_AT }), collector = await startCollector({ home, now: () => DEMO_AT + Date.now() - begun }), browser = await openBrowser(), pages = [];
const { check, note, print } = report("공개 페이지"), blank = async (o) => { const p = await browser.page(o); pages.push(p); return p; };
const real = async (o) => { const p = await blank(o); await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `{ const real = Date.now, begun = real(); Date.now = () => ${DEMO_AT} + real() - begun; }` }); await p.open(`${at}#c=${(await (await fetch(`${at}v1/invite`, { method: "POST", headers: { [HEADER]: config.key } })).json()).code}`); await p.sees("최근 세션"); return p; };
const big = S.long.out.find((e) => e.kind === "tool.finished" && e.outcome === "error"), odd = S.unusual.out.find((e) => e.tool === "mcp__shop_api__find_orders"), flagged = S.troubled.out.filter((e) => e.kind === "turn.started")[1].turn;
const ROUTES = [["#/sessions", "최근 세션"], [`#/sessions/${S.example.key}`, "3회 중 2회 실패"], [`#/sessions/${S.long.key}`, "번째"], [`#/sessions/${S.long.key}/${big.turn}/${big.call}`, "고른 기록"], [`#/sessions/${S.unusual.key}/${odd.turn}/${odd.call}`, "내부 단계"], [`#/sessions/${S.troubled.key}/${flagged}`, "반복 호출 의심"], ["#/tools", "실패율"], ["#/tools?days=90&client=codex", "실패율"], ["#/usage", "모델별"], ["#/usage?days=1&client=claude", "모델별"], ["#/usage?days=90", "모델별"], ["#/alerts?days=14", "찾는 기준"], ["#/status", "loopscope doctor"]];
// 화면이 다 그려져 더 바뀌지 않을 때의 글자. 연결 상태의 켠 시각만 데모에서 따로 정하므로 뺀다.
const settled = async (p, base, [hash, word]) => { await p.open(base + hash); if (word === "고른 기록") await p.wait(() => document.querySelector("[aria-label='고른 기록']")?.innerText); else await p.sees(word); let last = ""; for (let i = 0; i < 40; i++) { await sleep(120); const now = await p.text(); if (now && now === last) break; last = now; } return last.replace(/켠 시각 (오늘 )?[\d:]+/, "켠 시각"); };

async function same() {
  const [mine, theirs, far] = await Promise.all([blank(), real(), blank()]); await far.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  const texts = []; for (const [p, base] of [[mine, `${web}demo.html`], [theirs, at], [far, `${web}demo.html`]]) texts.push((async () => { const out = []; for (const r of ROUTES) out.push(await settled(p, base, r)); return out; })());
  const [a, b, c] = await Promise.all(texts), wrong = (x, y) => ROUTES.filter((_, i) => x[i] !== y[i]).map(([h], i) => h), first = (x, y) => { const i = x.findIndex((v, k) => v !== y[k]); if (i < 0) return ""; const n = [...x[i]].findIndex((ch, k) => ch !== y[i][k]); return `${ROUTES[i][0]} …${x[i].slice(Math.max(0, n - 30), n + 50)} ↔ …${y[i].slice(Math.max(0, n - 30), n + 50)}`; };
  check("데모의 화면이 진짜 제품과 글자까지 같음", !wrong(a, b).length, first(a, b) || `화면 ${ROUTES.length}개, ${a.join("").length.toLocaleString("ko-KR")}자`); check("뉴욕 시간대에서 열어도 같은 날짜와 시각으로 보임", !wrong(a, c).length, first(a, c) || `화면 ${ROUTES.length}개`);
  await mine.open(`${web}demo.html#/sessions/${S.example.key}`); await mine.sees("3회 중 2회 실패"); await mine.click("input[type=search]"); await mine.type("release"); await mine.wait(() => { const l = [...document.querySelectorAll("[aria-label='세션 목록'] li")]; return l.length > 0 && l.every((x) => x.innerText.includes("release-notes")); }); check("데모에서 세션을 찾을 수 있음", true);
  await mine.open(`${web}demo.html#/sessions/${S.long.key}`); await mine.sees("번째"); await mine.click("button", "다음 실패"); check("데모에서 실패한 호출로 이동할 수 있음", await mine.wait(() => /c_[0-9a-f]+$/.test(location.hash) && document.querySelector("tr:has(a[aria-current])")?.innerText.includes("실패")));
  await mine.open(`${web}index.html`); await mine.sees("설치"); check("데모가 브라우저에 아무것도 저장하지 않음", await mine.run(() => localStorage.length === 0 && sessionStorage.length === 0 && document.cookie === ""));
}

async function intro() {
  for (const [name, base] of [["주소로 열기", web], ["파일을 바로 열기", disk]]) {
    const p = await blank(); await p.open(`${base}index.html`); await p.sees("AI 코딩이 어디서 오래 걸렸는지"); const links = await p.run(() => [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"))), dead = [];
    for (const l of links) { if (l.startsWith("#")) { if (!await p.run((id) => !!document.getElementById(id), l.slice(1))) dead.push(l); } else if (!/^https:/.test(l) && !existsSync(join(dist, l.split("#")[0]))) dead.push(l); }
    const image = await p.wait(() => { const i = document.querySelector("img"); return i.complete && i.naturalWidth; }); check(`${name}: 그림이 보이고 끊긴 링크가 없음`, image > 1000 && !dead.length, dead.join(", ") || `링크 ${links.length}개`);
    for (const l of links.filter((x) => x.startsWith("demo.html#"))) { await p.open(base + l); await p.sees(({ sessions: "3회 중 2회 실패", tools: "실패율", usage: "모델별", alerts: "찾는 기준" })[l.split("/")[1]]); }
    await p.open(`${base}demo.html`); await p.sees("가상 기록으로 만든 데모입니다."); await p.sees("턴 시간"); await p.click("a", "소개 보기"); await p.sees("AI 코딩이 어디서 오래 걸렸는지"); check(`${name}: 소개에서 데모로, 데모에서 소개로 오갈 수 있음`, true);
  }
}

async function sizes() {
  const found = [], VIEWS = [["intro", "index.html", "설치"], ["demo", "demo.html", "턴 시간"], ["alerts", "demo.html#/alerts", "찾는 기준"]];
  await Promise.all([[390, 844], [768, 1024], [1024, 768], [1440, 900]].map(async ([w, h]) => {
    const p = await blank({ width: w, height: h });
    for (const [name, path, text] of VIEWS) { await p.open(web + path); await p.sees(text); await sleep(400); const r = await p.run(look), mute = await p.nameless(), where = `${name} ${w}px`; if (r.wide > 0 || r.out.length) found.push(`${where} 넘침 ${r.wide}px ${r.out.slice(0, 3).join(" | ")}`); if (name === "intro" && r.cut.length) found.push(`${where} 잘림 ${r.cut.slice(0, 3).join(" | ")}`); if (r.faint.length) found.push(`${where} 흐림 ${r.faint.slice(0, 3).join(" | ")}`); if (mute.length) found.push(`${where} 이름 없음 ${mute.join()}`); if (shots) await p.shot(join(shots, `${name}-${w}.png`)); }
  }));
  check("네 가지 폭에서 넘치거나 잘리거나 흐린 글자가 없고, 단추와 링크에 이름이 있음", !found.length, found.join("\n          ") || "390, 768, 1024, 1440px");
  const p = await blank(); await p.open(`${web}index.html`); const levels = await p.run(() => [...document.querySelectorAll("h1, h2, h3")].map((h) => Number(h.tagName[1]))); check("제목의 단계가 건너뛰지 않고 큰 제목은 하나임", levels[0] === 1 && levels.filter((l) => l === 1).length === 1 && levels.every((l, i) => !i || l <= levels[i - 1] + 1), levels.join(""));
}

setTimeout(() => { console.log("90초 안에 끝나지 않아 멈춥니다."); browser.close().finally(() => verdict(print() + 1)); }, 90_000).unref();
await Promise.all([same, intro, sizes].map((f) => f().catch((e) => check(`${f.name} 시험을 끝까지 진행`, false, e.stack.split("\n").slice(0, 4).join("\n          ")))));
const urls = pages.flatMap((p) => p.urls).filter((u) => !u.startsWith("data:") && u !== "about:blank"), outside = [...new Set(urls.filter((u) => ![web, disk, at].some((b) => u.startsWith(b))))]; check("페이지 밖으로 요청을 보내지 않음", !outside.length, outside.slice(0, 3).join(", ") || `요청 ${urls.length}건`);
const bad = pages.flatMap((p) => p.problems); check("화면 오류가 없음", !bad.length, bad.slice(0, 3).join(" / ")); if (shots) note(`그림: ${shots}`);
await browser.close(); await collector.stop(); host.close(); verdict(print());
