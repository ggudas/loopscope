// 수집용 서버나 조회용 서버가 고장 났을 때 원래 작업과 기록이 어떻게 되는지 본다. 사용법: node test/e2e/failure.mjs [실행 파일...] [--modes=ok,crash:4]
// 처음부터 답이 없는 서버를 Claude Code는 30초까지 기다린다. 이 시험은 그 전에 끝나므로 Codex만 지연이 끝나는지 본다.
// 도구를 여섯 번 부르는 같은 작업을 돌린다. 어떤 경우에도 작업은 끝나야 하고, 멈춘 서버는 스스로 종료돼 뒤의 호출을 붙잡지 않아야 하며, 없던 호출이 기록되면 안 된다.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chosen, until } from "./lib/common.mjs";
import { createLab, verdict } from "./lib/lab.mjs";
import { scenarios } from "./lib/scenarios.mjs";
import { truth } from "./lib/truth.mjs";
const LIB = join(dirname(fileURLToPath(import.meta.url)), "lib"), CALLS = 6, bins = chosen(process.argv.slice(2)), rows = {}; let failed = 0;
const MODES = { none: "LoopScope 없음", ok: "정상", missing: "실행 파일 없음", "crash:4": "호출 4번 뒤 죽음", "freeze:4": "호출 4번 뒤 멈춤", "slow:1500": "1.5초 늦게 뜸", hang: "처음부터 답이 없음", query: "조회용 서버가 답이 없음" };
const only = process.argv.find((a) => a.startsWith("--modes="))?.slice(8).split(","), modes = Object.keys(MODES).filter((m) => !only || only.includes(m));
async function run(bin, mode) {
  const asked = [], L = await createLab(bin, `failure-${mode.replace(":", "")}`, (root) => { const step = scenarios(bin, root).twice[0]; return { s: [...Array(CALLS).fill(step), { text: "done" }] }; }, { onRequest: (r) => { if (r.requestId) asked.push(Date.now()); } });
  try {
    if (mode !== "none") {
      await L.install(); // 등록된 서버 앞에 고장 내는 껍데기를 끼운다
      const file = join(L.product, L.claude ? ".claude.json" : "config.toml"), text = readFileSync(file, "utf8"), broken = mode === "query" ? "mcp" : "intake", wrap = JSON.stringify([join(LIB, "faulty-intake.mjs"), mode === "query" ? "hang" : mode]).slice(1, -1);
      if (mode === "missing") writeFileSync(file, text.replace(/("loopscope_ingest":\{"type":"stdio","command":|"loopscope_ingest": \{\s*"type": "stdio",\s*"command": |\[mcp_servers\.loopscope_ingest\]\s+command = )"(?:[^"\\]|\\.)*"/, (_, head) => `${head}${JSON.stringify(L.at("없는-파일.exe"))}`));
      else if (mode !== "ok") writeFileSync(file, text.replace(new RegExp(`"(?:[^"\\\\]|\\\\.)*${broken}\\.js"`), (m) => `${wrap}, ${m}`));
      if (mode !== "ok" && readFileSync(file, "utf8") === text) throw new Error("고장을 넣지 못함");
    }
    const r = await L.run("alpha", "s"), end = Date.now(), done = asked.length === CALLS + 1 && /"type":"(turn\.completed|result)"/.test(r.out), problems = done ? [] : ["작업 실패"];
    const steps = asked.slice(1).map((t, i) => t - asked[i]); // 모델 요청 사이의 간격 = 도구 1회와 그 훅에 걸린 시간
    const worked = truth(L.client, r.lines).calls.filter((c) => c.ok).length; let saved = ""; // PC가 바쁘면 제품이 도구를 제때 못 띄워 실패시킬 때가 있다. 그때는 오류로 적는 것이 맞다
    if (mode !== "none") {
      await L.settled(); await until(() => L.query("SELECT 1 FROM turns WHERE outcome = 'running'").length === 0, 6_000); // 연결이 끊긴 세션은 3초 뒤에 닫는다
      const calls = L.query("SELECT outcome, name FROM calls WHERE type = 'tool'"), turn = L.query("SELECT outcome, settled FROM turns")[0], good = calls.filter((c) => c.outcome === "success").length;
      saved = ` | ${worked < CALLS ? `제품이 실패시킨 호출 ${CALLS - worked}건, ` : ""}기록 ${calls.length}건(성공 ${good}, 이름 ${calls.filter((c) => c.name).length}), 턴 ${turn?.outcome ?? "없음"}`;
      if (calls.length > CALLS || good > worked || calls.length - good > CALLS - worked) problems.push("실제와 다른 호출"); if (turn?.outcome === "running") problems.push("끝났는데 실행 중으로 남음"); if (/^(ok|slow|query)/.test(mode) && (calls.length !== CALLS || good !== worked || turn?.outcome !== "completed")) problems.push("기록 누락");
    }
    if ((mode.startsWith("freeze") || (mode === "hang" && !L.claude)) && done && Math.max(...steps.slice(-2)) > 1500) problems.push("끝까지 늦음");
    (rows[mode] ??= {})[bin] = `첫 요청 ${((asked[0] - r.started) / 1000).toFixed(1)}초, 호출당 ${steps.map((x) => (x / 1000).toFixed(1)).join(" ")}${done ? "" : ` (요청 ${asked.length}개, ${end - r.started}ms)`}${saved}${problems.length ? ` ← ${problems.join(", ")}` : ""}`; failed += problems.length > 0;
  } finally { await L.close(); }
}
const started = Date.now(), todo = [["none", "ok"], ["missing", "crash:4"], ["freeze:4", "slow:1500"], ["hang", "query"]].map((p) => p.filter((m) => modes.includes(m)));
for (const pair of todo) await Promise.all(pair.flatMap((m) => bins.map((b) => run(b, m))));
for (const m of modes) { console.log(MODES[m]); for (const b of bins) console.log(`  ${b.padEnd(15)} ${rows[m][b]}`); }
console.log(`\n${Math.round((Date.now() - started) / 1000)}초`); verdict(failed);
