// 문서와 소개 페이지에 넣는 화면 그림을 다시 찍는다. 먼저 npm run build로 만든다. 사용법: node test/e2e/shots.mjs [저장할 폴더]
// 공개 데모와 같은 가상 기록을 넣고, 수집기와 브라우저의 시계를 같은 때로 맞춘다. 두 배 크기로 찍어 선명하게 보이게 한다.
import { mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { startCollector } from "../../dist/collector.js";
import { HEADER } from "../../dist/config.js";
import { DEMO_AT, seed } from "../../dist/demo.js";
import { openBrowser } from "./lib/browser.mjs";
import { RAW, sleep } from "./lib/common.mjs";
import { freePort } from "./lib/lab.mjs";

const out = resolve(process.argv[2] ?? "."), home = join(RAW, "shots", "home"), port = await freePort(), at = `http://127.0.0.1:${port}/`, begun = Date.now(), { config, sessions: S } = seed(home, { port, now: DEMO_AT });
const collector = await startCollector({ home, now: () => DEMO_AT + Date.now() - begun }), browser = await openBrowser();
const invite = async () => `${at}#c=${(await (await fetch(`${at}v1/invite`, { method: "POST", headers: { [HEADER]: config.key } })).json()).code}`;
const VIEWS = { timeline: [`#/sessions/${S.example.key}`, "3회 중 2회 실패"], tools: ["#/tools?days=14", "실패율"], usage: ["#/usage?days=14", "모델별"], alerts: ["#/alerts?days=14", "찾는 기준"] };
// 문서의 그림은 화면 전체를, 소개 페이지의 그림은 시간축이 끝나는 데까지만 담는다.
const SETS = [[1440, 900, (n) => `docs/screen-${n}.png`, ["timeline", "tools", "usage", "alerts"]], [390, 844, (n) => `docs/screen-${n}-mobile.png`, ["timeline", "tools"]], [1120, 600, (n) => `site/images/${n}.png`, ["timeline"]], [390, 740, (n) => `site/images/${n}-mobile.png`, ["timeline"]]];
try {
  await Promise.all(SETS.map(async ([width, height, name, views]) => {
    const p = await browser.page(); await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `{ const real = Date.now, begun = real(); Date.now = () => ${DEMO_AT} + real() - begun; }` }); await p.size(width, height, 2); await p.open(await invite()); await p.sees("세션");
    for (const view of views) { const [hash, word] = VIEWS[view], file = join(out, name(view)); mkdirSync(dirname(file), { recursive: true }); await p.open(at + hash); await p.sees(word); await sleep(500); await p.shot(file); console.log(file, `${Math.round(statSync(file).size / 1024)}KB`); }
    if (p.problems.length) throw new Error(p.problems[0]);
  }));
} finally { await browser.close(); await collector.stop(); }
