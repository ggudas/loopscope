// 대화를 열어 둔 채 폴더를 등록하거나 기록을 껐다 켤 때. 사용법: node test/e2e/onoff.mjs [claude-cli|claude-desktop|codex-cli|codex-desktop ...]
// 허용하지 않은 대화의 OTel도 수집기까지는 온다. 등록하기 전이나 꺼 둔 동안에 일어난 것이 켠 뒤의 기록에 섞이지 않아야 한다.
import { ANSWER, chosen, until } from "./lib/common.mjs";
import { createLab, report, verdict } from "./lib/lab.mjs";
const sh = { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "Write-Output ok" }) }, bash = { name: "Bash", input: { command: "printf ok", description: "x" } };
const plan = (claude) => Object.fromEntries(["before", "first", "paused", "second"].map((k) => [k, [{ tools: [claude ? bash : sh] }, { text: "done" }]]));
// 대화 하나를 열어 두고 이어서 시킨다
async function open(L) {
  if (!L.claude) { const app = await L.codexApp(); let session; return { async ask(k) { const r = await app.ask(k, { where: "beta", session }); session = r.session; return r.status === "completed"; }, end: app.end }; }
  const c = L.chat({ args: ["--allowedTools", "Bash"], where: "beta" }), results = () => c.lines().filter((m) => m.type === "result").length;
  return { async ask(k) { const n = results(); c.say(k); return !!await until(() => results() > n, ANSWER); }, end: c.end };
}
const failed = (await Promise.all(chosen(process.argv.slice(2)).map(async (bin) => {
  const { check, note, print } = report(bin), L = await createLab(bin, "onoff", plan(bin.startsWith("claude")), { folders: ["beta"] });
  try {
    await L.install(); const talk = await open(L), done = [await talk.ask("before")], held = await until(async () => (await L.status())?.held, 10_000);
    await L.must("on", L.at("beta"), "--alias", "beta"); done.push(await talk.ask("first"));
    await L.must("off", "beta"); done.push(await talk.ask("paused")); await L.must("on", "beta"); done.push(await talk.ask("second"));
    const turns = () => L.query("SELECT outcome, requests, (SELECT count(*) FROM calls c WHERE c.session = t.session AND c.turn = t.key AND c.type = 'tool' AND c.outcome = 'success' AND c.time_source = 'otel') AS tools FROM turns t ORDER BY started_at");
    await until(() => turns().length === 2 && turns().every((t) => t.requests === 2 && t.tools === 1), 10_000); await talk.end(); await L.settled();
    const { created_at, was_off: [off, on] } = L.config().projects.find((p) => p.alias === "beta"), rows = L.query("SELECT source, kind, at FROM events"), list = turns(), early = rows.filter((r) => r.at < created_at);
    const inside = rows.filter((r) => r.at >= off && r.at < on), mixed = inside.filter((r) => r.source !== "collector"); // 끈 시각에는 수집기가 관찰이 끝났다는 표시를 남긴다
    check("대화를 연 채 등록하고 껐다 켜도 작업은 끝까지 진행됨", done.every(Boolean)); check("등록하기 전의 OTel이 먼저 도착해 기다리고 있었음 (이 시험이 성립하는 조건)", held > 0, `${held}건`);
    check("등록하기 전에 일어난 것이 섞이지 않음", rows.length > 0 && early.length === 0, `${early.length}건`);
    check("꺼 둔 동안에 일어난 것이 섞이지 않음", mixed.length === 0 && inside.every((r) => mixed.includes(r) || (r.kind === "session.closed" && r.at === off)), `${mixed.length}건${inside.length > mixed.length ? ", 끈 시각의 종료 표시 " + (inside.length - mixed.length) + "건" : ""}`);
    check("켜져 있던 두 작업은 도구와 모델 요청까지 모두 기록됨", list.length === 2 && list.every((t) => t.outcome === "completed" && t.requests === 2 && t.tools === 1), JSON.stringify(list)); note(`저장한 이벤트 ${rows.length}건, 꺼 둔 시간 ${on - off}ms`);
  } catch (e) { check("시험을 끝까지 진행", false, e.stack); }
  await L.close(); return print();
}))).reduce((x, y) => x + y, 0); verdict(failed);
