// 훅이 작업을 얼마나 늦추는지 잰다. 사용법: node test/e2e/latency.mjs [실행 파일...] [--calls=40] [--rounds=3]
// 모의 모델이 바로 답하므로 모델 요청 사이의 간격이 도구 호출 1회와 그 훅에 걸린 시간이다. 연결하지 않은 사용자 폴더와 번갈아 돌려 비교한다.
import { cpus } from "node:os";
import { chosen } from "./lib/common.mjs";
import { createLab, report, verdict } from "./lib/lab.mjs";
import { scenarios } from "./lib/scenarios.mjs";
const opt = (k, d) => Number(process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d), CALLS = opt("calls", 40), BIG = 6, ROUNDS = opt("rounds", 3);
const pct = (list, p) => { const s = [...list].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)] ?? NaN; }, ms = (n) => `${n.toFixed(1)}ms`, plus = (n) => `${n < 0 ? "" : "+"}${ms(n)}`;
// PC 전체의 사용률. 다른 프로그램이 바쁘면 지연이 튀므로 차례마다 함께 적는다
const load = () => { const t = cpus().reduce((a, c) => { const all = Object.values(c.times).reduce((x, y) => x + y, 0); return { idle: a.idle + c.times.idle, all: a.all + all }; }, { idle: 0, all: 0 }); return () => { const n = cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, all: 0 }); return Math.round((1 - (n.idle - t.idle) / (n.all - t.all)) * 100); }; };
async function lab(bin, on) {
  const asked = [], L = await createLab(bin, `latency-${on ? "on" : "off"}`, (root) => { const step = scenarios(bin, root).twice[0], big = JSON.parse(JSON.stringify(step).replace("CANARY-ARG", "x".repeat(1024 * 1024))); return { s: [...Array(CALLS).fill(step), ...Array(BIG).fill(big), { text: "done" }] }; }, { onRequest: (r) => { if (r.requestId) asked.push(performance.now()); } });
  if (on) await L.install(); return { L, on, asked, small: [], big: [], total: [], turns: [] };
}
async function measure(bin) {
  const { check, note, print } = report(bin), off = await lab(bin, false), on = await lab(bin, true);
  try {
    for (let r = 0; r < ROUNDS; r++) for (const x of r % 2 ? [on, off] : [off, on]) {
      const busy = load(); x.asked.length = 0; await x.L.run("alpha", "s"); if (x.asked.length !== CALLS + BIG + 1) throw new Error(`모델 요청 ${x.asked.length}개`);
      const steps = x.asked.slice(1).map((t, i) => t - x.asked[i]); x.small.push(...steps.slice(0, CALLS)); x.turns.push(`${ms(pct(steps.slice(0, CALLS), 0.95))}(PC ${busy()}%)`); x.big.push(...steps.slice(CALLS)); x.total.push(x.asked[CALLS] - x.asked[0]);
    }
    await on.L.settled(); const calls = on.L.query("SELECT count(*) AS n FROM calls WHERE type = 'tool' AND outcome = 'success'")[0].n, more = (k, p) => pct(on[k], p) - pct(off[k], p);
    check("훅 때문에 늘어난 시간 P95 100ms 이내", more("small", 0.95) < 100, `호출 1회 중앙값 ${ms(pct(off.small, 0.5))} → ${ms(pct(on.small, 0.5))} (${plus(more("small", 0.5))}), P95 ${ms(pct(off.small, 0.95))} → ${ms(pct(on.small, 0.95))} (${plus(more("small", 0.95))}), ${CALLS * ROUNDS}회씩`);
    check("입력이 1MB인 호출도 끝까지 기록됨", calls === (CALLS + BIG) * ROUNDS, `기록 ${calls}/${(CALLS + BIG) * ROUNDS}`); note(`입력이 1MB일 때 중앙값 ${ms(pct(off.big, 0.5))} → ${ms(pct(on.big, 0.5))} (${plus(more("big", 0.5))}), 최대 ${ms(Math.max(...off.big))} → ${ms(Math.max(...on.big))}, ${BIG * ROUNDS}회씩`); note(`차례별 P95와 PC 사용률: 연결 전 ${off.turns.join(" ")} / 연결 후 ${on.turns.join(" ")}`);
  } catch (e) { check("시험을 끝까지 진행", false, e.stack); }
  await Promise.all([off.L.close(), on.L.close()]); return print();
}
// 서로 방해하지 않도록 한 번에 두 개까지만 돌린다
let failed = 0; const bins = chosen(process.argv.slice(2)), half = [bins.filter((b) => b.startsWith("claude")), bins.filter((b) => b.startsWith("codex"))];
await Promise.all(half.map(async (list) => { for (const b of list) { const n = await measure(b); failed += n; } })); verdict(failed);
