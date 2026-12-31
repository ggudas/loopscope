import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { paths, readConfig, writeConfig } from "../src/config.ts";
import { TOOLS, createQuery } from "../src/mcp.ts";
import { tempDir, until } from "./helpers.ts";
import { lab, turnOf } from "./lab.ts";
import { ask, call, type Any } from "./twin.ts";

describe("규격과 범위", () => {
  test("등록하지 않은 폴더에서는 도구도 설명도 없고, 등록하면 생긴다", async () => {
    const L = await lab(), folder = tempDir(), q = createQuery({ client: "codex", home: L.home, startDir: folder }), own = createQuery({ client: "codex", home: L.home, startDir: join(L.folder, "src") });
    expect(await q.answer("tools/list", {})).toEqual({ tools: [] }); expect(await q.answer("initialize", { protocolVersion: "2025-06-18" })).toEqual({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "loopscope", title: "LoopScope", version: expect.any(String) } });
    expect(await call(q, "list_sessions")).toMatchObject({ isError: true, text: expect.stringContaining("등록돼 있지 않아") }); expect((await own.answer("tools/list", {}) as Any).tools).toBe(TOOLS); expect((await own.answer("initialize", {}) as Any).instructions).toContain('"alpha"');
    const c = readConfig(L.home)!; writeConfig(L.home, { ...c, projects: [] }); expect(await own.answer("tools/list", {})).toEqual({ tools: [] }); expect((await call(own, "get_tool_stats")).text).toContain("등록돼 있지 않아"); // 도중에 등록을 해제하면 바로 막힌다
    expect(await createQuery({ client: "claude", home: tempDir(), startDir: L.folder }).answer("tools/list", {})).toEqual({ tools: [] });
  });
  test("새 규격의 요청에는 모르는 방법이라고 답하고, 아는 버전이면 그대로, 모르는 버전이면 우리가 아는 최신으로 답한다", async () => {
    const L = await lab(), q = createQuery({ client: "claude", home: L.home, startDir: L.folder }), fails = (method: string, params?: unknown) => q.answer(method, params as Any).then(() => null, (e: Any) => e.code);
    expect([await fails("server/discover", {}), await fails("resources/list"), await fails("tools/call", { name: "ingest" }), await fails("tools/call")]).toEqual([-32601, -32601, -32602, -32602]); expect(await q.answer("ping", undefined)).toEqual({});
    for (const [asked, got] of [["2025-11-25", "2025-11-25"], ["2024-11-05", "2024-11-05"], ["2099-01-01", "2025-11-25"], [undefined, "2025-11-25"]]) expect(((await q.answer("initialize", { protocolVersion: asked })) as Any).protocolVersion).toBe(got);
  });
  test("프로세스로 띄우면 요청마다 한 줄씩만 답하고, 알림과 깨진 줄은 넘기고, 입력이 닫히면 끝난다", async () => {
    const L = await lab(), child = spawn(process.execPath, [resolve("src/mcp.ts"), "codex", L.home], { cwd: L.folder, stdio: "pipe", windowsHide: true }), ended = new Promise((ok) => child.on("exit", ok)); let out = "", err = ""; child.stdout.setEncoding("utf8").on("data", (d) => (out += d)); child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    for (const m of [{ id: 1, method: "server/discover", params: {} }, { id: 2, method: "initialize", params: { protocolVersion: "2025-06-18" } }, { method: "notifications/initialized" }, "깨진 줄", { id: "셋", method: "tools/list" }, { id: 4, method: "tools/call", params: { name: "list_sessions" } }]) child.stdin.write((typeof m === "string" ? m : JSON.stringify({ jsonrpc: "2.0", ...m })) + "\n");
    await until(() => out.split("\n").length > 4); const got = new Map(out.trimEnd().split("\n").map((l) => { const m = JSON.parse(l) as Any; expect(m.jsonrpc).toBe("2.0"); return [m.id, m]; })); expect(got.size).toBe(4);
    expect(got.get(1).error.code).toBe(-32601); expect(got.get(2).result.protocolVersion).toBe("2025-06-18"); expect(got.get("셋").result.tools).toEqual(TOOLS); expect(got.get(4).result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("loopscope start") }] }); child.stdin.end(); expect(await ended).toBe(0); expect(err).toBe("");
  });
  test("도구는 다섯이고 모두 읽기 전용이며, 어느 인자로도 프로젝트나 경로를 받지 않는다", () => {
    expect(TOOLS.map((t) => t.name)).toEqual(["list_sessions", "get_turn", "get_tool_stats", "get_token_usage", "detect_anomalies"]); for (const t of TOOLS) { expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false }); expect(t.inputSchema.additionalProperties).toBe(false); expect(Object.keys(t.inputSchema.properties).join()).not.toMatch(/project|path|folder|sql|file/); }
  });
  test("틀린 인자는 무엇을 고쳐야 하는지 알려 주고, 빈 값과 숫자로 된 문자열은 받아 준다", async () => {
    const L = await lab(), c = await L.start(), q = createQuery({ client: "claude", home: L.home, startDir: L.folder }), s = L.session("one"); for (const e of turnOf(2)) s.hook(e); await until(async () => (await ask(q, "list_sessions")).sessions?.[0]?.latest_turn?.outcome === "completed"); expect(c).toBeDefined();
    const bad: [string, unknown, RegExp][] = [["get_tool_stats", { days: 0 }, /1부터 400/], ["get_tool_stats", { days: "a" }, /1부터 400/], ["get_tool_stats", { days: 1.5 }, /1부터 400/], ["get_tool_stats", { client: "gpt" }, /claude, codex/], ["get_turn", {}, /지금 대화를 기록에서 찾지 못했습니다/], ["get_turn", { session: "S-1", turn: 9 }, /1부터 1까지/], ["get_turn", { session: "S-1", subagent: true }, /하위 에이전트/], ["get_turn", { session: "S-1", subagent: "x" }, /형식/], ["list_sessions", { cursor: "x" }, /next_cursor/], ["list_sessions", { session: "S-1", cursor: "99" }, /next_cursor/], ["list_sessions", [], /이름과 값/], ["list_sessions", { constructor: 1 }, /없는 인자/]];
    for (const [name, args, says] of bad) { const r = await call(q, name, args); expect([r.isError, r.count], JSON.stringify(args)).toEqual([true, 1]); expect(r.text).toMatch(says); }
    expect((await ask(q, "get_turn", { session: 1, turn: "1", subagent: "false", show: "", from: null })).totals.tool_calls).toBe(2); expect((await ask(q, "get_tool_stats", { days: "3" })).days).toBe(3); expect((await ask(q, "list_sessions", { days: 1 })).sessions).toHaveLength(1);
  });
});

describe("묻고 있는 대화", () => {
  const own = (id: string, more = {}) => ({ hook_event_name: "PreToolUse", tool_use_id: id, tool_name: "mcp__loopscope__get_turn", tool_input: {}, ...more });
  test.each([["claude", (id: string) => ({ "claudecode/toolUseId": id })], ["codex", (id: string) => ({ callId: id, threadId: "원본-스레드" })]] as const)("%s: 묻는 대화를 표시하고, 턴을 고르지 않으면 바로 앞의 턴을 보여 주며, 통계에는 세지 않는다", async (client, meta) => {
    const L = await lab(), c = await L.start(), q = createQuery({ client, home: L.home, startDir: L.folder }), a = L.session("먼저", client), b = L.session("지금", client);
    for (const e of turnOf(1)) a.hook(e); for (const e of turnOf(3)) b.hook({ ...e, prompt_id: "b1", turn_id: "b1" }); b.hook({ hook_event_name: "UserPromptSubmit", prompt: "방금 뭐가 실패했어?", prompt_id: "b2", turn_id: "b2" });
    await until(async () => (await ask(q, "list_sessions")).sessions?.length === 2); setTimeout(() => b.hook(own("묻는-호출", { prompt_id: "b2", turn_id: "b2" })), 120); // 훅의 기록이 질문보다 늦게 저장된다
    const list = await ask(q, "list_sessions", {}, meta("묻는-호출")), mine = list.sessions.find((s: Any) => s.this_conversation), before = await ask(q, "get_tool_stats"); expect(mine).toMatchObject({ current_turn: 2, turns: 2, tool_calls: 3, latest_turn: { turn: 2, outcome: "running", tool_calls: 0 } }); expect(list.sessions.filter((s: Any) => s.this_conversation)).toHaveLength(1);
    expect(await ask(q, "get_turn", { session: mine.session }, meta("묻는-호출"))).toMatchObject({ this_conversation: true, turn: 1, totals: { tool_calls: 3 } }); expect(await ask(q, "get_turn", { session: mine.session, turn: 2 }, meta("묻는-호출"))).toMatchObject({ turn: 2, is_current_turn: true, totals: { tool_calls: 0 } });
    expect(await ask(q, "get_turn", {}, meta("묻는-호출"))).toMatchObject({ session: mine.session, this_conversation: true, turn: 1, totals: { tool_calls: 3 } }); expect(await ask(q, "get_turn", { turn: 2 }, meta("묻는-호출"))).toMatchObject({ turn: 2, is_current_turn: true });
    const fresh = L.session("새로", client); fresh.hook({ hook_event_name: "UserPromptSubmit", prompt: "x", prompt_id: "f1", turn_id: "f1" }); fresh.hook(own("새-호출", { prompt_id: "f1", turn_id: "f1" })); expect(await call(q, "get_turn", {}, meta("새-호출"))).toMatchObject({ isError: true, text: expect.stringContaining("앞선 턴이 없습니다") });
    const other = list.sessions.find((s: Any) => !s.this_conversation); expect(await ask(q, "get_turn", { session: other.session }, meta("묻는-호출"))).toMatchObject({ turn: 1 }); expect((await ask(q, "list_sessions", { session: mine.session }, meta("묻는-호출")))).toMatchObject({ this_conversation: true, current_turn: 2, turns: [{ turn: 2 }, { turn: 1 }] });
    for (const none of [undefined, {}, meta(""), { callId: 7, "claudecode/toolUseId": null }]) expect((await ask(q, "list_sessions", {}, none)).sessions.some((s: Any) => s.this_conversation)).toBe(false); expect(await ask(q, "get_turn", { session: mine.session })).toMatchObject({ turn: 2 }); // 누가 묻는지 모르면 마지막 턴이다
    b.hook({ ...own("묻는-호출", { prompt_id: "b2", turn_id: "b2" }), hook_event_name: "PostToolUse", duration_ms: 5 }); await until(() => (c.store.db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'tool.finished' AND tool LIKE 'mcp__loopscope__%'").get() as Any).n === 1);
    const after = await ask(q, "get_tool_stats"); expect([after.total, after.tools]).toEqual([before.total, before.tools]); expect(after.total.calls).toBe(4);
    const text = [list, after].map((x) => JSON.stringify(x)).join(); for (const raw of ["먼저", "지금", "묻는-호출", "원본", "방금", "npm test", L.folder.split(/[\\/]/).at(-1)!]) expect(text.includes(raw), raw).toBe(false);
  });
  test("바쁜 PC에서 훅의 기록이 1초 넘게 늦어도 알아보고, 기록이 끝내 오지 않은 대화에서는 다음부터 짧게만 기다린다", async () => {
    const L = await lab(); await L.start(); const q = createQuery({ client: "claude", home: L.home, startDir: L.folder }), s = L.session("one"), timed = async (id: string) => { const from = performance.now(), { sessions } = await ask(q, "list_sessions", {}, { "claudecode/toolUseId": id }); return { found: sessions[0].this_conversation === true, ms: performance.now() - from }; };
    for (const e of turnOf(1)) s.hook(e); s.hook({ hook_event_name: "UserPromptSubmit", prompt: "x", prompt_id: "p2" }); await until(async () => (await ask(q, "list_sessions")).sessions[0]?.turns === 2);
    setTimeout(() => s.hook(own("늦은-호출", { prompt_id: "p2" })), 1_200); expect((await timed("늦은-호출")).found).toBe(true);
    const first = await timed("오지-않는-호출"), second = await timed("오지-않는-호출"); expect([first.found, second.found]).toEqual([false, false]); expect(first.ms).toBeGreaterThan(1_900); expect(second.ms).toBeLessThan(first.ms / 2);
    expect(await timed("늦은-호출")).toMatchObject({ found: true }); expect((await timed("다른-호출")).ms).toBeGreaterThan(1_900); // 한 번이라도 다시 오면 처음처럼 기다린다
  });
});

describe("기록이 온전하지 않을 때", () => {
  test("수집기가 꺼져 있거나 기록을 꺼 두었으면 알려 준다", async () => {
    const L = await lab(), q = createQuery({ client: "claude", home: L.home, startDir: L.folder }), later = createQuery({ client: "claude", home: L.home, startDir: L.folder, now: () => Date.now() + 60_000 }); expect(await call(q, "list_sessions")).toMatchObject({ isError: true, text: expect.stringContaining("loopscope start") });
    const c = await L.start(); expect(await ask(q, "list_sessions")).toMatchObject({ project: "alpha", sessions: [], notes: ["아직 기록이 없습니다."] }); expect((await ask(q, "list_sessions", { days: 2 })).notes).toEqual(["조건에 맞는 세션이 없습니다."]);
    const s = L.session("one"); for (const e of turnOf(1)) s.hook(e); await until(async () => (await ask(q, "list_sessions")).sessions[0]?.latest_turn?.outcome === "completed"); expect((await ask(q, "get_turn", { session: "S-1" })).web).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${L.config.port}/#/sessions/s_[0-9a-f]{16}/t_[0-9a-f]{16}$`)); expect(await ask(q, "list_sessions")).not.toHaveProperty("notes");
    writeConfig(L.home, { ...readConfig(L.home)!, paused_at: Date.now() }); expect((await ask(q, "list_sessions")).notes).toEqual([expect.stringContaining("기록을 꺼 두었습니다")]); writeConfig(L.home, L.config);
    await c.stop(); const off = await ask(later, "get_turn", { session: "S-1" }); expect(off.notes[0]).toMatch(/^수집기가 꺼져 있어 20\d\d-.* 이후의 기록이/); expect(off).not.toHaveProperty("web"); expect(off.totals.tool_calls).toBe(1); // 꺼져 있어도 저장한 것은 읽는다
  });
  test("저장소의 버전이 다르거나 깨졌으면 틀린 값 대신 까닭을 말하고, 경로를 내보내지 않는다", async () => {
    const L = await lab(), c = await L.start(), q = createQuery({ client: "claude", home: L.home, startDir: L.folder }); await c.stop();
    const db = new DatabaseSync(paths(L.home).db); db.exec("PRAGMA user_version = 99"); db.close(); expect(await call(q, "list_sessions")).toMatchObject({ isError: true, text: expect.stringContaining("버전이 바뀌어") });
    const broken = join(tempDir(), "home"); writeConfig(broken, L.config); mkdirSync(paths(broken).db); const r = await call(createQuery({ client: "claude", home: broken, startDir: L.folder }), "list_sessions"); expect(r).toMatchObject({ isError: true, text: expect.stringContaining("loopscope doctor") }); expect(r.text).not.toContain("loopscope-test");
  });
  test("답하고 나면 저장소를 붙잡고 있지 않고, 파일을 고치지 않는다", async () => {
    const L = await lab(), c = await L.start(), q = createQuery({ client: "claude", home: L.home, startDir: L.folder }), s = L.session("one"); for (const e of turnOf(2)) s.hook(e); await until(async () => (await ask(q, "list_sessions")).sessions[0]?.latest_turn?.outcome === "completed"); await c.stop();
    const before = readFileSync(paths(L.home).db); for (const [name, args] of [["list_sessions", {}], ["get_turn", { session: "S-1" }], ["get_tool_stats", {}], ["get_token_usage", { days: 60 }], ["detect_anomalies", {}]] as const) await ask(q, name, args); expect(readFileSync(paths(L.home).db).equals(before)).toBe(true); renameSync(paths(L.home).db, `${paths(L.home).db}.moved`);
  });
  test("수집기가 갑자기 죽어 본 파일에 합치지 못한 기록이 남아 있어도, 그 기록까지 읽고 아무 파일도 고치지 않는다", async () => {
    const L = await lab(); await L.start(); const q = createQuery({ client: "claude", home: L.home, startDir: L.folder }), s = L.session("one"); for (const e of turnOf(2)) s.hook(e); await until(async () => (await ask(q, "list_sessions")).sessions[0]?.latest_turn?.outcome === "completed");
    const left = join(tempDir(), "home"), files = [paths(left).db, `${paths(left).db}-wal`], read = () => files.map((f) => readFileSync(f).toString("base64")); writeConfig(left, L.config); for (const [i, f] of files.entries()) copyFileSync(paths(L.home).db + (i ? "-wal" : ""), f); const before = read(); expect(before[1]!.length).toBeGreaterThan(1000);
    expect((await ask(createQuery({ client: "claude", home: left, startDir: L.folder }), "get_turn", { session: "S-1" })).totals.tool_calls).toBe(2); expect(read().map((f, i) => f === before[i])).toEqual([true, true]); // 읽고 쓰기로 열었다면 닫을 때 합치면서 두 파일이 모두 바뀐다
  });
});
