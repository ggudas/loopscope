// 시험용 사용자 폴더 하나. 실제 제품을 모의 모델에 붙이고, 배포할 loopscope 명령으로 연결한다. 사용자의 설정 폴더는 쓰지 않는다.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { approve } from "./approve.mjs";
import { ANSWER, BIN, RAW, cleanEnv, ended, listen, sleep, until } from "./common.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { startMockOpenAI } from "./mock-openai.mjs";
import { createHttpMcp } from "./probe-mcp.mjs";
import { createFilter } from "../../../dist/filter.js";
import { HEADER, readConfig } from "../../../dist/config.js";
import { VIEW_HEADER, viewKey } from "../../../dist/web.js";

const LIB = dirname(fileURLToPath(import.meta.url)), CLI = resolve(LIB, "../../../dist/cli.js"), q = JSON.stringify;
// 운영체제가 나눠 주는 임시 포트(49152~)는 확인하고 나서 쓰기 전에 다른 프로그램이 가져가기도 한다. 그 아래에서 고른다. 실제 수집기의 47600도 피한다.
export const freePort = async () => { for (;;) { const p = 20_000 + Math.floor(Math.random() * 27_000), s = createServer(); if (await new Promise((ok) => { s.once("error", () => ok(false)).listen(p, "127.0.0.1", () => s.close(() => ok(true))); })) return p; } };

// projects: 등록할 폴더 이름. hooks: 사용자가 원래 쓰던 Claude 훅
export async function createLab(bin, name, plan, { projects = ["alpha"], hooks, onRequest = () => {}, folders = [] } = {}) {
  const claude = bin.startsWith("claude"), client = claude ? "claude" : "codex", root = join(RAW, name, bin), product = join(root, "product"), home = join(root, "loopscope"), at = (...p) => join(root, ...p);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  for (const d of [product, at("alpha"), ...projects.map((p) => at(p)), ...folders.map((p) => at(p))]) mkdirSync(d, { recursive: true });
  const mock = await (claude ? startMockAnthropic : startMockOpenAI)(typeof plan === "function" ? plan(root) : plan, onRequest), web = createHttpMcp(() => {}), webPort = await listen(web);
  const node = process.execPath, probe = [join(LIB, "probe-mcp.mjs"), root, home];
  if (claude) {
    writeFileSync(join(product, "settings.json"), JSON.stringify({ ...(hooks && { hooks }), env: { MCP_TOOL_TIMEOUT: "2000" } }, null, 2) + "\n");
    writeFileSync(join(product, ".claude.json"), q({ mcpServers: { probe: { type: "stdio", command: node, args: probe }, probehttp: { type: "http", url: `http://127.0.0.1:${webPort}/mcp` } } }));
  } else writeFileSync(join(product, "config.toml"), `model = "gpt-6.3-astra"\nmodel_provider = "mock"\ncheck_for_update_on_startup = false\n\n[model_providers.mock]\nname = "mock"\nbase_url = "http://127.0.0.1:${mock.port}/v1"\nwire_api = "responses"\nenv_key = "MOCK_KEY"\n\n[analytics]\nenabled = false\n\n[feedback]\nenabled = false\n\n[windows]\nsandbox = "unelevated"\n\n${[root, ...projects.map((p) => at(p)), ...folders.map((p) => at(p))].map((p) => `[projects.${q(p)}]\ntrust_level = "trusted"\n\n`).join("")}[mcp_servers.probe]\ncommand = ${q(node)}\nargs = ${q(probe)}\ntool_timeout_sec = 2\n\n[mcp_servers.probehttp]\nurl = "http://127.0.0.1:${webPort}/mcp"\n`);
  const quiet = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" }, productEnv = claude ? { CLAUDE_CONFIG_DIR: product, ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: "mock-key-not-real", ...quiet } : { CODEX_HOME: product, MOCK_KEY: "mock-key-not-real" };
  const cliEnv = cleanEnv({ LOOPSCOPE_HOME: home, CLAUDE_CONFIG_DIR: claude ? product : at("none"), CODEX_HOME: claude ? at("none") : product, LOOPSCOPE_CLAUDE: BIN[claude ? bin : "claude-cli"], LOOPSCOPE_CODEX: BIN[claude ? "codex-cli" : bin], LOOPSCOPE_RUN_BASE: "HKCU\\Software\\LoopScope-none", LOOPSCOPE_ECHOLOOP: join(LIB, "../../fixtures/fake-echoloop.mjs"), ...quiet });
  const files = claude ? ["settings.json"] : ["config.toml", "hooks.json"], snapshot = () => Object.fromEntries(files.map((f) => [f, existsSync(join(product, f)) ? readFileSync(join(product, f), "utf8") : null])), before = snapshot();

  const cli = (...args) => new Promise((ok) => { const c = spawn(node, [CLI, ...args], { cwd: at("alpha"), env: cliEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); let out = ""; for (const s of [c.stdout, c.stderr]) s.setEncoding("utf8").on("data", (d) => (out += d)); c.on("close", (code) => ok({ code, out })); });
  const must = async (...args) => { const r = await cli(...args); if (r.code !== 0) throw new Error(`loopscope ${args.join(" ")} → ${r.code}\n${r.out}`); return r.out; };
  const config = () => readConfig(home), id = (kind, raw) => createFilter({ secret: Buffer.from(config().secret, "hex") }).id(kind, raw);
  const status = async () => { try { const r = await fetch(`http://127.0.0.1:${config().port}/v1/status`, { headers: { [HEADER]: config().key } }); return r.ok ? await r.json() : null; } catch { return null; } };
  const query = (sql, ...args) => { const db = new DatabaseSync(join(home, "loopscope.db"), { readOnly: true, timeout: 5000 }); try { return db.prepare(sql).all(...args); } finally { db.close(); } };

  // 설치: init → connect → start. Codex는 사용자가 /hooks에서 하는 승인까지 대신한다.
  async function install() {
    const alias = (p) => ["--alias", p.replace("CANARY-PATH-", "")]; // 별칭은 저장하는 값이므로 표식을 뺀다
    await must("init", at(projects[0]), ...alias(projects[0]), "--port", String(await freePort())); for (const p of projects.slice(1)) await must("on", at(p), ...alias(p));
    await must("connect", client, "--yes"); if (!claude) await approve(BIN[bin], product, at(projects[0])); await must("start");
  }
  // 세션 하나를 끝까지 돌린다
  async function run(where, scenario, { args = [], label = `${where}-${scenario}`.replaceAll("/", "_"), extra = {}, onSpawn } = {}) {
    const cwd = at(where), prompt = `[[scenario:${scenario}]] CANARY-PROMPT`;
    const argv = claude ? ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", "claude-haiku-5-5", "--no-session-persistence", "--allowedTools", "Bash Read Write Agent mcp__probe mcp__probehttp mcp__loopscope", ...args] : ["exec", "--json", "--skip-git-repo-check", "-s", "read-only", "-C", cwd, ...args, prompt];
    const started = Date.now(), c = spawn(BIN[bin], argv, { cwd, env: cleanEnv({ ...productEnv, ...extra }), stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); let out = "", err = "", late; onSpawn?.(c);
    c.stderr.on("data", (d) => (err += d)); c.stdout.on("data", (d) => { out += d; if (!late && /"type":"turn\.completed"/.test(out)) late = setTimeout(() => c.kill(), 4000); }); // Codex는 훅이 없어도 종료에 수십 초가 걸릴 때가 있다
    const guard = setTimeout(() => c.kill(), ANSWER); await ended(c); clearTimeout(guard); clearTimeout(late); mkdirSync(at("logs"), { recursive: true }); writeFileSync(at("logs", `${label}.jsonl`), out); writeFileSync(at("logs", `${label}.err`), err);
    const lines = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)); return { lines, out, err, started, session: claude ? lines.find((m) => m.session_id)?.session_id : lines.find((m) => m.type === "thread.started")?.thread_id };
  }
  // Claude를 표준 입력으로 대화하는 세션으로 연다. 데스크톱 앱이 쓰는 방식과 같다.
  function chat({ args = [], extra = {}, where = projects[0] } = {}) {
    const c = spawn(BIN[bin], ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio", "--model", "claude-haiku-5-5", "--no-session-persistence", ...args], { cwd: at(where), env: cleanEnv({ ...productEnv, ...extra }), stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); let out = "", err = "", asked = 0; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
    return { control: (request) => c.stdin.write(q({ type: "control_request", request_id: `c${++asked}`, request }) + "\n"), say: (scenario) => c.stdin.write(q({ type: "user", message: { role: "user", content: [{ type: "text", text: `[[scenario:${scenario}]] CANARY-PROMPT` }] }, parent_tool_use_id: null }) + "\n"), lines: () => out.split("\n").filter((x) => x.startsWith("{")).flatMap((x) => { try { return [JSON.parse(x)]; } catch { return []; } }), errors: () => err, async end() { c.stdin.end(); const guard = setTimeout(() => c.kill(), 8000); await ended(c); clearTimeout(guard); } };
  }
  // Codex를 앱이 쓰는 방식으로 켠다. 앱은 app-server 프로세스 하나로 여러 대화를 열고, 그 프로세스는 앱을 끌 때까지 산다.
  async function codexApp(name = "Codex Desktop") {
    const c = spawn(BIN[bin], ["app-server"], { cwd: at(projects[0]), env: cleanEnv(productEnv), stdio: ["pipe", "pipe", "ignore"], windowsHide: true }), waits = new Map(), notes = []; let id = 0;
    createInterface({ input: c.stdout }).on("line", (l) => { let m; try { m = JSON.parse(l); } catch { return; } if (m.id !== undefined && !m.method) waits.get(m.id)?.(m); else notes.push(m); });
    const call = (method, params) => new Promise((ok, no) => { waits.set(++id, (m) => m.error ? no(new Error(`${method}: ${q(m.error)}`)) : ok(m.result)); c.stdin.write(q({ id, method, params }) + "\n"); });
    await call("initialize", { clientInfo: { name, title: name, version: "0.0.1" }, capabilities: { experimentalApi: true } }); c.stdin.write('{"method":"initialized"}\n');
    return {
      async ask(scenario, { where = projects[0], session, work, start, settings } = {}) { // session을 주면 그 대화를 이어 가고, work를 주면 작업 폴더만 바꾼다. start는 턴을 여는 값을, settings는 그 대화의 설정을 바꾼다
        session ??= (await call("thread/start", { cwd: at(where), approvalPolicy: "never", sandbox: "read-only", ...(settings && { config: settings }) })).thread.id; const from = notes.length; await call("turn/start", { threadId: session, ...(work && { cwd: at(work) }), input: [{ type: "text", text: `[[scenario:${scenario}]] CANARY-PROMPT` }], ...start });
        const done = await until(() => notes.slice(from).find((m) => m.method === "turn/completed" && m.params.threadId === session), ANSWER); return { session, status: done?.params.turn.status ?? "끝나지 않음" };
      },
      async end() { c.stdin.end(); const guard = setTimeout(() => c.kill(), 5000); await ended(c); clearTimeout(guard); },
    };
  }
  // Codex 0.180.0-alpha는 아직 뜨는 중인 MCP 서버를 그 턴에서 뺀다. 그러면 정해 둔 도구 호출을 재생할 수 없어 다시 돌린다.
  let retried = 0; const ready = async (...a) => { for (let i = 0; ; i++) { const r = await run(...a); if (i === 2 || !/unsupported call: mcp__/.test(r.err)) return r; retried++; } };
  const settled = () => until(async () => { const s = await status(); return s && s.sessions_open === 0 && s.held === 0 && readdirSync(join(home, "outbox")).length === 0; }, 8_000);
  // 저장 폴더의 모든 파일에서 찾는다. 설정과 설치 기록에는 폴더 경로가 있는 것이 정상이라 뺀다.
  const load = (file) => { for (let i = 0; ; i++) try { return readFileSync(file); } catch (e) { if (e.code !== "EBUSY" || i === 50) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } }; // 수집기가 쓰는 순간에는 Windows가 저장소 파일을 읽지 못하게 막는다
  const leaks = (needles) => { const all = readdirSync(home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !/^(config|install)\.json$/.test(e.name)).map((e) => load(join(e.parentPath, e.name)).toString("latin1").toLowerCase()).join("\n"); return find(all, needles); };
  const find = (all, needles) => needles.map((n) => [n, all.split(Buffer.from(String(n).toLowerCase(), "utf8").toString("latin1")).length - 1]).filter(([, n]) => n);
  // 화면이 받을 수 있는 응답을 모두 읽어서 찾는다. 화면에는 설정에 적힌 폴더 경로도 나오면 안 된다.
  async function exposed(needles) {
    const { port, secret } = config(), headers = { [VIEW_HEADER]: viewKey(secret) }, seen = [], calls = new Set(); let before = "", turns = 0;
    const read = async (path) => { const r = await fetch(`http://127.0.0.1:${port}/v1/${path}`, { headers }), t = await r.text(); if (!r.ok) throw new Error(`${path} → ${r.status}`); seen.push(t); return JSON.parse(t); };
    do {
      const page = await read(`sessions?limit=200${before && `&before=${before}`}`); before = page.next;
      for (const s of page.items) for (const t of (await read(`sessions/${s.id}`)).turns) { turns++; for (let offset = 0, total = 1; offset < total; offset += 500) { const d = await read(`sessions/${s.id}/turns/${t.id}?limit=500&offset=${offset}`); ({ total } = d); for (const c of d.calls) calls.add(c.id); } }
    } while (before);
    for (const days of [1, 90]) await read(`tools?days=${days}`); await read("connection"); return { hits: find(Buffer.from(seen.join("\n").toLowerCase(), "utf8").toString("latin1"), needles), calls: calls.size, turns, responses: seen.length };
  }
  async function close({ keep = false } = {}) { if (existsSync(join(home, "config.json"))) await cli("stop"); mock.close(); web.close(); web.closeAllConnections(); await sleep(200); if (!keep && !process.argv.includes("--keep")) try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 아직 쓰는 중이면 다음 실행에서 지운다 */ } }
  return { bin, client, claude, root, at, home, product, before, snapshot, cli, must, config, id, status, query, install, run, chat, codexApp, ready, settled, leaks, exposed, close, mock, get retried() { return retried; } };
}
export const report = (bin) => { const lines = [`\n■ ${bin}`]; let failed = 0; return { check: (label, ok, detail = "") => { failed += !ok; lines.push(`  ${ok ? "통과" : "실패"}  ${label}${detail ? `: ${detail}` : ""}`); }, note: (t) => lines.push(`  참고  ${t}`), print: () => { console.log(lines.join("\n")); return failed; } }; };
export const verdict = (failed) => { console.log(`\n판정: ${failed ? `실패 ${failed}건` : "모두 통과"}`); process.exit(failed ? 1 : 0); };
