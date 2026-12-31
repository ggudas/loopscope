// 데스크톱 앱이 세션을 시작하는 방식 그대로 기록되는지 본다. 사용법: node test/e2e/app.mjs [claude-cli|claude-desktop|codex-cli|codex-desktop ...]
// Claude 앱은 자기 환경 변수를 정해 표준 입력으로 대화하고, Codex 앱은 한 번 켠 app-server로 여러 대화를 연다.
import { ANSWER, chosen, sleep, until } from "./lib/common.mjs";
import { createLab, report, verdict } from "./lib/lab.mjs";
const bash = (command, more = {}) => ({ tools: [{ name: "Bash", input: { command, description: "x", ...more } }] }), back = { run_in_background: true };
const claudePlan = { busy: [bash("sleep 1", back), bash("sleep 4"), bash("printf ok"), { text: "done" }], aside: [bash("printf ok"), { text: "done" }], idle: [bash("sleep 4", back), { text: "done" }], work: [{ tools: [{ name: "Bash", input: { command: "printf ok", description: "x" } }] }, { tools: [{ name: "Bash", input: { command: "exit 3", description: "x" } }] }, { text: "done" }], stall: [{ text: "late", stallMs: 20_000 }] };
const sh = (cmd) => ({ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd }) }), codexPlan = { work: [{ tools: [sh("Write-Output ok")] }, { tools: [sh("exit 3")] }, { text: "done" }], wake: [(n) => n === 1 ? { text: "done" } : { tools: [sh("Write-Output ok")] }, { text: "done" }], long: [(n) => n === 1 ? { text: "done", input: 90_000 } : { text: "요약", delayMs: 6_000 }] };
// 앱의 예약 작업은 사람의 글이 아니라 도구 결과를 넣어 턴을 시작한다. 모의 모델은 앞서 한 요청의 표시(scenario)를 따라 답한다.
const scheduled = { input: [], turnTrigger: "automation_heartbeat_scheduled", toolOutput: { name: "automation_run", output: "CANARY-AUTO" } };
const seen = (L, raw) => { const s = L.id("s", raw); return { session: L.query("SELECT * FROM sessions WHERE key = ?", s)[0], turn: L.query("SELECT * FROM turns WHERE session = ?", s)[0], calls: L.query("SELECT * FROM calls WHERE session = ? AND type = 'tool' ORDER BY started_at", s) }; };
const outcomes = (r) => r.calls.map((c) => c.outcome).join(" "), timed = (r) => r.calls.length === 2 && r.calls.every((c) => c.time_source === "otel" && c.duration_ms !== null);

async function claude(bin, { check, note }) {
  const L = await createLab(bin, "app", claudePlan);
  try {
    await L.install();
    const one = async (surface, entry, service) => {
      const c = L.chat({ args: ["--allowedTools", "Bash", "--permission-mode", "default", "--setting-sources=user,project,local"], extra: { CLAUDE_CODE_ENTRYPOINT: entry, ...(service ? { OTEL_SERVICE_NAME: service, OTEL_RESOURCE_ATTRIBUTES: "service.version=1" } : { ANTHROPIC_AUTH_TOKEN: "mock-token-not-real" }) } }); // VS Code 방식은 환경 변수의 API 키를 받지 않는다
      c.say("work"); await until(() => c.lines().some((m) => m.type === "result"), ANSWER); await sleep(1500); await c.end();
      const results = c.lines().flatMap((m) => m.type === "user" && Array.isArray(m.message?.content) ? m.message.content.filter((b) => b.type === "tool_result").map((b) => (b.is_error ? "error" : "success")) : []).join(" ");
      return { surface, results, end: c.lines().find((m) => m.type === "result"), raw: c.lines().find((m) => m.session_id)?.session_id };
    };
    // 앱은 대화 제목을 만들고 다음 입력을 제안하는 요청도 스스로 보낸다. 작업 하나를 시키고, 다음 요청은 답이 오는 도중에 멈춘다.
    const extras = async () => {
      const c = L.chat({ args: ["--allowedTools", "Bash", "--setting-sources=user,project,local"], extra: { CLAUDE_CODE_ENTRYPOINT: "claude-desktop", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined, DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" } }), results = () => c.lines().filter((m) => m.type === "result");
      c.control({ subtype: "initialize", promptSuggestions: true }); await until(() => c.lines().some((m) => m.type === "control_response"), 20_000); c.say("work"); await until(() => results().length === 1, ANSWER); c.control({ subtype: "generate_session_title", description: "CANARY-TITLE", persist: false }); await sleep(3000);
      c.say("stall"); await sleep(3000); c.control({ subtype: "interrupt" }); await until(() => results().length === 2, 15_000); await sleep(1500); await c.end(); return { end: results()[0], raw: c.lines().find((m) => m.session_id)?.session_id };
    };
    // 일하는 도중에 말을 더 걸고 백그라운드 명령도 끝나게 한다. 그다음 턴에서는 쉬는 동안 백그라운드 명령이 끝나 새 턴이 시작되게 한다.
    const signals = async () => {
      const c = L.chat({ args: ["--allowedTools", "Bash", "--setting-sources=user,project,local"], extra: { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" } }), results = (n) => until(() => c.lines().filter((m) => m.type === "result").length >= n, ANSWER);
      c.say("busy"); await sleep(3000); c.say("aside"); await results(1); c.say("idle"); await results(3); await sleep(1500); await c.end(); return { raw: c.lines().find((m) => m.session_id)?.session_id };
    };
    const [own, extra, ...runs] = await Promise.all([extras(), signals(), one("desktop", "claude-desktop", "claude-code-desktop"), one("ide", "claude-vscode")]); await L.settled();
    for (const r of runs) {
      const s = seen(L, r.raw), u = r.end?.usage, where = r.surface === "desktop" ? "앱" : "VS Code";
      check(`${where}에서 시작한 세션으로 구분`, s.session?.surface === r.surface, String(s.session?.surface));
      check(`${where} 세션의 도구 결과와 실행 시간`, r.results === "success error" && outcomes(s) === r.results && timed(s), `${outcomes(s)} (제품 ${r.results}), 시각 ${s.calls.map((c) => c.time_source)}`);
      check(`${where} 세션의 모델 요청과 토큰`, s.turn?.requests === 3 && s.turn.input_tokens === u?.input_tokens && s.turn.output_tokens === u?.output_tokens, `요청 ${s.turn?.requests}회, 토큰 ${s.turn?.input_tokens}/${s.turn?.output_tokens} (제품 ${u?.input_tokens}/${u?.output_tokens})`);
    }
    const asked = L.query("SELECT * FROM calls WHERE session = ? AND type = 'model' ORDER BY started_at", L.id("s", own.raw)), work = asked.filter((c) => c.purpose === "sampling" && c.outcome === "success"), side = asked.filter((c) => c.purpose === "auxiliary"), total = (list, key) => list.reduce((n, c) => n + c[key], 0), u = own.end?.usage;
    check("앱이 스스로 보낸 요청을 작업과 구분", side.length >= 2 && asked.every((c) => c.purpose), `작업 ${work.length}회, 스스로 보낸 것 ${side.length}회`);
    check("작업 요청만 더하면 제품의 토큰과 같음", work.length === 3 && total(work, "input_tokens") === u?.input_tokens && total(work, "output_tokens") === u?.output_tokens, `${total(work, "input_tokens")}/${total(work, "output_tokens")} (제품 ${u?.input_tokens}/${u?.output_tokens})`);
    const cut = asked.filter((c) => c.purpose === "sampling" && c.outcome !== "success"); check("답이 오는 도중에 멈춘 요청을 성공으로 적지 않음", cut.every((c) => c.outcome === "interrupted"), cut.length ? cut.map((c) => c.outcome).join(" ") : "이 버전은 멈춘 요청을 보내지 않음");
    const key = L.id("s", extra.raw), turns = L.query("SELECT key, trigger FROM turns WHERE session = ? ORDER BY started_at", key), later = L.query("SELECT kind FROM events WHERE session = ? AND turn = ? AND source = 'hook' AND kind IN ('turn.started', 'tool.background_ended') ORDER BY at", key, turns[0]?.key ?? "").map((e) => e.kind).slice(1), jobs = L.query("SELECT outcome, ended_at FROM calls WHERE session = ? AND background = 1", key);
    check("일하는 도중에 온 말과 완료 알림이 같은 턴으로 옴 (다음 항목이 성립하는 조건)", later.includes("turn.started") && later.includes("tool.background_ended"), later.join(", "));
    check("도중에 온 신호를 턴의 시작으로 세지 않고, 쉬는 동안 온 알림만 새 턴으로 셈", turns.map((t) => t.trigger).join(" ") === "user user background", turns.map((t) => t.trigger).join(" "));
    check("백그라운드 명령의 결과가 띄운 호출에 붙음", jobs.length === 2 && jobs.every((j) => j.outcome === "success" && j.ended_at !== null), jobs.map((j) => j.outcome).join(" "));
    check("원문이 저장되지도, 화면에 나오지도 않음", L.leaks(["CANARY", "prompt_suggestion", "session_title"]).length === 0 && (await L.exposed(["CANARY", "prompt_suggestion", "session_title"])).hits.length === 0);
  } finally { await L.close(); }
}
async function codex(bin, { check, note }) {
  const L = await createLab(bin, "app", codexPlan, { folders: ["other"] }), HINT = /완전히 종료했다가 다시/;
  try {
    const early = await L.codexApp(); // 연결하기 전부터 켜져 있던 앱
    await L.install(); const a = await early.ask("work"), told = await until(async () => HINT.test((await L.cli("doctor")).out), 15_000), old = seen(L, a.session);
    note(`연결 전부터 켜져 있던 앱: 도구 ${outcomes(old) || "기록 없음"}, 시각 ${old.calls.map((c) => c.time_source)}`);
    check("켜져 있던 앱의 대화도 도구 호출 수는 맞음", a.status === "completed" && old.calls.length === 2, `${old.calls.length}건`);
    check("켜져 있던 앱에서 OTel이 빠지면 진단이 다시 켜라고 알림", timed(old) || told); await early.end();
    // 앱에서는 다른 폴더에서 연 대화가 워크트리처럼 작업 폴더만 바꿔 이어지기도 한다
    // 예약 작업이 이어 간 대화와, 턴을 시작하며 6초 동안 압축한 대화. PC가 바쁘면 첫 턴이 끝난 뒤에야 수집용 서버가 붙기도 하므로, 기록되기 시작한 다음 턴에서 본다
    const fresh = await L.codexApp(), warm = async (scenario, options) => { for (let r, i = 0; ; i++) { r = await fresh.ask(scenario, { ...options, session: r?.session }); if (i === 3 || await until(() => seen(L, r.session).session, 3_000)) return r.session; } };
    const starts = Promise.all([warm("wake").then((session) => fresh.ask("", { session, start: scheduled })), warm("hello", { settings: { model_auto_compact_token_limit: 60_000 } }).then(async (session) => { await fresh.ask("long", { session }); return fresh.ask("hello", { session }); })]);
    const b = await fresh.ask("work"), moved = await fresh.ask("work", { where: "other", work: "alpha" }), stranger = await fresh.ask("work", { where: "other" }), [woken, long] = await starts; await sleep(6000); const s = seen(L, b.session), m = seen(L, moved.session), after = await L.cli("doctor"); await fresh.end();
    check("다시 켠 앱에서 시작한 세션으로 구분", s.session?.surface === "desktop", String(s.session?.surface));
    check("다시 켠 앱의 도구 결과와 실행 시간", b.status === "completed" && outcomes(s) === "success error" && timed(s), `${outcomes(s)}, 시각 ${s.calls.map((c) => c.time_source)}`);
    check("다시 켠 앱의 모델 요청과 토큰", s.turn?.requests === 3 && s.turn.output_tokens === 120, `요청 ${s.turn?.requests}회, 출력 토큰 ${s.turn?.output_tokens}`);
    check("다른 폴더에서 연 대화도 작업 폴더의 프로젝트로 기록됨", moved.status === "completed" && outcomes(m) === "success error" && timed(m) && m.turn?.requests === 3, `${outcomes(m) || "기록 없음"}, 요청 ${m.turn?.requests}회`);
    check("등록하지 않은 폴더에서 일한 대화는 기록되지 않음", stranger.status === "completed" && seen(L, stranger.session).session === undefined);
    const turnsOf = (raw) => L.query("SELECT *, (SELECT min(at) FROM events e WHERE e.session = t.session AND e.turn = t.key) AS first_at, (SELECT min(at) FROM events e WHERE e.session = t.session AND e.turn = t.key AND e.kind = 'turn.started') AS input_at FROM turns t WHERE session = ? ORDER BY started_at", L.id("s", raw)), w = turnsOf(woken.session).at(-1), p = turnsOf(long.session).at(-1);
    check("예약 작업이 시작한 턴에는 입력 훅이 없음 (다음 항목이 성립하는 조건)", woken.status === "completed" && w?.input_at === null && w.tool_calls === 1, `도구 ${w?.tool_calls}회`);
    check("예약 작업이 시작한 턴을 사용자 요청이나 도중부터 본 턴으로 적지 않음", w?.trigger === "other" && w.started_at === w.first_at, String(w?.trigger));
    check("턴을 시작하며 압축하면 입력 훅이 5초 넘게 늦음 (다음 항목이 성립하는 조건)", long.status === "completed" && p?.input_at - p?.first_at > 5_000, `${p?.input_at - p?.first_at}ms`);
    check("압축부터 한 턴도 사용자 요청으로 적고, 압축한 시간을 턴에 넣음", p?.trigger === "user" && p.started_at === p.first_at, String(p?.trigger));
    check("다시 켜면 진단 알림이 사라짐", !HINT.test(after.out)); check("원문이 저장되지도, 화면에 나오지도 않음", L.leaks(["CANARY"]).length === 0 && (await L.exposed(["CANARY"])).hits.length === 0);
  } finally { await L.close(); }
}
const failed = (await Promise.all(chosen(process.argv.slice(2)).map(async (bin) => { const r = report(bin); try { await (bin.startsWith("claude") ? claude : codex)(bin, r); } catch (e) { r.check("시험 실행", false, e.message.slice(0, 300)); } return r.print(); }))).reduce((x, y) => x + y, 0); verdict(failed);
