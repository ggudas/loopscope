// 설치하거나 지우는 순간 이미 열려 있던 Claude 세션에 생기는 일. 사용법: node test/e2e/live.mjs [claude-cli|claude-desktop ...]
// Claude Code는 설정 파일이 바뀌면 열려 있는 세션에도 훅을 바로 적용한다. 그 세션에는 수집용 서버가 없으므로 훅은 실패하고, 작업은 그대로 진행돼야 한다.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER, BIN, chosen, sleep, until } from "./lib/common.mjs";
import { createLab, report, verdict } from "./lib/lab.mjs";
const CALLS = 8, step = { tools: [{ name: "mcp__probe__ok", input: { note: "x" } }] }, plan = Object.fromEntries(["a", "b", "c"].map((k) => [k, [...Array(CALLS).fill(step), { text: "done" }]]));
const mid = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const failed = (await Promise.all(chosen(process.argv.slice(2), ["claude-cli", "claude-desktop"].filter((b) => BIN[b])).map(async (bin) => {
  const { check, note, print } = report(bin), asked = [], L = await createLab(bin, "live", plan, { onRequest: (r) => { if (r.requestId) asked.push({ name: r.name, at: Date.now() }); } }), settings = join(L.product, "settings.json");
  try {
    const c = L.chat({ args: ["--allowedTools", "mcp__probe", "--include-hook-events"] }), results = () => c.lines().filter((m) => m.type === "result").length;
    const turn = async (k, n) => { const from = c.lines().length; c.say(k); const ok = await until(() => results() === n, ANSWER), t = asked.filter((x) => x.name === k), hooks = c.lines().slice(from).filter((m) => m.type === "system" && /^hook_/.test(m.subtype ?? "")); return { ok: !!ok && t.length === CALLS + 1, per: mid(t.slice(1).map((x, i) => x.at - t[i].at)), hooks }; };
    const before = await turn("a", 1); await L.install();
    // 사용자가 그 뒤에 직접 넣은 훅. 설정이 열린 세션에 적용됐다는 증거이고, 연결을 지워도 남아야 한다.
    const mark = L.at("user-hook.txt"), own = { hooks: [{ type: "command", command: process.execPath, args: ["-e", `require("fs").appendFileSync(${JSON.stringify(mark)}, "x")`] }] }, s = JSON.parse(readFileSync(settings, "utf8")); s.hooks.Stop = [own, ...(s.hooks.Stop ?? [])]; writeFileSync(settings, JSON.stringify(s, null, 2) + "\n");
    await sleep(2500); const during = await turn("b", 2); await L.must("disconnect", "--yes"); await sleep(2500); const after = await turn("c", 3); await c.end();
    const ours = (t) => t.hooks.filter((h) => /loopscope/i.test(JSON.stringify(h))), seen = c.lines().filter((m) => /loopscope/i.test(JSON.stringify(m)) && m.type !== "system"), kept = JSON.parse(readFileSync(settings, "utf8"));
    check("설치 전에 열려 있던 세션도 작업이 끝까지 진행됨", before.ok && during.ok && after.ok, `호출당 중앙값 설치 전 ${before.per}ms, 설치 뒤 ${during.per}ms, 연결을 지운 뒤 ${after.per}ms`);
    check("바뀐 설정이 열린 세션에도 적용됨 (이 시험이 성립하는 조건)", existsSync(mark) && readFileSync(mark, "utf8").length === 2, `사용자 훅 실행 ${existsSync(mark) ? readFileSync(mark, "utf8").length : 0}/2회, LoopScope 훅 알림 ${ours(during).length}건`);
    check("연결을 지우면 열린 세션에서도 LoopScope 훅이 더 실행되지 않음", ours(after).length === 0); check("대화 내용에 LoopScope 관련 문구가 섞이지 않음", seen.length === 0, seen.length ? JSON.stringify(seen[0]).slice(0, 300) : "");
    check("그사이 사용자가 직접 넣은 훅은 연결을 지워도 남음", JSON.stringify(kept.hooks) === JSON.stringify({ Stop: [own] })); check("이미 열려 있던 세션은 기록되지 않음", L.query("SELECT count(*) AS n FROM events")[0].n === 0);
    const sample = ours(during).find((h) => h.subtype === "hook_response"); if (sample) note(`훅 결과 예: ${JSON.stringify({ outcome: sample.outcome, exit_code: sample.exit_code, output: sample.output, stderr: sample.stderr }).slice(0, 300)}`); if (/loopscope/i.test(c.errors())) note(`표준 오류: ${c.errors().split("\n").find((l) => /loopscope/i.test(l)).slice(0, 200)}`);
  } catch (e) { check("시험을 끝까지 진행", false, e.stack); }
  await L.close(); return print();
}))).reduce((x, y) => x + y, 0); verdict(failed);
