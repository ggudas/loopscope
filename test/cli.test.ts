import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join, parse, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, test } from "vitest";
import { HEADER, VERSION, readConfig } from "../src/config.ts";
import { seed } from "../src/demo.ts";
import { VIEW_HEADER } from "../src/web.ts";
import { freePort, tempDir, until } from "./helpers.ts";

// 만들어진 dist/cli.js를 실제 명령처럼 실행한다. 사용자의 설정 폴더와 레지스트리 대신 임시 폴더와 시험용 키를 쓴다.
const CLI = resolve("dist/cli.js"), REG = `HKCU\\Software\\LoopScope-test-${process.pid}`, labs: Lab[] = [];
type Lab = ReturnType<typeof lab>;
// claude mcp add/remove 대역: LOOPSCOPE_CLAUDE를 node로 두면 지금 폴더의 mcp 파일이 실행된다
const FAKE = `const fs = require("fs"), f = process.env.CLAUDE_CONFIG_DIR + "/.claude.json", [cmd, , , name, , command, ...args] = process.argv.slice(2);
if (fs.existsSync("claude-fails") || fs.existsSync("claude-fails-" + name)) { console.error("고장"); process.exit(1); }
const c = JSON.parse(fs.readFileSync(f, "utf8")); c.mcpServers ??= {}; if (cmd === "add") c.mcpServers[name] = { type: "stdio", command, args, env: {} }; else delete c.mcpServers[name]; fs.writeFileSync(f, JSON.stringify(c));`;
const run = (file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => new Promise<{ code: number | null; out: string }>((ok) => { const c = spawn(file, args, { ...options, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 40_000 }); let out = ""; for (const x of [c.stdout, c.stderr]) x.setEncoding("utf8").on("data", (d) => { out += d; }); c.on("close", (code) => ok({ code, out })); });
function lab() {
  const root = tempDir(), at = (...p: string[]) => join(root, ...p), home = at("home");
  for (const d of ["claude", "codex", "alpha/.git", "alpha/src", "beta"]) mkdirSync(at(d), { recursive: true });
  writeFileSync(at("alpha", "src", "mcp"), FAKE); writeFileSync(at("claude", ".claude.json"), '{"userID":"x"}');
  const env: NodeJS.ProcessEnv = { ...process.env, LOOPSCOPE_HOME: home, CLAUDE_CONFIG_DIR: at("claude"), CODEX_HOME: at("codex"), LOOPSCOPE_CLAUDE: process.execPath, LOOPSCOPE_CODEX: at("없음.exe"), LOOPSCOPE_ECHOLOOP: resolve("test/fixtures/fake-echoloop.mjs"), FAKE_ECHOLOOP_OUT: at("sent.ndjson"), LOOPSCOPE_RUN_BASE: `${REG}\\${labs.length}` };
  for (const k of Object.keys(env)) if (/^(CLAUDECODE$|OTEL_|CLAUDE_CODE_|CODEX_(?!HOME$))/.test(k)) delete env[k];
  const cli = (...args: string[]) => run(process.execPath, [CLI, ...args], { cwd: at("alpha", "src"), env });
  const me = { root, at, home, env, cli, config: () => readConfig(home)!, read: (...p: string[]) => readFileSync(at(...p), "utf8"), write: (text: string, ...p: string[]) => writeFileSync(at(...p), text) };
  labs.push(me); return me;
}
afterAll(async () => { await Promise.all(labs.filter((l) => existsSync(join(l.home, "config.json"))).map((l) => l.cli("stop"))); if (process.platform === "win32") await run("reg.exe", ["delete", REG, "/f"]); });
const init = async () => { const l = lab(); expect((await l.cli("init", "--port", String(await freePort()))).code).toBe(0); return l; };

describe.concurrent("기록 대상", () => {
  test("설정이 없으면 init을 안내하고, init은 저장소의 뿌리를 등록한다", async () => {
    const l = lab(); expect(await l.cli("status")).toMatchObject({ code: 1, out: expect.stringContaining("loopscope init") }); expect(existsSync(l.home)).toBe(false);
    expect((await l.cli("init", "--port", String(await freePort()))).code).toBe(0); expect(l.config().projects).toMatchObject([{ alias: "alpha", root: l.at("alpha"), off_at: null, retention_days: 14 }]);
    expect((await l.cli("init")).code).toBe(0); expect(l.config().projects).toHaveLength(1);
  });
  test("켜고 끄기, 별칭, 보존 기간", async () => {
    const l = await init(); expect((await l.cli("on", l.at("beta"), "--alias", "둘째", "--days", "7")).code).toBe(0); expect(l.config().projects[1]).toMatchObject({ alias: "둘째", root: l.at("beta"), retention_days: 7 });
    await l.cli("off", "둘째"); expect(l.config().projects.map((p) => p.off_at !== null)).toEqual([false, true]); await l.cli("off"); expect(l.config().projects.map((p) => p.off_at !== null)).toEqual([true, true]);
    const [off, paused] = [l.config().projects[1]!.off_at, () => l.config().was_paused];
    await l.cli("on", l.at("beta")); expect(l.config().projects).toHaveLength(2); expect(l.config().projects[1]!.off_at).toBeNull(); expect(l.config().projects.map((p) => p.was_off)).toEqual([undefined, [off, expect.any(Number)]]); // 다시 켜면 꺼 두었던 구간을 남긴다
    await l.cli("off", "--all"); const at = l.config().paused_at; expect(at).toBeGreaterThan(0); expect(paused()).toBeUndefined(); await l.cli("on", "--all"); expect(l.config().paused_at).toBeNull(); expect(paused()).toEqual([at, expect.any(Number)]);
  });
  test("드라이브나 사용자 폴더 전체, 없는 폴더, 잘못된 값은 거절한다", async () => {
    const l = await init(), before = l.read("home", "config.json");
    for (const args of [["on", parse(l.root).root], ["on", homedir()], ["on", l.at("없는 폴더")], ["off", "없는 별칭"], ["on", l.at("beta"), "--days", "0"], ["delete", "없음", "--yes"], ["delete"], ["on", "--모름"], ["모르는명령"]]) expect((await l.cli(...args)).code, args.join(" ")).toBe(1);
    expect(l.read("home", "config.json")).toBe(before);
  });
});

describe.concurrent("구경하기", () => {
  test("설정이 없어도 가상 기록으로 화면을 띄우고, 끝내면 흔적을 지운다", async () => {
    const l = lab(), port = await freePort(), at = `http://127.0.0.1:${port}/v1/`; mkdirSync(l.at("temp")); l.env.TEMP = l.env.TMP = l.env.TMPDIR = l.at("temp");
    const c = spawn(process.execPath, [CLI, "demo", "--url", "--port", String(port)], { cwd: l.at("beta"), env: l.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 50_000 }), closed = new Promise<number | null>((ok) => c.on("close", ok)); let out = ""; for (const x of [c.stdout, c.stderr]) x.setEncoding("utf8").on("data", (d) => { out += d; });
    const codes = () => [...out.matchAll(/^http:\/\/127\.0\.0\.1:\d+\/#c=([\w-]+)$/gm)].map((m) => m[1]!); await until(() => codes().length === 1, 20_000);
    const { key } = await (await fetch(`${at}enter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: codes()[0] }) })).json() as { key: string }, get = async (path: string) => (await fetch(at + path, { headers: { [VIEW_HEADER]: key } })).json();
    expect((await get("connection")).projects.map((p: { alias: string }) => p.alias).sort()).toEqual(["docs-kit", "release-notes", "shop-api"]); await until(async () => (await get("sessions?limit=1")).items[0].latest?.outcome === "running", 10_000); // 진행 중인 세션이 하나 있다
    c.stdin.write("\n"); await until(() => codes().length === 2); expect(await l.cli("demo", "--url", "--port", String(port))).toMatchObject({ code: 1, out: expect.stringContaining("다른 프로그램이 쓰고 있습니다") }); expect((await get("sessions?limit=1")).items).toHaveLength(1); // 하나 더 띄우려다 먼저 띄운 것의 기록을 지우지 않는다
    c.stdin.write("q\n"); expect(await closed).toBe(0); expect(out).toContain("임시로 만든 기록은 지웠습니다"); expect(readdirSync(l.at("temp"))).toEqual([]); expect([existsSync(l.home), readdirSync(l.at("claude")), readdirSync(l.at("codex"))]).toEqual([false, [".claude.json"], []]);
  });
});

describe.concurrent("보고서", () => {
  test("기록이 없거나 모르는 별칭이면 까닭을 알린다", async () => {
    const l = await init(); expect(await l.cli("report")).toMatchObject({ code: 1, out: expect.stringContaining("아직 기록이 없습니다") }); expect(await l.cli("report", "없음")).toMatchObject({ code: 1, out: expect.stringContaining("등록하지 않은 별칭") }); expect((await l.cli("report", "--days", "0")).code).toBe(1);
  });
  test("수집기가 꺼져 있어도 저장한 것을 읽기만 하고, 별칭을 적으면 그 프로젝트만 보여 준다", async () => {
    const l = lab(); seed(l.home, { port: await freePort() }); const db = join(l.home, "loopscope.db"), before = [statSync(db).size, readdirSync(l.home).sort()], [all, one, today] = await Promise.all([l.cli("report", "--days", "14"), l.cli("report", "docs-kit"), l.cli("report", "shop-api", "--days", "1")]);
    expect(all.code).toBe(0); expect(all.out).toMatch(/^LoopScope 보고서: \d+월 \d+일~\d+월 \d+일 \(14일\)/); for (const part of ["내 요청", "추정 비용", "구독 청구액이 아닙니다", "shop-api", "release-notes", "gpt-6.3-astra", "실패가 많은 도구", "연속 실패: shop_api 서버 4번", "반복 호출 의심", "꺼져 있던 구간"]) expect(all.out, part).toContain(part);
    expect(one.out).toMatch(/^LoopScope docs-kit 보고서: .*\(7일\)/); expect(one.out).not.toMatch(/shop|release-notes/); expect(today.out).toMatch(/^LoopScope shop-api 보고서: \d+월 \d+일 \d\d:\d\d까지/); expect(today.out).not.toContain("docs-kit"); expect([statSync(db).size, readdirSync(l.home).sort().filter((f) => !/-(wal|shm)$/.test(f))]).toEqual(before);
    const old = new DatabaseSync(db); old.exec("PRAGMA user_version = 2"); old.close(); expect(await l.cli("report")).toMatchObject({ code: 1, out: expect.stringContaining("loopscope start") });
  });
});

describe.concurrent("휴대폰 알림", () => {
  const sent = (l: Lab) => existsSync(l.at("sent.ndjson")) ? l.read("sent.ndjson").trim().split("\n").map((x) => (JSON.parse(x) as { text: string }).text) : [];
  test("무엇이 어디로 가는지 먼저 알리고, 확인 메시지가 간 뒤에 켠다", async () => {
    const l = await init(); expect(await l.cli("alert")).toMatchObject({ code: 0, out: expect.stringContaining("꺼져 있습니다") });
    const look = await l.cli("alert", "on", "--dry-run", "--daily", "21:00"); expect(look).toMatchObject({ code: 0, out: expect.stringMatching(/이상 징후가 보일 때\r?\n\s+- 매일 21:00에 하루 보고[\s\S]*서버를 거칩니다[\s\S]*폴더 경로는 저장하지 않으므로/) }); expect(await l.cli("alert", "on")).toMatchObject({ code: 1, out: expect.stringContaining("--yes") }); expect(sent(l)).toEqual([]); expect(l.config().notify).toBeUndefined();
    const on = await l.cli("alert", "on", "--yes", "--done", "30분", "--tokens", "5,000만", "--daily", "9:05", "--weekly", "18:30"); expect(on).toMatchObject({ code: 0, out: expect.stringMatching(/메시지를 보냈습니다[\s\S]*알림을 켰습니다\. 꺼져 있던 수집기도 켰습니다/) }); expect(l.config().notify).toEqual({ on_at: expect.any(Number), echoloop: l.env.LOOPSCOPE_ECHOLOOP, findings: true, done: 30, tokens: 50_000_000, daily: "09:05", weekly: "18:30" });
    expect(sent(l)).toHaveLength(1); expect(sent(l)[0]).toMatch(/^\*\*LoopScope · 알림을 켰습니다\*\*\n- 이상 징후가 보일 때\n- 30분 넘게 걸린 작업이 끝났을 때\n- 오늘 토큰이 50,000,000개를 넘었을 때\n- 매일 09:05에 하루 보고\n- 월요일마다 18:30에 주간 보고\n\n.*답장해도 전달되지 않습니다/);
    expect((await l.cli("alert")).out).toMatch(/켜져 있습니다[\s\S]*- 월요일마다 18:30[\s\S]*아직 보낸 알림이 없습니다/); expect((await l.cli("status")).out).toMatch(/알림\s+켜짐, 아직 보낸 것 없음/); expect((await l.cli("doctor")).out).toMatch(/휴대폰 알림\r?\n\s+정상/);
    expect(await l.cli("alert", "on", "--yes", "--done", "off", "--tokens", "off", "--weekly", "off")).toMatchObject({ code: 0, out: expect.stringContaining("바꾼 대로") }); expect(l.config().notify).toMatchObject({ findings: true, done: null, tokens: null, daily: "09:05", weekly: null }); expect(sent(l)[1]).toContain("알림 설정을 바꿨습니다");
    await l.cli("alert", "off"); expect(l.config().notify).toMatchObject({ on_at: null, daily: "09:05" }); expect((await l.cli("status")).out).not.toMatch(/^알림/m); expect((await l.cli("alert", "off")).out).toContain("이미 꺼져"); await l.cli("alert", "on", "--yes"); expect(l.config().notify).toMatchObject({ on_at: expect.any(Number), daily: "09:05" }); await l.cli("stop"); expect((await l.cli("alert")).out).toContain("수집기가 꺼져 있어");
  });
  test("보내지 못하면 켜지 않고 까닭을 알린다. 시험 메시지는 설정을 바꾸지 않는다", async () => {
    const l = await init(); for (const how of ["fail", "dead"]) { l.env.FAKE_ECHOLOOP_HOW = how; expect(await l.cli("alert", "on", "--yes")).toMatchObject({ code: 1, out: expect.stringContaining("echoloop status") }); } expect(l.config().notify).toBeUndefined(); expect((await l.cli("alert", "test")).code).toBe(1);
    l.env.FAKE_ECHOLOOP_HOW = "quit"; expect(await l.cli("alert", "test")).toMatchObject({ code: 0, out: expect.stringContaining("알 수 없습니다") }); delete l.env.FAKE_ECHOLOOP_HOW; expect((await l.cli("alert", "test")).out).toContain("메시지를 보냈습니다"); expect(sent(l).at(-1)).toContain("시험 메시지입니다"); expect(l.config().notify).toBeUndefined();
    l.env.LOOPSCOPE_ECHOLOOP = l.at("없음.js"); expect(await l.cli("alert", "on", "--yes")).toMatchObject({ code: 1, out: expect.stringMatching(/EchoLoop을 찾지 못했습니다[\s\S]*echoloop setup/) }); for (const out of [await l.cli("alert", "test")]) expect(out.out).not.toMatch(/987654321/);
  });
  test("잘못 고르면 보내지 않고 쓰는 법을 알린다", async () => {
    const l = await init(); await Promise.all([["on", "--done", "0"], ["on", "--done", "3.5"], ["on", "--tokens", "많이"], ["on", "--tokens", "10"], ["on", "--daily", "25:00"], ["on", "--weekly", "월요일"], ["on", "--findings", "maybe"], ["on", "--findings", "off"], ["maybe"], ["--daily", "21:00"]].map(async (args) => { const r = await l.cli("alert", ...args, "--yes"); expect(r.code, args.join(" ")).toBe(1); expect(r.out.trim().split("\n"), args.join(" ")).toHaveLength(1); })); expect(sent(l)).toEqual([]); expect(l.config().notify).toBeUndefined();
  });
});

describe.concurrent("연결", () => {
  const settings = `{\n  "model": "opus",\n  "hooks": {\n    "Stop": [\n      { "hooks": [ { "type": "command", "command": "echo" } ] }\n    ]\n  }\n}\n`, hooks = '{\r\n    "hooks":  {\r\n\r\n              }\r\n}\r\n', toml = 'model = "gpt-6"\n\n[mcp_servers.echoloop]\ncommand = "node"\n';
  const prepared = async () => { const l = await init(); l.write(settings, "claude", "settings.json"); l.write(hooks, "codex", "hooks.json"); l.write(toml, "codex", "config.toml"); return l; };
  const snapshot = (l: Lab) => [l.read("claude", "settings.json"), l.read("codex", "hooks.json"), l.read("codex", "config.toml")], servers = (l: Lab) => JSON.parse(l.read("claude", ".claude.json")).mcpServers ?? {};
  test("확인 없이는 고치지 않고, 연결했다가 지우면 한 글자도 다르지 않다", async () => {
    const l = await prepared(); expect(await l.cli("connect", "--dry-run")).toMatchObject({ code: 0, out: expect.stringMatching(/기존 훅 1개는 그대로[\s\S]*그 대화의 AI 모델에 전달됩니다/) }); expect((await l.cli("connect")).code).toBe(1); expect(snapshot(l)).toEqual([settings, hooks, toml]);
    expect((await l.cli("connect", "--yes")).code).toBe(0); expect(Object.keys(servers(l))).toEqual(["loopscope_ingest", "loopscope"]); expect(readdirSync(l.at("claude"))).toContain("settings.json.loopscope-backup");
    expect((await l.cli("status")).out).toMatch(/꺼짐[\s\S]*Claude Code: 연결됨\r?\n[\s\S]*Codex: 연결됨\r?\n/); const once = snapshot(l); expect((await l.cli("connect", "--yes")).code).toBe(0); expect(snapshot(l)).toEqual(once);
    expect((await l.cli("disconnect", "--yes")).code).toBe(0); expect(snapshot(l)).toEqual([settings, hooks, toml]); expect(servers(l)).toEqual({}); expect([...readdirSync(l.at("claude")), ...readdirSync(l.at("codex")), ...readdirSync(l.home)].sort()).toEqual([".claude.json", "config.json", "config.toml", "hooks.json", "settings.json"]);
    expect((await l.cli("disconnect", "--yes")).out).toContain("연결돼 있지 않습니다");
  });
  test("기록만 연결할 수도 있고, 나중에 조회용 서버를 넣고 뺄 수 있다", async () => {
    const l = await prepared(), names = () => [Object.keys(servers(l)), [...l.read("codex", "config.toml").matchAll(/^\[mcp_servers\.(loop\w+)\]/gm)].map((m) => m[1])], both = ["loopscope_ingest", "loopscope"], says = async () => (await l.cli("doctor")).out;
    const only = await l.cli("connect", "--record-only", "--yes"); expect(only.code).toBe(0); expect(only.out).not.toContain("조회용"); expect(names()).toEqual([[both[0]], [both[0]]]); const record = snapshot(l); expect(await says()).toMatch(/수집용 서버, OTel 설정이 맞음[\s\S]*조회용 서버는 연결하지 않음[\s\S]*loopscope connect codex/);
    const install = JSON.parse(l.read("home", "install.json")); for (const c of ["claude", "codex"]) delete install[c].query; l.write(JSON.stringify(install), "home", "install.json"); l.write(record[2] + '\n[hooks.state]\n\n[hooks.state."x:stop:0:0"]\ntrusted_hash = "sha256:1"\n', "codex", "config.toml"); // 0.3.1로 연결하고 훅까지 승인한 상태
    expect((await l.cli("connect", "--yes")).out).toContain("방금 실패한 도구가 뭐야?"); expect(names()).toEqual([both, both]); expect(l.read("codex", "config.toml")).toContain('[hooks.state."x:stop:0:0"]\ntrusted_hash = "sha256:1"'); expect(l.read("codex", "hooks.json")).toBe(record[1]); expect(await says()).toContain("수집용 서버와 조회용 서버, OTel 설정이 맞음");
    expect((await l.cli("connect", "--record-only", "--yes")).out).toContain("조회용 서버 등록 삭제"); expect(names()).toEqual([[both[0]], [both[0]]]); expect((await l.cli("disconnect", "--yes")).code).toBe(0); expect(servers(l)).toEqual({}); expect(snapshot(l).slice(0, 2)).toEqual([settings, hooks]);
  });
  test("조회용 서버만 등록하지 못해도 처음 상태로 되돌린다", async () => { const l = await prepared(); l.write("", "alpha", "src", "claude-fails-loopscope"); expect(await l.cli("connect", "claude", "--yes")).toMatchObject({ code: 1, out: expect.stringContaining("조회용 서버를 등록하지 못했습니다") }); expect(servers(l)).toEqual({}); expect(snapshot(l)).toEqual([settings, hooks, toml]); expect(existsSync(l.at("home", "install.json"))).toBe(false); });
  test("없던 파일은 만들었다가 지울 때 없앤다", async () => { const l = await init(); expect((await l.cli("connect", "--yes")).code).toBe(0); expect(readdirSync(l.at("codex")).sort()).toEqual(["config.toml", "hooks.json"]); await l.cli("disconnect", "--yes"); expect(readdirSync(l.at("codex"))).toEqual([]); expect(readdirSync(l.at("claude"))).toEqual([".claude.json"]); });
  test("한쪽이라도 충돌하면 아무것도 고치지 않는다", async () => {
    const l = await prepared(), taken = toml + '\n[otel]\nexporter = { otlp-http = { endpoint = "https://corp.example", protocol = "json" } }\n'; l.write(taken, "codex", "config.toml");
    expect(await l.cli("connect", "--yes")).toMatchObject({ code: 1, out: expect.stringContaining("텔레메트리") }); expect(snapshot(l)).toEqual([settings, hooks, taken]); expect(servers(l)).toEqual({});
  });
  test("도중에 실패하면 앞에서 고친 파일을 되돌린다", async () => {
    const l = await prepared(); mkdirSync(l.at("codex", "hooks.json.loopscope-backup")); expect((await l.cli("connect", "codex", "--yes")).code).toBe(1); expect(snapshot(l)).toEqual([settings, hooks, toml]); expect(existsSync(l.at("home", "install.json"))).toBe(false);
    l.write("", "alpha", "src", "claude-fails"); expect(await l.cli("connect", "claude", "--yes")).toMatchObject({ code: 1, out: expect.stringContaining("고장") }); expect(snapshot(l)).toEqual([settings, hooks, toml]);
  });
  test("다시 연결하다 실패해도 앞서 연결한 상태가 남는다", async () => {
    const l = await prepared(); await l.cli("connect", "codex", "--yes"); const connected = snapshot(l), state = l.read("home", "install.json"); await l.cli("init", "--port", String(await freePort()));
    const backup = l.at("codex", "hooks.json.loopscope-backup"), kept = readFileSync(backup, "utf8"); rmSync(backup); mkdirSync(backup); expect((await l.cli("connect", "codex", "--yes")).code).toBe(1);
    expect(snapshot(l)).toEqual(connected); expect(l.read("home", "install.json")).toBe(state); expect(kept).toBe(hooks);
  });
  test("포트가 바뀌면 진단이 알려 준다", async () => { const l = await prepared(); await l.cli("connect", "--yes"); await l.cli("init", "--port", String(await freePort())); const r = await l.cli("doctor"); expect(r.code).toBe(1); expect(r.out).toMatch(/OTel 환경 변수가 없거나[\s\S]*loopscope connect claude[\s\S]*OTel 설정이 없거나/); });
  test("Node의 위치가 바뀌면 진단이 알려 주고, 다시 연결하면 고쳐진다", async () => {
    const l = await prepared(), files = [["claude", ".claude.json"], ["codex", "config.toml"]] as const, warned = async () => (await l.cli("doctor")).out.match(/위치가 바뀌었습니다/g)?.length ?? 0; await l.cli("connect", "--yes"); expect(await warned()).toBe(0);
    const connected = files.map((f) => l.read(...f)), here = JSON.stringify(process.execPath).slice(1, -1); for (const f of files) l.write(l.read(...f).replaceAll(here, `${here}-old`), ...f); expect(files.map((f) => l.read(...f))).not.toEqual(connected);
    expect(await warned()).toBe(2); expect((await l.cli("connect", "--yes")).code).toBe(0); expect(files.map((f) => l.read(...f))).toEqual(connected); expect(await warned()).toBe(0);
  });
  test("다른 도구로 내보내는 환경 변수가 있으면 멈춘다", async () => { const l = await prepared(); l.env.OTEL_LOGS_EXPORTER = "otlp"; expect(await l.cli("connect", "--yes")).toMatchObject({ code: 1, out: expect.stringContaining("OTEL_LOGS_EXPORTER") }); expect(snapshot(l)).toEqual([settings, hooks, toml]); });
});

describe.concurrent("수집기", () => {
  const ingest = (l: Lab) => { const c = l.config(); return fetch(`http://127.0.0.1:${c.port}/ingest`, { method: "POST", headers: { [HEADER]: c.key, "content-type": "application/json", connection: "close" }, body: JSON.stringify({ intake: "0".repeat(16), client: "claude", sessions: [], events: [{ id: `e_${"1".repeat(24)}`, project: c.projects[0]!.id, client: "claude", source: "hook", kind: "turn.started", at: Date.now(), session: `s_${"1".repeat(16)}`, turn: `t_${"1".repeat(16)}`, trigger: "user" }] }) }); };
  test("켜고, 상태를 보고, 켜진 채로 지우고, 끈다", async () => {
    const l = await init(); expect(await l.cli("start")).toMatchObject({ code: 0, out: expect.stringContaining("켜졌습니다") }); expect((await l.cli("start")).out).toContain("이미 켜져 있습니다"); expect((await ingest(l)).status).toBe(200);
    expect((await l.cli("status")).out).toMatch(/alpha\s+기록 중\s+1\s+0\s+0\s+방금/); expect((await l.cli("init", "--port", "50999")).out).toContain("loopscope stop");
    expect((await l.cli("delete", "alpha")).code).toBe(1); expect(await l.cli("delete", "alpha", "--yes")).toMatchObject({ code: 0, out: expect.stringContaining("이벤트 1건") }); expect(l.config().projects).toEqual([]);
    expect((await l.cli("stop")).out).toContain("껐습니다"); expect((await l.cli("stop")).out).toContain("켜져 있지 않습니다");
  });
  test("꺼져 있을 때도 지울 수 있다", async () => { const l = await init(); await l.cli("start"); await ingest(l); await l.cli("stop"); expect(await l.cli("delete", "alpha", "--yes")).toMatchObject({ code: 0, out: expect.stringContaining("이벤트 1건") }); expect((await l.cli("status")).out).toContain("꺼짐"); });
  test("화면을 열 때 수집기를 켜고, 한 번만 쓸 수 있는 주소를 브라우저에 넘긴다", async () => {
    const l = await init(), port = l.config().port, seen = l.at("seen"); // 브라우저 대역: 받은 주소를 파일에 적고 끝나는 node
    l.write(`const u = process.argv.find((a) => a.includes("#c=")); if (u) { require("fs").writeFileSync(${JSON.stringify(seen)}, u); process.exit(0); }`, "browser.cjs"); Object.assign(l.env, { LOOPSCOPE_BROWSER: process.execPath, NODE_OPTIONS: `--require ${JSON.stringify(l.at("browser.cjs"))}` });
    const opened = await l.cli("open"); expect(opened).toMatchObject({ code: 0, out: expect.stringContaining(`http://127.0.0.1:${port}`) }); expect(opened.out).toContain("수집기를 켰습니다"); expect(opened.out).not.toContain("#c="); await until(() => existsSync(seen) && l.read("seen").length > 0);
    const enter = (code: string) => fetch(`http://127.0.0.1:${port}/v1/enter`, { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify({ code }) }), code = l.read("seen").split("#c=")[1]!;
    const first = await enter(code); expect(first.status).toBe(200); expect(await first.json()).toEqual({ key: expect.stringMatching(/^[0-9a-f]{32}$/) }); expect((await enter(code)).status).toBe(403);
    const shown = await l.cli("open", "--url"); expect(shown.out).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/#c=[\\w-]{22}\\n`)); expect(shown.out).not.toContain("수집기를 켰습니다");
    l.env.LOOPSCOPE_BROWSER = l.at("없음.exe"); expect(await l.cli("open")).toMatchObject({ code: 1, out: expect.stringContaining("--url") });
  });
  test("켜져 있는 수집기가 다른 버전이면 바꿔 켠다", async () => {
    const l = await init(), old = createServer((q, r) => { r.setHeader("connection", "close"); r.end(JSON.stringify({ version: "0.1.0", pid: 1 })); if (q.url === "/v1/stop") { old.close(); } }); await new Promise<void>((ok) => old.listen(l.config().port, "127.0.0.1", ok));
    expect(await l.cli("start")).toMatchObject({ code: 0, out: expect.stringContaining("새 버전으로 다시 켰습니다") }); expect((await l.cli("start")).out).toContain("이미 켜져 있습니다"); expect(VERSION).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
  });
  test("꺼져 있던 시간을 상태와 진단이 똑같이 알린다", async () => {
    const l = await init(), gap = { started_at: 0, ended_at: 0, dropped: 0 }, fake = createServer((_, r) => { r.setHeader("connection", "close"); r.end(JSON.stringify({ version: VERSION, pid: 1, started_at: Date.now(), sessions_open: 0, held: 0, held_dropped: 0, projects: [], signals: [], latest: [], gaps: [gap] })); }); await new Promise<void>((ok) => fake.listen(l.config().port, "127.0.0.1", ok));
    const says = async (length: number, ago: number) => { gap.ended_at = Date.now() - ago; gap.started_at = gap.ended_at - length; return (await Promise.all([l.cli("status"), l.cli("doctor")])).map((r) => r.out); }, MIN = 60_000;
    const [now, nowWhy] = await says(14.6 * MIN, -MIN); expect(now).toContain("방금까지 14분"); expect(nowWhy).toContain("14분 동안 꺼져 있었습니다 (방금 다시 켜짐)");
    const [night, nightWhy] = await says(14 * 60 * MIN + 5 * MIN, 3.5 * 60 * MIN); expect(night).toContain("3시간 전까지 14시간 5분"); expect(nightWhy).toContain("14시간 5분 동안 꺼져 있었습니다 (3시간 전에 다시 켜짐)"); fake.close();
  });
  test("다른 프로그램이 포트를 쓰고 있으면 알려 준다", async () => {
    const l = await init(), other = createServer((_, r) => r.end("{}")); await new Promise<void>((ok) => other.listen(l.config().port, "127.0.0.1", ok));
    expect(await l.cli("start")).toMatchObject({ code: 1, out: expect.stringContaining("다른 프로그램이 쓰고 있습니다") }); other.close();
  });
});

describe.runIf(process.platform === "win32").concurrent("로그인할 때 자동 실행", () => {
  const at = (l: Lab, key: string) => [`${l.env.LOOPSCOPE_RUN_BASE}\\${key}`, "/v", "LoopScope"], registered = async (l: Lab) => { const r = await run("reg.exe", ["query", ...at(l, "Run")]); return r.code === 0 ? r.out : null; };
  const register = (l: Lab, command: string) => run("reg.exe", ["add", ...at(l, "Run"), "/d", command, "/f"]), mark = (l: Lab, hex: string) => run("reg.exe", ["add", ...at(l, "Explorer\\StartupApproved\\Run"), "/t", "REG_BINARY", "/d", hex.padEnd(24, "0"), "/f"]);
  test("고를 때만 등록하고, 앱 안에서는 거절한다", async () => {
    const l = await init(); expect(await registered(l)).toBeNull(); l.env.CLAUDECODE = "1"; expect((await l.cli("autostart", "on")).code).toBe(1); delete l.env.CLAUDECODE; const on = await l.cli("autostart", "on");
    if (on.code === 0) { expect(await registered(l)).toMatch(/conhost\.exe --headless ".*node\.exe" ".*cli\.js" start --home/); expect((await l.cli("status")).out).toContain("로그인할 때 자동 실행"); } else { expect(on.out).toContain("260자"); await register(l, "x"); } // 임시 폴더 경로가 길면 등록할 수 없다
    expect((await l.cli("autostart", "off")).code).toBe(0); expect(await registered(l)).toBeNull(); expect((await l.cli("autostart", "off")).code).toBe(0);
  });
  test("옛 위치를 가리키면 진단이 알려 주고, 다시 연결할 때 함께 고친다", async () => {
    const l = await init(), old = "C:\\old\\node.exe", command = (home: string) => `conhost.exe --headless "${old}" "C:\\old\\cli.js" start --home "${home}"`; await register(l, command(l.home)); expect((await l.cli("doctor")).out).toContain("자동 실행이 옛 위치를 가리킵니다");
    l.env.CLAUDECODE = "1"; expect(await l.cli("connect", "--yes")).toMatchObject({ code: 0, out: expect.stringContaining("일반 터미널에서 loopscope autostart on") }); expect(await registered(l)).toContain(old); delete l.env.CLAUDECODE;
    const r = await l.cli("connect", "--yes"); if (r.code === 0) { expect(r.out).toContain("자동 실행도 지금 위치로 고쳤습니다"); expect(await registered(l)).toContain(process.execPath); } else expect(r.out).toContain("260자");
  });
  test("다른 저장 폴더의 등록은 건드리지 않는다", async () => { const l = await init(), other = 'conhost.exe --headless "C:\\old\\node.exe" "C:\\old\\cli.js" start --home "C:\\other"'; await register(l, other); const r = await l.cli("connect", "--yes"); expect(r.code).toBe(0); expect(r.out).not.toContain("자동 실행"); expect(await registered(l)).toContain(other); });
  test("Windows 시작프로그램에서 꺼 두면 켜져 있다고 말하지 않는다", async () => {
    const l = await init(), says = async (...commands: string[]) => (await Promise.all(commands.map((c) => l.cli(c)))).map((r) => r.out); await register(l, "x"); await mark(l, "03000000A0B1C2D3");
    const [status, doctor] = await says("status", "doctor"); expect(status).toContain("시작프로그램에서 꺼 둠"); expect(status).not.toContain("로그인할 때 자동 실행"); expect(doctor).toContain("시작프로그램에서 꺼져 있습니다");
    await mark(l, "02"); expect((await says("status"))[0]).toContain("로그인할 때 자동 실행");
  });
});
