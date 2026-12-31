// EchoLoop 연동: 이 PC에 설치된 진짜 EchoLoop의 코드로 알림을 보내고, 그동안 EchoLoop의 메시지 전달과 답장이 그대로 동작하는지 본다.
// 사용자의 EchoLoop 설정과 토큰은 읽지 않는다. 임시 사용자 폴더에 가짜 토큰을 두고, 텔레그램 대신 시험 서버로 보낸다.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { addProject, createConfig, readConfig, writeConfig } from "../../dist/config.js";
import { createFilter } from "../../dist/filter.js";
import { RAW, cleanEnv, sleep, until } from "./lib/common.mjs";
import { startFakeTelegram } from "./lib/fake-telegram.mjs";
import { freePort, report, verdict } from "./lib/lab.mjs";

const DIR = [join(dirname(process.execPath), "node_modules"), join(dirname(process.execPath), "../lib/node_modules"), join(process.env.APPDATA ?? "", "npm/node_modules")].map((r) => join(r, "echoloop-mcp")).find((d) => existsSync(join(d, "dist/index.js")));
if (!DIR) { console.log("EchoLoop이 설치돼 있지 않아 건너뜀"); process.exit(0); }
const { check, note, print } = report("echoloop"), root = join(RAW, "echoloop"), user = join(root, "user"), home = join(root, "loopscope"), folder = join(root, "alpha"), TOKEN = "123456:FAKE-token-for-test", CHAT = 5550001;
rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); for (const d of [join(user, ".echoloop"), folder]) mkdirSync(d, { recursive: true });
const settings = JSON.stringify({ telegram: { token: TOKEN, chatId: String(CHAT) }, projects: { [folder.toLowerCase()]: true } }); writeFileSync(join(user, ".echoloop/config.json"), settings);
const T = await startFakeTelegram(TOKEN, CHAT), preload = pathToFileURL(join(import.meta.dirname, "lib/fake-telegram.mjs")).href, entry = join(DIR, "dist/index.js");
const env = Object.fromEntries(Object.entries(cleanEnv({ USERPROFILE: user, HOME: user, FAKE_TELEGRAM: T.url, NODE_OPTIONS: `--import=${preload}`, LOOPSCOPE_HOME: home, LOOPSCOPE_ECHOLOOP: entry })).filter(([k]) => !/^(TELEGRAM|DISCORD|ECHOLOOP)_/i.test(k)));

// 사용자가 쓰는 EchoLoop: 에이전트가 띄운 MCP 서버. ask가 휴대폰의 답장을 기다린다
function echoloop() {
  const c = spawn(process.execPath, [entry], { cwd: folder, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true }), waits = new Map(); let id = 0;
  createInterface({ input: c.stdout }).on("line", (l) => { const m = JSON.parse(l); waits.get(m.id)?.(m.result); });
  const call = (method, params) => new Promise((ok) => { waits.set(++id, ok); c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  return { async start() { await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent", version: "1" } }); c.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); return this; }, tool: (name, args) => call("tools/call", { name, arguments: args }).then((r) => r.content[0].text), end: () => c.stdin.end() };
}
// Codex의 답장: 알림에 대화 ID를 달아 보내고, 답장을 받으면 그 대화로 넘긴다. EchoLoop의 채널을 그대로 쓴다
const thread = join(root, "thread.mjs"); writeFileSync(thread, `const { TelegramChannel } = await import(${JSON.stringify(pathToFileURL(join(DIR, "dist/channels/telegram.js")).href)}); const c = new TelegramChannel(${JSON.stringify(TOKEN)}, ${JSON.stringify(String(CHAT))}); const [how] = process.argv.slice(2);
if (how === "send") await c.sendToThread("Codex가 일을 마쳤습니다", "thread-1"); else { for (let i = 0; i < 20; i++) { const list = await c.receiveThreadReplies(); if (list.length) { console.log(JSON.stringify(list)); for (const r of list) await c.acknowledgeThreadReply(r.updateId); break; } } }`);
const run = (args) => new Promise((ok) => { const c = spawn(process.execPath, args, { cwd: folder, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); let out = ""; for (const s of [c.stdout, c.stderr]) s.setEncoding("utf8").on("data", (d) => (out += d)); c.on("close", (code) => ok({ code, out })); });
const cli = (...args) => run([join(import.meta.dirname, "../../dist/cli.js"), ...args]), state = () => { const d = join(user, ".echoloop/telegram"); return existsSync(d) ? readFileSync(join(d, readdirSync(d)[0], "state.json"), "utf8") : null; };

let failed = 1;
try {
  const config = createConfig(await freePort()), project = addProject(config, folder, "alpha"); writeConfig(home, config); const id = createFilter({ secret: Buffer.from(config.secret, "hex") }).id;
  const on = await cli("alert", "on", "--yes", "--daily", "00:01"); check("켜면 확인 메시지가 진짜 EchoLoop을 거쳐 간다", on.code === 0 && T.sent.length === 1 && /^LoopScope · 알림을 켰습니다/.test(T.sent[0].text), JSON.stringify(T.sent[0]?.text?.slice(0, 40)));
  check("휴대폰에 마크다운 기호가 보이지 않음", !/\*\*|^- /m.test(T.sent[0]?.text ?? "**") && /• 이상 징후가 보일 때/.test(T.sent[0].text)); check("EchoLoop의 상태 파일을 만들지 않음", state() === null);
  if (readConfig(home)?.notify?.on_at == null) throw new Error(on.out);

  // 에이전트 하나가 답장을 기다리고, Codex 대화에도 알림이 하나 가 있는 동안 LoopScope가 알림을 보낸다
  const agent = await echoloop().start(), other = await echoloop().start(), asked = agent.tool("ask", { message: "어느 쪽으로 할까요?", timeout_seconds: 60 }); await until(() => T.sent.some((m) => m.text.includes("어느 쪽"))); await run([thread, "send"]); const [question, codex] = ["어느 쪽", "Codex가"].map((t) => T.sent.find((m) => m.text.includes(t)));
  const before = JSON.parse(state()), polls = () => T.calls.getUpdates ?? 0;
  const events = [], push = (kind, more) => events.push({ id: `e_${(events.length + 1).toString(16).padStart(24, "0")}`, project: project.id, client: "claude", source: "hook", kind, at: Date.now() - 900 + events.length * 100, session: id("s", "세션"), turn: id("t", "턴"), ...more }); push("turn.started", { trigger: "user" });
  for (let i = 0; i < 3; i++) { push("tool.started", { call: id("c", `k${i}`), tool: "mcp__docs__find" }); push("tool.finished", { call: id("c", `k${i}`), tool: "mcp__docs__find", outcome: "error", error_type: "mcp_error", evidence: "PostToolUseFailure" }); }
  await fetch(`http://127.0.0.1:${config.port}/ingest`, { method: "POST", headers: { "content-type": "application/json", "x-loopscope-key": config.key }, body: JSON.stringify({ intake: "00000000000000aa", client: "claude", sessions: [id("s", "세션")], events }) });
  const alarm = await until(() => T.sent.find((m) => m.text.includes("연속 실패")), 40_000); check("이상 징후가 1분 안에 한 번 간다", !!alarm && T.sent.filter((m) => m.text.includes("연속 실패")).length === 1 && alarm.text === "LoopScope · 이상 징후\n\n• 연속 실패: docs 서버 3번\nalpha S-1 · 턴 1 (Claude Code)", JSON.stringify(alarm?.text)); if (!alarm) throw new Error("알림이 오지 않음");
  const now = JSON.parse(state()); check("답장을 기다리는 상태와 대화 연결을 바꾸지 않음", JSON.stringify([now.pending, now.routes, now.inbox]) === JSON.stringify([before.pending, before.routes, before.inbox]) && Object.keys(now.pending).length === 1, `기다리는 질문 ${Object.keys(now.pending).length}개`);

  T.reply(alarm, "이 알림에 답장"); await sleep(1500); T.reply(codex, "Codex에게 시킬 일"); T.reply(question, "왼쪽으로"); check("LoopScope 알림에 답장해도 기다리던 질문의 답으로 가지 않음", await Promise.race([asked, sleep(20_000)]) === "왼쪽으로");
  const inbox = await run([thread, "receive"]); check("Codex 대화의 답장이 그 대화로만 감", JSON.stringify(JSON.parse(inbox.out || "[]").map((r) => [r.threadId, r.text])) === '[["thread-1","Codex에게 시킬 일"]]', inbox.out.trim());
  const next = other.tool("ask", { message: "다음 질문", timeout_seconds: 60 }), q2 = await until(() => T.sent.find((m) => m.text.includes("다음 질문"))); const test = cli("alert", "test"); T.reply(q2, "둘째 답"); check("시험 메시지를 보내는 동안에도 다른 세션이 답장을 받음", await Promise.race([next, sleep(20_000)]) === "둘째 답" && (await test).code === 0); check("여러 메시지가 섞여도 EchoLoop이 남긴 기다림이 없음", Object.keys(JSON.parse(state()).pending).length === 0, `getUpdates ${polls()}회`);
  agent.end(); other.end();

  T.fail("Internal Server Error"); const bad = await cli("alert", "test"); check("텔레그램이 받지 않으면 까닭을 알리고 끝난다", bad.code === 1 && /echoloop status/.test(bad.out)); T.fail(null);
  const all = readdirSync(home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name)).toString("latin1")).join("\n") + on.out + bad.out; check("LoopScope의 파일과 출력에 토큰과 채팅 ID가 없음", !all.includes(TOKEN) && !all.includes(String(CHAT))); check("EchoLoop의 설정이 그대로임", readFileSync(join(user, ".echoloop/config.json"), "utf8") === settings);
  await cli("alert", "off"); const n = T.sent.length; await sleep(1000); check("끄면 더 보내지 않음", T.sent.length === n); note(`텔레그램 호출 ${JSON.stringify(T.calls)}`);
} catch (e) { check("끝까지 진행", false, String(e?.stack ?? e).slice(0, 600)); }
finally { await cli("stop"); T.close(); failed = print(); if (!process.argv.includes("--keep")) try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 아직 쓰는 중이면 다음 실행에서 지운다 */ } }
verdict(failed);
