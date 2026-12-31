// 원격 답장·승인 훅(EchoLoop 방식)과 함께 쓰는 시험. 사용법: node test/e2e/coexist.mjs [claude-cli|claude-desktop ...]
// 같은 작업을 LoopScope 없이 한 번, 함께 한 번 돌려 답장과 승인이 똑같이 동작하는지, 답장으로 이어진 작업이 어떻게 기록되는지 본다.
import { join } from "node:path";
import { ANSWER, BIN, chosen, sleep, until } from "./lib/common.mjs";
import { createLab, report, verdict } from "./lib/lab.mjs";
const ASK = "mcp__probehttp__ok"; // 허용 목록에 없어 승인이 필요한 도구
const LIB = join(import.meta.dirname, "lib"), plan = { s: [{ tools: [{ name: ASK, input: { note: "x" } }] }, { text: "done" }], reply: [{ tools: [{ name: "mcp__probe__ok", input: { note: "x" } }] }, { text: "done" }] };
async function run(bin, together) {
  const asked = [], remote = (root) => ({ type: "command", command: process.execPath, args: [join(LIB, "fake-remote.mjs"), join(root, "woken")] }), root = join((await import("./lib/common.mjs")).RAW, `coexist-${together ? "both" : "alone"}`, bin);
  const L = await createLab(bin, `coexist-${together ? "both" : "alone"}`, plan, { onRequest: (r) => { if (r.name) asked.push(`${r.name}:${r.step}`); }, hooks: { Stop: [{ hooks: [{ ...remote(root), asyncRewake: true, timeout: 60 }] }], PermissionRequest: [{ hooks: [{ ...remote(root), timeout: 30 }] }] } });
  try {
    if (together) await L.install();
    const c = L.chat({ args: ["--allowedTools", "mcp__probe"] }); c.say("s"); await until(() => asked.includes("reply:1"), ANSWER); await sleep(2500); await c.end(); if (together) await L.settled();
    const results = c.lines().flatMap((m) => m.type === "user" && Array.isArray(m.message?.content) ? m.message.content.filter((b) => b.type === "tool_result").map((b) => (b.is_error ? "실패" : "성공")) : []);
    return { asked: asked.join(" "), results: results.join(" "), ...(together && { turns: L.query("SELECT * FROM turns ORDER BY started_at"), call: L.query("SELECT * FROM calls WHERE name = ?", ASK)[0], hooks: L.query("SELECT kind, at FROM events WHERE source = 'hook' AND call = (SELECT key FROM calls WHERE name = ?) ORDER BY at", ASK), leaks: L.leaks(["CANARY", "텔레그램"]) }) };
  } finally { await L.close(); }
}
const failed = (await Promise.all(chosen(process.argv.slice(2), ["claude-cli", "claude-desktop"].filter((b) => BIN[b])).map(async (bin) => {
  const [alone, both] = await Promise.all([run(bin, false), run(bin, true)]), { check, print } = report(bin), [a, b] = both.turns, open = both.hooks.at(-1).at - both.hooks[0].at;
  check("원격 답장이 세션을 깨워 다음 작업까지 이어짐", both.asked === alone.asked && both.asked.includes("reply:1"), `모델 요청 순서: 단독 [${alone.asked}] / 함께 [${both.asked}]`);
  check("원격 승인이 그대로 적용됨", both.results === alone.results && both.results.startsWith("성공"), `도구 결과: 단독 [${alone.results}] / 함께 [${both.results}]`);
  check("답장으로 이어진 작업이 별도 턴이고, 기다린 시간이 앞 턴에 섞이지 않음", both.turns.length === 2 && a.trigger === "user" && b.trigger === "hook" && both.turns.every((t) => t.outcome === "completed") && b.started_at - a.ended_at > 2500, `시작 계기 ${both.turns.map((t) => t.trigger)}, 두 턴 사이 ${((b?.started_at - a.ended_at) / 1000).toFixed(1)}초`);
  check("승인을 기다린 시간이 도구 실행 시간에 들어가지 않음", both.call.outcome === "success" && !!both.call.approval_at && open - both.call.duration_ms > 1400, `훅 사이 ${open}ms 중 실행 ${both.call.duration_ms}ms`);
  check("답장 원문이 저장되지 않음", both.leaks.length === 0); return print();
}))).reduce((x, y) => x + y, 0); verdict(failed);
