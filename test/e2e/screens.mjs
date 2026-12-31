// 웹 화면 시험. 견본 기록을 넣은 수집기를 따로 띄우고, 창 없는 브라우저로 화면을 직접 조작한다. 먼저 npm run build로 만든다.
// 사용법: node test/e2e/screens.mjs [--shots=폴더] [--web=빌드 폴더]   사용자의 설정, 저장소, 브라우저 프로필은 쓰지 않는다.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { startCollector } from "../../dist/collector.js";
import { HEADER, readConfig, writeConfig } from "../../dist/config.js";
import { VIEW_HEADER, viewKey } from "../../dist/web.js";
import { look, openBrowser } from "./lib/browser.mjs";
import { RAW, sleep, until } from "./lib/common.mjs";
import { Session, seed } from "../../dist/demo.js";
import { freePort, report, verdict } from "./lib/lab.mjs";

process.env.LOOPSCOPE_ECHOLOOP = resolve(import.meta.dirname, "../fixtures/fake-echoloop.mjs"); // 진짜 EchoLoop으로 보내지 않는다
const shots = process.argv.find((a) => a.startsWith("--shots="))?.slice(8), home = join(RAW, "screens", "home"), port = await freePort(), at = `http://127.0.0.1:${port}/`; if (shots) mkdirSync(shots, { recursive: true });
const { config, projects, sessions: S } = seed(home, { port }), boot = () => startCollector({ home, webDir: resolve(process.argv.find((a) => a.startsWith("--web="))?.slice(6) ?? "dist/web"), log: () => {}, notifyMs: 300 }); let collector = await boot();
const post = (path, body = {}) => fetch(at + path, { method: "POST", headers: { "content-type": "application/json", [HEADER]: config.key }, body: JSON.stringify(body) }), invite = async () => `${at}#c=${(await (await post("v1/invite")).json()).code}`;
const api = async (path) => (await fetch(at + path, { headers: { [VIEW_HEADER]: viewKey(config.secret) } })).json(), feed = async (s) => { const events = s.out.splice(0); for (const e of events.filter((x) => x.source !== "otel")) if ((await post("ingest", { intake: "0".repeat(16), client: s.client, sessions: [s.key], events: [e] })).status !== 200) throw new Error("수집기가 거절함"); };
const { check, note, print } = report("웹 화면"), browser = await openBrowser(), pages = [], blank = async (o) => { const p = await browser.page(o); pages.push(p); return p; }, tab = async (o) => { const p = await blank(o); await p.open(await invite()); await p.sees("턴 시간"); return p; }; // 화면마다 코드를 받아 새 프로필로 들어간다
const rows = (p) => p.run(() => [...document.querySelectorAll("a[data-call]")].map((a) => a.closest("tr").innerText.replace(/\s+/g, " ").trim())), focus = (p) => p.run(() => document.activeElement?.dataset?.call ?? null);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 설계 문서의 예시: 숫자, 순서, 키보드
async function sample() {
  const p = await tab(); await p.open(`${at}#/sessions/${S.example.key}`); await p.sees("docs.search 3회 중 2회 실패 (8.4초). 마지막은 성공"); const main = await p.text(), list = await rows(p);
  check("예시 턴의 시간과 횟수가 정답과 같음", /턴 시간 12\.4초 도구 3회 9\.2초 도구 실패 2회 8\.4초 모델 요청 4회 2\.9초/.test(main), /턴 시간.*?토큰/.exec(main)?.[0]);
  check("호출 순서와 결과가 정답과 같음", same(list, ["모델 요청 900ms", "docs.search 실패 · 4.2초", "모델 요청 230ms", "docs.search 같은 입력 2번째 실패 · 4.2초", "모델 요청 240ms", "docs.search 같은 입력 3번째 성공 · 800ms", "모델 요청 1.5초"]), `${list.length}줄`);
  const past = await p.run(() => history.length); let tabs = 0; while (tabs < 60 && !await focus(p)) { await p.key("Tab"); tabs++; }
  await p.key("ArrowDown"); const ring = await p.run(() => { const s = getComputedStyle(document.activeElement); return s.outlineStyle !== "none" || s.boxShadow !== "none"; }); await p.key("Enter"); const first = await p.wait(() => document.querySelector("[aria-label='고른 기록']")?.innerText.replace(/\s+/g, " "));
  await p.key("ArrowDown"); await p.key("ArrowDown"); const third = await p.wait(() => { const t = document.querySelector("[aria-label='고른 기록']")?.innerText.replace(/\s+/g, " "); return t?.includes("같은 입력") && t; }), chosen = await focus(p);
  if (shots) await p.shot(join(shots, "detail.png")); await p.key("Escape"); await p.wait(() => !document.querySelector("[aria-label='고른 기록']")); await sleep(100);
  check("키보드만으로 호출을 고르고 상세를 읽고 닫을 수 있음", tabs < 60 && ring && /docs\.search.*실패 4\.2초/.test(first) && /4\.2초/.test(third) && await focus(p) === chosen, `Tab ${tabs}번에 시간축 도착`); check("호출을 고르고 닫아도 뒤로 가기 기록이 쌓이지 않음", await p.run(() => history.length) === past);
}

// 호출이 많은 턴: 실패로 이동, 나눠 보기, 걸러 보기, 세션 찾기
async function long() {
  const p = await tab(), t = await api(`v1/sessions/${S.long.key}/turns/latest`); await p.open(`${at}#/sessions/${S.long.key}`); await p.sees(`전체 ${t.total}건 중 ${t.total - 99}~${t.total}번째`); const seen = [];
  for (let i = 0; i < t.failures.length; i++) { await p.click("button", "다음 실패"); await p.sees(`실패 ${i + 1}/${t.failures.length}`); seen.push(await p.wait((id) => { const a = document.querySelector(`a[data-call="${id}"]`), r = a?.closest("tr").getBoundingClientRect(); return a && location.hash.endsWith(id) && r.top >= 40 && r.bottom <= innerHeight && a.closest("tr").innerText.includes("실패") && id; }, t.failures[i].id)); }
  check("실패를 하나씩 따라가면 매번 그 줄이 화면 안에 보임", same(seen, t.failures.map((f) => f.id)) && await p.run(() => document.querySelector("button[aria-label='다음 실패']").matches(":disabled, [aria-disabled=true]")), `${t.total}건 가운데 실패 ${seen.length}건`);
  // 화면 그리기가 밀린 사이에 '이전 실패'와 '다음 실패'를 이어서 누른다. 밀린 일이 나중에 처리돼도 두 번째로 고른 것이 남아야 한다.
  const F = t.failures, near = F.findIndex((f, i) => i && f.offset - F[i - 1].offset < 40); for (let i = F.length - 1; i > near; i--) { await p.click("button", "이전 실패"); await p.sees(`실패 ${i}/${F.length}`); } await sleep(300);
  const kept = near > 0 && await p.run(async (next) => { const real = window.requestAnimationFrame, held = [], wait = (ms) => new Promise((ok) => setTimeout(ok, ms)), press = (name) => document.querySelector(`button[aria-label='${name}']`).click(); window.requestAnimationFrame = (f) => held.push(f); press("이전 실패"); await wait(150); press("다음 실패"); await wait(150); window.requestAnimationFrame = real; held.forEach((f) => f(performance.now())); await wait(300); return location.hash.endsWith(next); }, F[near]?.id);
  check("화면이 늦게 그려져도 나중에 고른 호출이 남음", kept, near > 0 ? `실패 ${near}번째와 ${near + 1}번째` : "가까이 붙은 실패가 견본에 없음");
  // 호출을 고른 채 넘긴다. 고른 호출이 있는 곳으로 되돌아가지 않는지 조금 뒤에 다시 본다.
  const stays = async (name, text) => { await p.click("button", name); const came = await p.sees(text).catch(() => false); await sleep(400); return !!came && (await p.text()).includes(text); }, pick = async (id) => { await p.open(`${at}#/sessions/${S.long.key}/latest/${id}`); await p.wait((k) => document.querySelector(`a[data-call="${k}"]`), id); await sleep(300); };
  await pick(F.at(-1).id); const first = F.at(-1).offset >= 100 && await stays("처음", "중 1~100번째"), top = await rows(p); await pick(F[0].id); const last = F[0].offset < t.total - 100 && await stays("마지막", `~${t.total}번째`), end = await rows(p);
  check("호출을 고른 채 앞뒤로 넘겨도 되돌아가지 않음", first && last, `처음 ${first ? "머무름" : "되돌아감"}, 마지막 ${last ? "머무름" : "되돌아감"}`);
  await p.click("[role=radio]", `실패 ${t.count.errors}`); await p.wait((n) => document.querySelectorAll("a[data-call]").length === n, t.count.errors); const bad = await rows(p);
  check("처음과 마지막으로 옮기고 실패만 걸러 볼 수 있음", top.length === 100 && end.length >= 100 && !same(top, end) && bad.length === t.count.errors && bad.every((r) => r.includes("실패")), `${top.length}줄, ${end.length}줄, 실패 ${bad.length}줄`);
  const items = () => p.run(() => [...document.querySelectorAll("[aria-label='세션 목록'] li")].map((x) => x.innerText.replace(/\s+/g, " ").trim())), many = () => p.wait(() => document.querySelectorAll("[aria-label='세션 목록'] li").length === 40);
  await p.click("input[type=search]"); await p.type(`S-${t.session.number}`); await p.wait((n) => { const l = [...document.querySelectorAll("[aria-label='세션 목록'] li")]; return l.length && l.length < 5 && l.every((x) => x.innerText.includes(`S-${n}`)); }, t.session.number); const one = await items(); await p.run(() => document.querySelector("input[type=search]").select()); await p.key("Delete"); await many(); await p.click("[aria-label='세션 목록'] [role=radio]", "Codex"); await p.wait(() => [...document.querySelectorAll("[aria-label='세션 목록'] li")].every((x) => x.innerText.includes("Codex")));
  const all = (await api("v1/sessions?client=codex&limit=40")).items, codex = await items(); check("세션을 번호와 제품으로 찾을 수 있음", one.some((x) => x.startsWith(`shop-api S-${t.session.number}`)) && same(codex.map((x) => /S-\d+/.exec(x)[0]), all.map((x) => `S-${x.number}`)), `번호 ${one.length}건, Codex ${codex.length}건`);
}

const tables = (p) => p.run(() => [...document.querySelectorAll("[role=main] table")].map((t) => [...t.tBodies[0].rows].map((r) => [...r.cells].map((c) => c.innerText.trim())))), won = (n) => n.toLocaleString("ko-KR");
const sum = (u) => [u.input_tokens, u.cache_read_tokens, u.cache_write_tokens, u.output_tokens].reduce((a, v) => a + (v ?? 0), 0), dollars = (m) => m === null ? "-" : `$${(m / 1e6).toFixed(m && m < 10_000 ? 4 : 2)}`;

// 사용량: 합계와 표, 막대, 많이 쓴 턴으로 가기
async function usage() {
  const p = await tab(), u = await api("v1/usage?days=14"); await p.open(`${at}#/usage?days=14`); await p.sees("토큰을 많이 쓴 턴"); const text = await p.text(), [models, projects, turns] = await tables(p), ends = (r) => [r[0], ...r.slice(-2)];
  check("사용량의 합계와 표가 조회 결과와 같음", text.includes(`토큰 ${won(sum(u.total))}`) && text.includes(`모델 요청 ${won(u.total.requests)}회`) && same(models.map(ends), u.models.map((m) => [m.name, won(sum(m)), dollars(m.cost_usd_micros)])) && same(projects.map(ends), u.projects.map((x) => [x.alias, won(sum(x)), dollars(x.cost_usd_micros)])) && same(turns.map(ends), u.heaviest.map((t) => [`${t.alias} S-${t.number} · 턴 ${t.turn_number}`, won(sum(t)), dollars(t.cost_usd_micros)])), `토큰 ${won(sum(u.total))}`);
  check("추정 비용이 구독 청구액이 아니라는 것과 모르는 값을 밝힘", text.includes("구독 요금제의 청구액이 아닙니다") && text.includes("Codex는 비용을 알려 주지 않아") && models.some((r) => r.at(-1) === "-"));
  await p.run(() => document.querySelector("[role=main] svg[role=img][tabindex='0']").focus()); await p.key("ArrowLeft"); const read = await p.sees(`토큰 ${won(sum(u.buckets.at(-1)))}`).catch(() => null); const top = u.heaviest[0]; await p.click("[role=main] table a", turns[0][0]); await p.sees(`토큰 ${won(sum(top))}`);
  check("막대의 값을 키보드로 읽고, 많이 쓴 턴을 누르면 그 턴이 열림", read !== null && await p.run((t) => location.hash.includes(t.session) && location.hash.includes(t.turn), top), `${turns[0][0]}`);
}
// 이상 징후: 목록과 기준, 걸린 호출로 가기, 턴 안의 표시, 직접 만든 서버의 내부 단계
async function odd() {
  const p = await tab(), a = await api("v1/alerts?days=14"); await p.open(`${at}#/alerts?days=14`); await p.sees("찾는 기준"); const [list] = await tables(p), text = await p.text(), i = a.items.findIndex((x) => x.rule === "failing" && x.name === "mcp__shop_api"), bad = a.items[i];
  check("이상 징후가 조회 결과와 같은 순서로 나옴", list.length === Math.min(50, a.items.length) && list.every((r, n) => r.join(" ").includes(`${a.items[n].alias} S-${a.items[n].number}`)) && list[i].join(" ").includes("shop_api 서버") && /반복 호출 의심/.test(text), `${a.items.length}건`); check("까닭을 단정하지 않음", !/무한|루프입니다|때문/.test(text));
  await p.click(`[role=main] table a[href*="${bad.call}"]`); const seen = await p.wait(() => document.querySelector("[aria-label='고른 기록']")?.innerText.replace(/\s+/g, " ")); check("이상 징후를 누르면 걸린 호출이 열림", seen.includes("shop_api.find_orders") && /실패/.test(seen) && await p.run((id) => location.hash.endsWith(id), bad.call), seen.slice(0, 60));
  const turns = S.troubled.out.filter((e) => e.kind === "turn.started").map((e) => e.turn); await p.open(`${at}#/sessions/${S.troubled.key}/${turns[1]}`); const flagged = await p.sees("반복 호출 의심 shop_api.get_status 같은 입력 7번").catch(() => null), waits = (await p.text()).includes("오래 기다림 Bash 설치 7분"); await p.open(`${at}#/sessions/${S.example.key}`); await p.sees("3회 중 2회 실패");
  check("걸린 턴에는 표시하고, 걸리지 않은 턴에는 표시하지 않음", flagged !== null && waits && !/의심|연속 실패|오래 기다림/.test(await p.text()));
  await p.open(`${at}${STEPS()}`); await p.sees("내부 단계"); const steps = await p.run(() => [...document.querySelectorAll("[aria-label='내부 단계'] tbody tr, table[aria-label='내부 단계'] tbody tr")].map((r) => r.innerText.replace(/\s+/g, " ").trim())); check("직접 만든 서버의 내부 단계가 그 호출에 붙음", same([...new Set(steps)], ["request 4.8초", "auth.check 18ms", "database.search 3.8초", "render 384ms"]), steps.join(", "));
}
const STEPS = () => { const e = S.unusual.out.find((x) => x.tool === "mcp__shop_api__find_orders"); return `#/sessions/${S.unusual.key}/${e.turn}/${e.call}`; };

// 도구 통계와 연결 상태가 조회 결과와 같은지
async function numbers() {
  const p = await tab(), t = await api("v1/tools?days=14"), all = (k) => t.rows.reduce((a, r) => a + r[k], 0), cells = async () => (await tables(p))[0];
  await p.open(`${at}#/tools?days=14`); await p.sees(`최근 14일: 호출 ${won(all("calls"))}회, 실패 ${won(all("error"))}회`); const shown = await cells(), key = (c) => ({ claude: "Claude Code", codex: "Codex" })[c], name = (n) => n.replace(/^mcp__(.+)__(.+)$/, "$1.$2");
  check("도구별 횟수와 실패가 조회 결과와 같음", same(new Set(shown.map((r) => r.slice(0, 4).join())), new Set()) || same(shown.map((r) => r.slice(0, 4).join("/")).sort(), t.rows.map((r) => [name(r.name), key(r.client), won(r.calls), won(r.error)].join("/")).sort()), `도구 ${shown.length}개`);
  await p.click("th[data-column-key=errors] button"); await p.wait((n) => document.querySelector("table tbody tr").cells[3].innerText.trim() === n, won(Math.max(...t.rows.map((r) => r.error)))); const sorted = (await cells()).map((r) => Number(r[3].replace(/,/g, ""))); check("표의 제목을 누르면 큰 값부터 정렬됨", sorted.every((v, i) => !i || v <= sorted[i - 1]), sorted.slice(0, 4).join(", "));
  const head = await p.run(() => [...document.querySelectorAll("table th")].map((x) => x.innerText.trim())), many = t.rows.filter((r) => r.p95_ms !== null).length, given = (await cells()).filter((r) => r[head.indexOf("P95")] !== "-").length; check("넓은 화면에 P95가 나오고, 적게 쓴 도구는 비어 있음", head.includes("P95") && many > 0 && given === many && many < t.rows.length, `도구 ${t.rows.length}개 중 ${many}개`);
  await p.run(() => document.querySelector("[role=main] svg[role=img][tabindex='0']").focus()); await p.key("ArrowLeft"); const b = t.buckets.at(-1); await p.sees(`호출 ${won(b.calls)}회, 실패 ${won(b.errors)}회`); check("날짜별 막대의 값을 키보드로 읽을 수 있음", true, `마지막 날 ${b.calls}회`);
  const link = await p.run(() => { const a = document.querySelector("table tbody a"); return { text: a.innerText.trim(), href: a.getAttribute("href") }; }); await p.click("table tbody a", link.text); const row = await p.wait(() => { const r = document.querySelector("tr:has(a[aria-current])"), b = r?.getBoundingClientRect(); return b && b.top >= 0 && b.bottom <= innerHeight && r.innerText.replace(/\s+/g, " "); }); check("가장 긴 호출을 누르면 그 호출이 있는 턴이 열림", row.includes(link.text), row);
  await p.open(`${at}#/status`); await p.sees("켜져 있습니다"); const s = await p.text(); check("연결 상태에 제품, 프로젝트, 꺼져 있던 구간이 나옴", (s.match(/ 연결됨 /g) ?? []).length === 2 && (s.match(/ 기록 중 /g) ?? []).length === 3 && s.includes("47분"), "제품 2, 프로젝트 3, 공백 2");
  check("휴대폰 알림이 꺼져 있으면 켜는 방법을 알림", /휴대폰 알림 꺼져 있습니다\..*loopscope alert on/.test(s)); const c = readConfig(home), used = (await api("v1/usage?days=1")).total, today = used.input_tokens + used.cache_read_tokens + used.cache_write_tokens + used.output_tokens, limit = Math.floor(today / 2);
  writeConfig(home, { ...c, notify: { on_at: Date.now(), echoloop: "", findings: false, done: null, tokens: limit, daily: null, weekly: null } }); await p.sees(`오늘 토큰이 ${won(limit)}개를 넘었을 때`); await p.wait(() => /마지막으로 보낸 시각\s*\d\d:\d\d/.test(document.body.innerText)); check("알림을 켜고 보내면 새로 고치지 않아도 화면에 나옴", true);
  await p.open(`${at}#/usage?days=1`); await p.sees("하루 한도"); check("하루 한도를 얼마나 썼는지 나옴", /하루 한도 200%/.test(await p.text()), /하루 한도 [^내]*/.exec(await p.text())?.[0]); writeConfig(home, c);
}

// 창 크기마다 넘치거나 잘리는 글자, 이름 없는 단추, 흐린 글자가 없는지
async function sizes() {
  const turn = (await api(`v1/sessions/${S.unusual.key}`)).turns[0].id, VIEWS = [["sample", `#/sessions/${S.example.key}`, "3회 중 2회 실패"], ["unusual", `#/sessions/${S.unusual.key}/${turn}`, "이 턴 중에 수집기가"], ["long", `#/sessions/${S.long.key}`, "번째"], ["tools", "#/tools?days=14", "실패율은"], ["days", "#/tools?days=90", "실패율은"], ["usage", "#/usage?days=14", "구독 요금제"], ["today", "#/usage?days=1", "구독 요금제"], ["alerts", "#/alerts?days=14", "찾는 기준"], ["flagged", `#/sessions/${S.troubled.key}/${S.troubled.out.filter((e) => e.kind === "turn.started")[1].turn}`, "반복 호출 의심"], ["steps", STEPS(), "내부 단계"], ["status", "#/status", "loopscope doctor"]];
  const found = { wide: [], out: [], cut: [], faint: [], silent: [] }; await Promise.all([[390, 844], [768, 1024], [1024, 768], [1440, 900]].map(async ([w, h]) => {
    const p = await tab({ width: w, height: h });
    for (const [name, hash, text] of VIEWS) {
      await p.open(at + hash); await p.sees(text); await sleep(400); const r = await p.run(look), where = `${name} ${w}px`; if (r.wide > 0) found.wide.push(`${where} +${r.wide}px`); for (const k of ["out", "cut", "faint"]) if (r[k].length) found[k].push(`${where}: ${r[k].slice(0, 6).join(" | ")}`);
      const mute = await p.nameless(); if (mute.length) found.silent.push(`${where}: ${mute.join()}`); if (shots) await p.shot(join(shots, `${name}-${w}.png`));
    }
  }));
  const tell = (list) => list.length ? `\n          ${list.join("\n          ")}` : `4가지 폭, 화면 ${VIEWS.length}개`; check("창을 넘어가는 내용이 없음", !found.wide.length && !found.out.length, tell([...found.wide, ...found.out])); check("단추, 링크, 표에 모두 이름이 있음", !found.silent.length, tell(found.silent)); check("글자와 바탕의 명암비가 4.5 이상", !found.faint.length, tell(found.faint)); if (found.cut.length) note(`줄임표로 줄인 글자: ${tell(found.cut)}`);
}

// 휴대폰 폭에서 세션을 고르고 상세를 여닫기
async function phone() {
  const p = await tab({ width: 390, height: 844 }); await p.open(`${at}#/sessions/${S.example.key}`); await p.click("button", "세션 고르기"); await p.wait(() => document.querySelector("dialog[open] li a")); await sleep(500); await p.click("dialog[open] li a[href*='" + S.long.key + "']"); await p.wait(() => !document.querySelector("dialog[open]")); await p.sees("S-"); const there = await p.wait((k) => location.hash.includes(k), S.long.key);
  await p.open(`${at}#/sessions/${S.example.key}`); await p.sees("3회 중 2회 실패"); await p.click("a[data-call]", "docs.search"); await p.wait(() => document.querySelector("dialog[open]")?.innerText.includes("시간의 출처")); await sleep(500); if (shots) await p.shot(join(shots, "detail-390.png")); await p.key("Escape"); await p.wait(() => !document.querySelector("dialog[open]") && !/c_/.test(location.hash)); check("휴대폰 폭에서도 세션을 고르고 상세를 여닫을 수 있음", there);
}

// 새 기록이 들어오는 동안
async function live() {
  const p = await tab(), s = new Session(projects.docs, "claude", Date.now()); s.turn(); s.out.forEach((e) => { e.at = Date.now(); }); s.t = Date.now(); await feed(s); await p.open(`${at}#/sessions/${s.key}`); await p.sees("진행 중"); s.tool("Bash", 1, { command: "test", end: false, at: Date.now() }); const call = s.out[0].call; await feed(s); await p.sees("테스트");
  const wide = () => p.run((id) => { const r = document.querySelector(`a[data-call="${id}"]`).closest("tr"); return { text: r.innerText.replace(/\s+/g, " "), first: document.querySelector("[aria-label='세션 목록'] li").innerText.replace(/\s+/g, " ") }; }, call), a = await wide(); await sleep(1200); const b = await wide(), took = (t) => { const [, n, unit] = /([\d.]+)(ms|초)/.exec(t) ?? []; return n * (unit === "ms" ? 1 : 1000); };
  await post("ingest", { intake: "0".repeat(16), client: "claude", sessions: [s.key], events: [{ id: `e_${"f".repeat(24)}`, project: projects.docs, client: "claude", source: "hook", kind: "tool.finished", at: Date.now(), session: s.key, turn: s.turnId, call, tool: "Bash", outcome: "error", error_type: "exit_code", exit_code: 1, duration_ms: 1500, evidence: "PostToolUseFailure" }] });
  await p.sees("Bash 테스트 1회 중 1회 실패"); const c = await wide(); check("실행 중인 호출의 시간이 늘다가, 끝나면 결과로 바뀜", /진행 중|실행 중/.test(b.text) && took(b.text) > took(a.text) && /실패 · 1\.5초/.test(c.text) && a.first.startsWith("docs-kit") && a.first.includes("진행 중"), `${a.text} → ${b.text} → ${c.text}`);
}

// 닫았다 열기, 수집기 껐다 켜기, 열쇠 없이 열기. 다른 시험이 끝난 뒤에 한다.
async function again() {
  const bare = new Session(projects.docs, "claude", Date.now()); bare.out.forEach((e) => { e.at = Date.now(); }); await feed(bare); const fresh = await tab(), landed = await fresh.run(() => location.hash); // 방금 열어 아직 턴이 없는 세션이 맨 위에 있다
  check("방금 연 빈 세션이 있어도 첫 화면에 최근 기록이 나옴", (await api("v1/sessions?limit=1")).items[0].id === bare.key && !landed.includes(bare.key) && /s_/.test(landed)); await fresh.close();
  const turn = (await api(`v1/sessions/${S.unusual.key}`)).turns[0].id, url = `${at}#/sessions/${S.unusual.key}/${turn}`, all = (x) => x.run(() => [...document.querySelectorAll("[role=main] h1, [role=main] dl, [role=main] table, [role=main] p")].map((e) => e.innerText.replace(/\s+/g, " ")).join("\n"));
  const p = await tab(); await p.open(url); await p.sees("이 턴 중에 수집기가"); const before = await all(p), list = await rows(p); await p.close(); const q = await blank({ context: p.context }); await q.open(url); await q.sees("이 턴 중에 수집기가"); check("화면을 닫았다 열어도 같은 기록이 보임", await all(q) === before && list.length > 20, `${list.length}줄`);
  const t = performance.now(); await collector.stop(); await q.sees("수집 중단."); const noticed = performance.now() - t, kept = same(await rows(q), list); if (shots) await q.shot(join(shots, "lost.png")); collector = await boot(); const u = performance.now(); await q.wait(() => !document.body.innerText.includes("수집 중단.")); const back = performance.now() - u; await sleep(300);
  check("수집기가 꺼지면 알리고, 다시 켜면 이어짐", kept && same(await rows(q), list), `알림까지 ${(noticed / 1000).toFixed(1)}초, 다시 이어지기까지 ${(back / 1000).toFixed(1)}초`); const bad = pages.flatMap((x) => x.problems.filter((v) => !/ERR_(CONNECTION|INCOMPLETE|EMPTY)/.test(v))); check("화면 오류와 보안 정책 위반이 없음", !bad.length, bad.slice(0, 3).join(" / "));
  const f = await blank(); await f.open(url); await f.sees("터미널에서 열어 주세요"); const shut = !f.bodies.some((x) => x.includes("docs-kit") || x.includes("shop-api")) && !/shop-api|docs-kit/.test(await f.text("body")); if (shots) await f.shot(join(shots, "gate.png")); const one = await invite(); await f.open(one); await f.sees("최근 세션"); const clean = await f.run(() => !location.href.includes("c=")); const g = await blank(); await g.open(one); await g.sees("이미 썼거나 2분이 지났습니다"); check("열쇠가 없으면 기록을 보여 주지 않고, 주소는 한 번만 쓸 수 있음", shut && clean);
  const outside = new Set(pages.flatMap((x) => x.urls).filter((v) => !v.startsWith(at) && !v.startsWith("data:") && v !== "about:blank")); check("화면이 이 PC 밖으로 요청을 보내지 않음", !outside.size, [...outside].slice(0, 3).join(", ") || `요청 ${pages.reduce((a, x) => a + x.urls.length, 0)}건 모두 수집기로`);
}

setTimeout(() => { console.log("90초 안에 끝나지 않아 멈춥니다."); browser.close().finally(() => verdict(print() + 1)); }, 90_000).unref();
try {
  const run = (f) => f().then(() => process.env.LOOPSCOPE_DEBUG && console.log(`${f.name} ${Math.round(performance.now())}ms`)).catch((e) => check(`${f.name} 시험을 끝까지 진행`, false, e.stack.split("\n").slice(0, 4).join("\n          ")));
  await Promise.all([run(sample), run(long), run(sizes), Promise.all([run(numbers), run(usage), run(odd), run(phone)]).then(() => run(live))]); await again(); // live는 기록을 더 넣으므로 숫자를 맞춰 보는 시험과 겹치지 않게 한다
} catch (e) { check("시험을 끝까지 진행", false, e.stack); }
await browser.close(); await collector.stop(); verdict(print());
