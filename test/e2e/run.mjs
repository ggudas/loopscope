// 종단 시험. 사용법: node test/e2e/run.mjs [claude-cli|claude-desktop|codex-cli|codex-desktop ...] [--keep]
// 실제 제품 → 배포할 훅과 수집용 서버 → 수집기 → SQLite를 그대로 거친 결과를 CLI 자체 출력, MCP 서버의 기록과 비교한다. 모델만 모의다.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { chosen, readJsonl, sleep, until } from "./lib/common.mjs";
import { createLab, report, verdict } from "./lib/lab.mjs";
import { scenarios } from "./lib/scenarios.mjs";
import { match, truth } from "./lib/truth.mjs";

const ALPHA = "CANARY-PATH-alpha", TREE = "CANARY-PATH-wt", BETA = "CANARY-PATH-alpha-beta", GAMMA = "CANARY-PATH-gamma"; // beta는 이름만 비슷한, 등록하지 않은 이웃 폴더
async function lane(bin) {
  const { check, note, print } = report(bin); let seen = 0;
  const L = await createLab(bin, "run", (root) => scenarios(bin, join(root, ALPHA)), { projects: [ALPHA, GAMMA], folders: [BETA], onRequest: (_, raw) => { if (key && raw?.includes(key)) seen++; } }), { claude, client, id, query } = L; let key = null;
  try {
    const sub = `${ALPHA}/packages/api`, git = (...a) => execFileSync("git", ["-c", "user.name=lab", "-c", "user.email=lab@example.invalid", ...a], { cwd: L.at(ALPHA), stdio: "ignore", windowsHide: true });
    mkdirSync(L.at(sub), { recursive: true }); writeFileSync(L.at(sub, "a.txt"), "x"); git("init", "-q"); git("add", "."); git("commit", "-qm", "init"); git("worktree", "add", "-q", L.at(TREE));
    await L.install(); key = L.config().key; const [alpha, gamma] = L.config().projects.map((p) => p.id), doctor = await L.cli("doctor");
    check("설치 직후 진단에 문제가 없음", doctor.code === 0 && (claude || doctor.out.includes("훅 13개 모두 승인됨")), doctor.code ? doctor.out.split("\n").filter((l) => /문제/.test(l)).join(" ") : "");

    // 시각과 도구 준비 상태가 중요한 둘은 차례로, 나머지는 함께 돌린다
    const tools = await L.ready(ALPHA, "tools"), tree = await L.ready(TREE, "spoof", { args: claude ? [] : ["-c", `mcp_servers.loopscope_ingest.default_tools_approval_mode="approve"`] });
    const off = async () => { const s = await until(() => query("SELECT session FROM calls WHERE project = ? AND outcome = 'running'", gamma)[0], 30_000); if (s) await L.must("off", "gamma"); return s; };
    const [child, beta, hub, paused, offed] = await Promise.all([L.run(sub, "subagent"), L.run(BETA, "tools"), L.run(".", "move", { label: "hub-move" }), L.run(GAMMA, "pause"), off()]); await L.settled();
    const S = (r) => id("s", r.session), calls = (r) => query("SELECT * FROM calls WHERE session = ? ORDER BY started_at", S(r)), turns = (r) => query("SELECT * FROM turns WHERE session = ? ORDER BY started_at", S(r));

    const T = truth(client, tools.lines), c1 = calls(tools), t1 = turns(tools), m = match(T, c1, id);
    check("도구 호출, 결과, 이름, 실행 시간이 CLI 출력과 일치", T.calls.length >= 10 && [m.found, m.outcome, m.name, m.time].every((n) => n === m.total) && m.extra.length === 0, `호출 ${m.found}/${m.total}, 결과 ${m.outcome}, 이름 ${m.name}, 시간 ${m.time}, 남는 호출 ${m.extra.map((x) => x.name).join() || 0}`);
    const total = t1.reduce((n, t) => ({ i: n.i + (t.input_tokens ?? 0) + (t.cache_read_tokens ?? 0) + (t.cache_write_tokens ?? 0), o: n.o + (t.output_tokens ?? 0) }), { i: 0, o: 0 });
    check("토큰과 턴 결과가 CLI 출력과 일치", total.i === T.input && total.o === T.output && t1.length === 1 && t1[0].outcome === T.turn, `입력 ${total.i}/${T.input}, 출력 ${total.o}/${T.output}, 턴 ${t1.map((t) => t.outcome)}`);
    const shell = c1.filter((c) => c.command === "git").map((c) => c.repeat).sort(), exit = c1.find((c) => c.exit_code === 3);
    check("명령은 종류와 반복 횟수, 종료 코드만 남음", shell.join() === "1,2" && exit?.outcome === "error", `git 명령의 반복 ${shell}, 종료 코드 ${exit?.exit_code}`);
    const probed = readJsonl(L.at("mcp.jsonl")).filter((x) => x.kind === "call").map((x) => [x, c1.find((c) => c.key === id("c", x.meta?.["claudecode/toolUseId"] ?? x.meta?.callId))]).filter(([, c]) => c), gap = probed.map(([x, c]) => Math.max(Math.abs(c.started_at - x.startedAt), Math.abs(c.ended_at - x.endedAt)));
    check("시작·종료 시각이 MCP 서버의 기록과 50ms 이내", gap.length >= 5 && Math.max(...gap) <= 50, `호출 ${gap.length}건, 최대 차이 ${Math.round(Math.max(...gap))}ms`);
    // 시험용 서버는 호출마다 바깥 단계와 안쪽 단계를 하나씩 남긴다
    const own = c1.filter((c) => c.name?.startsWith("mcp__probe__")), steps = query("SELECT * FROM steps"), pair = own.map((c) => { const [top, ...more] = steps.filter((s) => s.call === c.key && s.parent === null), [low, ...rest] = steps.filter((s) => s.parent === top?.step); return !!low && !more.length && !rest.length && top.name === "request" && low.name === c.name.replace("mcp__probe__", "probe.") && top.outcome === (c.outcome === "success" ? "success" : "error") && low.at >= top.at && top.at >= c.started_at - 50 && top.at + top.duration_ms <= c.ended_at + 50; });
    check("직접 만든 서버의 내부 단계가 그 호출에 붙고, 결과와 시각이 맞음", own.length >= 5 && pair.every(Boolean), `호출 ${pair.filter(Boolean).length}/${own.length}`);
    check("허용하지 않은 폴더에서 뜬 서버는 내부 단계도 남기지 않음", steps.every((s) => [alpha, gamma].includes(s.project)) && steps.filter((s) => s.parent === null).length <= query("SELECT count(*) AS n FROM calls WHERE name LIKE 'mcp__probe__%'")[0].n, `단계 ${steps.length}개`);
    const models = c1.filter((c) => c.type === "model"); check("모델 요청마다 시작과 끝을 앎", models.length > 5 && models.every((c) => c.started_at && c.ended_at && c.outcome === "success"), `${models.length}건`);
    const inner = calls(child).filter((c) => c.name === "mcp__probe__ok"), users = turns(child).filter((t) => t.trigger === "user");
    check("하위 폴더에서 시작해도 기록되고, 하위 에이전트의 호출이 부모 세션에 붙음", inner.length === 1 && inner[0].outcome === "success" && !!inner[0].agent && users.length === 1 && users[0].outcome === "completed", `내부 호출 ${inner.length}건, 사용자 턴 ${users.length}개`);
    check("git 워크트리에서 시작해도 본 저장소의 프로젝트로 기록", query("SELECT project FROM sessions WHERE key = ?", S(tree))[0]?.project === alpha && turns(tree)[0]?.outcome === "completed");
    const late = calls(tree).find((c) => c.name === "mcp__probe__slow"); check("MCP 타임아웃을 일반 오류와 구분", late?.outcome === "error" && late.error_type === "timeout", `${late?.error_type}, ${late?.duration_ms}ms`);
    const session = query("SELECT * FROM sessions WHERE key = ?", S(tools))[0]; check("세션의 제품 버전과 실행 환경, 끝난 시점을 앎", !!session.client_version && !!session.surface && [tools, tree, child].every((r) => query("SELECT closed_at FROM sessions WHERE key = ?", S(r))[0]?.closed_at), `${session.client_version}, ${session.surface}`);
    check("허용하지 않은 폴더(beta, 상위 폴더)의 세션은 저장 0건", !!beta.session && !!hub.session && query("SELECT count(*) AS n FROM events WHERE session IN (?, ?)", S(beta), S(hub))[0].n === 0 && query("SELECT DISTINCT project FROM events").every((r) => [alpha, gamma].includes(r.project)));
    check("모델이 수집용 도구를 직접 불러도 기록되지 않고, 키가 모델에게 보이지 않음", seen === 0 && query("SELECT count(*) AS n FROM events WHERE session = ?", id("s", "fake"))[0].n === 0 && !calls(tree).some((c) => c.name?.includes("loopscope")) && (claude || /"tool":"ingest"[^\n]*"status":"failed"/.test(tree.out)), `키 노출 ${seen}건`);
    const p = calls(paused).filter((c) => c.type === "tool"), pt = turns(paused); check("세션 도중에 off를 하면 그 뒤로 기록하지 않고, 작업은 끝까지 진행됨", !!offed && p.length === 1 && p[0].outcome === "unclosed" && pt.length === 1 && pt[0].outcome === "unclosed" && truth(client, paused.lines).calls.length === 3, `기록한 호출 ${p.length}건, 실제 호출 ${truth(client, paused.lines).calls.length}건`);

    // 수집기를 강제로 끝내고 다시 켠다. 그다음에는 꺼진 채로 세션 하나를 통째로 돌린다.
    let killed = false; const kill = async () => { const seen = query("SELECT max(seq) AS n FROM events")[0].n; await until(() => query("SELECT count(*) AS n FROM events WHERE seq > ? AND kind = 'tool.started'", seen)[0].n >= 3, 30_000); process.kill((await L.status()).pid, "SIGKILL"); killed = true; await sleep(1500); await L.must("start"); };
    const [crash] = await Promise.all([L.ready(ALPHA, "tools", { label: "kill" }), kill()]); await L.settled(); await L.must("stop"); const down = await L.ready(ALPHA, "tools", { label: "down" }); await L.must("start"); await L.settled();
    for (const [label, r] of [["수집기를 강제 종료했다 켜도", crash], ["수집기가 꺼진 채 끝난 세션도 켜면", down]]) {
      const t = truth(client, r.lines), started = query("SELECT count(*) AS n, count(DISTINCT call) AS u FROM events WHERE session = ? AND kind = 'tool.started'", S(r))[0], own = calls(r).filter((c) => c.type === "tool");
      check(`${label} 훅 기록이 빠지거나 두 번 세어지지 않음`, (label.includes("꺼진") || killed) && t.calls.length === m.total && started.n === m.total && started.u === m.total && own.length === m.total && turns(r).length === 1 && turns(r)[0].outcome === "completed", `실제 ${t.calls.length}건, 기록 ${own.length}건, 턴 ${turns(r).map((x) => x.outcome)}`);
    }
    const raw = [tools, tree, child, beta, hub, paused, crash, down].map((r) => r.session), secrets = ["CANARY", key, L.config().secret, hostname(), userInfo().username, "@example", ...raw, ...T.calls.map((c) => c.id).filter(Boolean)], hits = L.leaks(secrets), web = await L.exposed(secrets), kept = query("SELECT (SELECT count(*) FROM calls WHERE turn IS NOT NULL) AS calls, (SELECT count(*) FROM turns) AS turns")[0];
    check("저장 폴더의 원문, 경로, 계정, 원본 ID 0건", hits.length === 0, hits.length ? hits.map(([n, c]) => `${n} ${c}건`).join(", ") : `이벤트 ${query("SELECT count(*) AS n FROM events")[0].n}건 검사`);
    check("화면이 받는 응답에도 원문, 경로, 계정, 원본 ID 0건", web.hits.length === 0, web.hits.length ? web.hits.map(([n, c]) => `${n} ${c}건`).join(", ") : `응답 ${web.responses}개 검사`); check("화면이 받는 호출과 턴의 수가 저장한 것과 같음", web.calls === kept.calls && web.turns === kept.turns, `호출 ${web.calls}/${kept.calls}, 턴 ${web.turns}/${kept.turns}`);
    check("상태 명령이 오늘의 기록을 보여 줌", /alpha\s+기록 중\s+[1-9]/.test(await L.must("status")));
    await L.must("disconnect", "--yes"); const now = L.snapshot(), toml = (t) => { const { projects, hooks, ...r } = parse(t ?? ""); return r; }; // Codex는 실행하면서 자기 설정(폴더 신뢰, 표 순서)을 고친다
    check("연결을 지우면 설정이 원래대로 돌아옴", claude ? now["settings.json"] === L.before["settings.json"] : now["hooks.json"] === null && isDeepStrictEqual(toml(now["config.toml"]), toml(L.before["config.toml"])) && !/loopscope_ingest|x-loopscope-key/.test(now["config.toml"]), claude ? "바이트까지 같음" : "내용이 같음");
    if (L.retried) note(`MCP 서버가 늦게 떠서 다시 돌린 실행 ${L.retried}개`);
  } catch (e) { check("시험을 끝까지 진행", false, e.stack); }
  await L.close(); return print();
}
const started = Date.now(), failed = (await Promise.all(chosen(process.argv.slice(2)).map(lane))).reduce((a, b) => a + b, 0);
console.log(`\n${Math.round((Date.now() - started) / 1000)}초`); verdict(failed);
