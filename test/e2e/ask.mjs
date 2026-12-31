// 대화에서 기록을 물어본다. 사용법: node test/e2e/ask.mjs [claude-cli|claude-desktop|codex-cli|codex-desktop ...] [--keep]
// 실제 제품이 조회용 서버를 띄우고 부르게 한 뒤, 모델이 받은 답을 웹이 같은 범위에서 받는 값과 비교한다. 모델만 모의다.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { paths } from "../../dist/config.js";
import { createQuery } from "../../dist/mcp.js";
import { Store } from "../../dist/store.js";
import { VIEW_HEADER, viewKey } from "../../dist/web.js";
import { ANSWER, chosen, until } from "./lib/common.mjs";
import { heavy, seed } from "../../dist/demo.js";
import { createLab, freePort, report, verdict } from "./lib/lab.mjs";

const SHOP = "loopscope/folders/shop-api"; // 견본 기록이 있는 프로젝트. 여기서 대화를 연다
const processes = (home) => Number(execFileSync(...(process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-Command", `@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*mcp.js*' -and $_.CommandLine.Contains('${home}') }).Count`]] : ["sh", ["-c", `pgrep -fc 'mcp.js.*${home}' || true`]]), { encoding: "utf8", windowsHide: true }));
// 한 대화에 차례로 말을 건다. 두 앱이 대화를 여는 방식 그대로다.
async function talk(L, where) {
  if (!L.claude) { const app = await L.codexApp(); let session; return { say: async (s) => { const r = await app.ask(s, { where, session }); session = r.session; return r.status === "completed"; }, raw: () => session, end: app.end }; }
  const c = L.chat({ where, args: ["--allowedTools", "Bash mcp__loopscope", "--setting-sources=user,project,local"], extra: { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" } }), results = () => c.lines().filter((m) => m.type === "result").length;
  return { say: async (s) => { const n = results(); c.say(s); return !!await until(() => results() > n, ANSWER); }, raw: () => c.lines().find((m) => m.session_id)?.session_id, end: c.end };
}
// 모델이 받은 도구 결과. 요청 본문에서 꺼내고, 제품이 앞뒤에 붙이는 말만 뗀다
function received(raw, claude) {
  const body = JSON.parse(raw), text = (v) => typeof v === "string" ? v : (v ?? []).map((x) => x.text ?? "").join("\n"), list = claude ? body.messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "tool_result").map((b) => ({ id: b.tool_use_id, isError: !!b.is_error, text: text(b.content).split("\n\nThis tool's input schema")[0] })) : body.input.filter((x) => x.type === "function_call_output").map((x) => ({ id: x.call_id, text: text(x.output).replace(/^Wall time: [\d.]+ seconds\nOutput:\n/, "") }));
  return new Map(list.map((x) => [x.id, x]));
}

async function lane(bin) {
  const { check, print } = report(bin), plan = {}, seen = [], sh = (command) => bin.startsWith("claude") ? { name: "Bash", input: { command, description: "x" } } : { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: command }) };
  const mcp = (name, input = {}) => bin.startsWith("claude") ? { name: `mcp__loopscope__${name}`, input } : { type: "function_call", namespace: "mcp__loopscope", name, arguments: JSON.stringify(input) };
  const L = await createLab(bin, "ask", plan, { projects: ["alpha"], folders: ["gamma", SHOP], onRequest: (i, raw) => raw && seen.push({ ...i, raw }) }), { claude, client } = L;
  try {
    const { projects } = seed(L.home, { port: await freePort() }), long = heavy(projects.shop, Date.now() - 3 * 3_600_000), store = new Store(paths(L.home).db); store.append(long.out); store.close(); mkdirSync(L.at(SHOP), { recursive: true }); await L.install(); // 견본 기록 위에 설치한다
    const { port, secret } = L.config(), web = async (path) => (await fetch(`http://127.0.0.1:${port}/v1/${path}`, { headers: { [VIEW_HEADER]: viewKey(secret) } })).json(), stats = async (days) => (await web(`tools?project=${projects.shop}&days=${days}`)).rows;
    plan.work = [{ tools: [sh(claude ? "printf ok" : "Write-Output ok")] }, { tools: [sh("exit 3")] }, { tools: [sh("exit 3")] }, { text: "done" }]; plan.stranger = [{ tools: [mcp("list_sessions")] }, { text: "done" }];
    const chat = await talk(L, SHOP), worked = await chat.say("work"), key = () => L.id("s", chat.raw()), recorded = await until(() => L.query("SELECT count(*) AS n FROM calls WHERE session = ? AND type = 'tool' AND time_source = 'otel'", key())[0].n === 3 && L.query("SELECT outcome, requests_with_usage AS n FROM turns WHERE session = ?", key()).some((t) => t.outcome === "completed" && t.n >= plan.work.length), 15_000); // 마지막 모델 요청의 기록은 턴이 끝난 뒤에 오기도 한다
    check("물어볼 작업 하나를 기록함", worked && !!recorded);

    const list = (await web(`sessions?project=${projects.shop}&limit=200`)).items, mine = list.find((s) => s.id === key()), big = list.find((s) => s.id === long.key), other = (await web(`sessions?project=${projects.docs}&limit=200`)).items.map((s) => s.number).find((n) => !list.some((s) => s.number === n)), before = await stats(1);
    const asks = [["list_sessions"], ["get_turn"], ["get_turn", { session: `S-${big.number}`, turn: 1 }], ["get_tool_stats", { days: 90, sort_by: "total_ms" }], ["get_turn", { session: `S-${other}` }], ["get_turn", { session: "S-99999" }], ["get_tool_stats", { project: "docs-kit" }]];
    plan.ask = [...asks.map(([name, input]) => ({ tools: [mcp(name, input)] })), { text: "done" }];
    const [asked, stranger] = await Promise.all([chat.say("ask"), L.run("gamma", "stranger")]); await until(() => L.query("SELECT outcome FROM turns WHERE session = ? ORDER BY started_at DESC", key())[0]?.outcome === "completed" && L.query("SELECT count(*) AS n FROM turns WHERE session = ?", key())[0].n === 2, 15_000);
    const last = seen.findLast((x) => x.name === "ask" && x.step === asks.length), first = seen.find((x) => x.name === "ask"), got = last ? [...received(last.raw, claude).values()].slice(-asks.length) : []; check("조회 도구를 모두 부르고 대화를 끝냄", asked && got.length === asks.length, `답 ${got.length}개`);
    const guided = (raw) => /LoopScope has recorded/.test(raw), offered = (raw) => /mcp__loopscope(?!_ingest)/.test(raw); check("모델에게 조회용 서버의 안내와 도구가 보임", !!first && guided(first.raw) && offered(first.raw));

    // 같은 것을 서버에 직접 물어 글자까지 비교한다. 답한 시각과, 묻고 있던 대화의 줄은 그사이 달라진다.
    const query = createQuery({ client, home: L.home, startDir: L.at(SHOP) }), direct = await Promise.all(asks.map(async ([name, input = {}], i) => (await query.answer("tools/call", { name, arguments: input, _meta: { [claude ? "claudecode/toolUseId" : "callId"]: got[i]?.id } })).content[0].text)), same = (t = "") => t.split("\n").filter((l) => !/^"as_of"|"this_conversation":true,/.test(l)).join("\n").trimEnd();
    const equal = asks.map((_, i) => same(got[i]?.text) === same(direct[i])), size = Math.max(...got.map((x) => Buffer.byteLength(x.text))); check("모델이 받은 답이 서버의 답과 글자까지 같고, 가장 큰 답도 잘리지 않음", equal.every(Boolean) && size > 9000, `${equal.filter(Boolean).length}/${asks.length}, 가장 큰 답 ${(size / 1024).toFixed(1)}KB`);
    const parse = (i) => { try { return JSON.parse(got[i].text); } catch { return null; } }, [sessions, turn, , tools] = asks.map((_, i) => parse(i));
    const detail = await web(`sessions/${mine.id}/turns/${(await web(`sessions/${mine.id}`)).turns[0].id}?limit=500`), T = turn?.totals, tokens = ["input", "cache_read", "cache_write", "output"].reduce((n, k) => n + (turn?.tokens?.[k] ?? 0), 0), w = detail.turn;
    check("방금 한 작업을 인자 없이 물으면 이 대화의 바로 앞 턴을 보여 주고, 웹의 값과 같음", turn?.this_conversation === true && turn.session === `S-${mine.number}` && turn.turn === 1 && T.tool_calls === 3 && T.tool_errors === 2 && T.tool_ms === detail.time.tools && T.tool_error_ms === detail.time.errors && T.model_ms === detail.time.models && T.model_requests === detail.count.models && turn.duration_ms === w.ended_at - w.started_at && tokens > 0 && tokens === w.input_tokens + (w.cache_read_tokens ?? 0) + (w.cache_write_tokens ?? 0) + w.output_tokens, `도구 ${T?.tool_ms}/${detail.time.tools}ms, 모델 ${T?.model_ms}/${detail.time.models}ms, 토큰 ${tokens}`);
    check("명령 두 번의 실패와 종료 코드가 답에 있음", turn?.calls.filter((c) => c.outcome === "error" && c.exit_code === 3).length === 2 && turn.calls.some((c) => c.same_input === 2));
    const rows = await stats(90); check("90일 도구 통계가 웹과 같음", tools?.total.calls === rows.reduce((n, r) => n + r.calls, 0) && tools.total.errors === rows.reduce((n, r) => n + r.error, 0) && tools.tools.length + (tools.other_tools?.tools ?? 0) === rows.length && tools.tools.every((t) => rows.some((r) => t.tool === r.name && t.client === r.client && t.calls === r.calls && t.errors === r.error && t.total_ms === (r.total_ms ?? undefined) && t.median_ms === (r.median_ms ?? undefined))), `${tools?.total.calls}건, 도구 ${rows.length}개 중 ${tools?.tools.length}개를 나열`);
    const own = sessions?.sessions.filter((s) => s.this_conversation); check("묻고 있는 대화를 알아봄", own?.length === 1 && own[0].session === `S-${mine.number}` && own[0].current_turn === 2 && sessions.sessions.length === Math.min(20, list.length), JSON.stringify(own?.map((s) => [s.session, s.current_turn])));
    const [foreign, none, chosenProject] = [4, 5, 6].map((i) => got[i]?.text ?? ""); check("다른 프로젝트의 세션은 없는 세션과 똑같이 답하고, 프로젝트를 고르려 하면 거절함", foreign === none && none.includes("없는 세션") && chosenProject.includes("프로젝트는 고를 수 없고"), foreign === none ? "" : `${foreign.slice(0, 80)} / ${none.slice(0, 80)}`);

    const after = await stats(1), hidden = L.query("SELECT count(*) AS n FROM events WHERE session = ? AND kind = 'tool.started' AND tool LIKE 'mcp!_!_loopscope!_!_%' ESCAPE '!'", key())[0].n, asking = (await web(`sessions/${mine.id}`)).turns.at(-1); check("조회한 것은 도구 통계와 턴의 호출 수에 들어가지 않음", hidden === asks.length && isDeepStrictEqual(before, after) && asking.tool_calls === 0 && asking.tool_errors === 0, `훅이 본 조회 ${hidden}건, 턴의 호출 ${asking.tool_calls}건`);
    const strange = seen.filter((x) => x.name === "stranger"), refused = strange.length > 1 ? [...received(strange.at(-1).raw, claude).values()].at(-1)?.text ?? "" : ""; check("등록하지 않은 폴더에서는 도구도 안내도 보이지 않음", strange.length > 1 && !strange.some((x) => guided(x.raw)) && !offered(strange[0].raw) && !refused.includes("S-") && !!stranger.session, refused.slice(0, 90).replaceAll("\n", " "));
    const names = ["CANARY", "docs-kit", projects.docs, L.root, L.root.replaceAll("\\", "/"), L.root.replaceAll("\\", "\\\\"), secret, chat.raw()], hits = names.filter((n) => got.some((x, i) => x.text.includes(n) && i !== 6)); check("답에 원문, 경로, 원본 ID, 다른 프로젝트의 이름이 없음", hits.length === 0, hits.join(", ")); const kept = L.leaks(["CANARY", chat.raw()]); check("저장한 것에도 원문이 없음", kept.length === 0, JSON.stringify(kept));
    await chat.end(); check("대화가 끝나면 조회용 서버도 끝남", !!await until(() => processes(L.home) === 0, 8_000));
  } catch (e) { check("시험을 끝까지 진행", false, e.stack.slice(0, 600)); }
  await L.close(); return print();
}
const started = Date.now(), failed = (await Promise.all(chosen(process.argv.slice(2)).map(lane))).reduce((a, b) => a + b, 0);
console.log(`\n${Math.round((Date.now() - started) / 1000)}초`); verdict(failed);
