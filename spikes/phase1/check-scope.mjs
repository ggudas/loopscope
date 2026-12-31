// 수집 범위 시험. 사용법: node check-scope.mjs [claude-cli|claude-desktop|codex-cli|codex-desktop ...]
// 한 저장소에 프로젝트 설정 훅과 사용자 설정 훅을 함께 두고, 네 폴더에서 세션을 시작해 어느 쪽이 도착하는지 센다.
// 훅과 OTel 요청에 붙인 키 헤더가 실제로 오는지도 확인한다. 모의 모델만 쓰며 설정은 모두 임시 폴더에 만든다.
import http from "node:http"; import { execFileSync, spawn } from "node:child_process"; import { randomBytes } from "node:crypto"; import { mkdirSync, rmSync, writeFileSync } from "node:fs"; import { join, relative } from "node:path";
import { BIN, LIB, RAW, cleanEnv, listen, readBody, tidy, ended } from "./lib/common.mjs"; import { startMockAnthropic } from "./lib/mock-anthropic.mjs"; import { startMockOpenAI } from "./lib/mock-openai.mjs";

const bins = process.argv.slice(2).length ? process.argv.slice(2) : ["claude-cli", "codex-cli"], q = JSON.stringify, KEY = randomBytes(12).toString("hex"), HEADER = "x-loopscope-key";

async function lane(bin) {
  const claude = bin.startsWith("claude"), root = join(RAW, "projects", `scope-${bin}`), home = join(RAW, "homes", `scope-${bin}`);
  const hub = join(root, "hub"), repo = join(hub, "app"), sub = join(repo, "packages", "api"), wt = join(root, "app-wt");
  for (const d of [root, home]) rmSync(d, { recursive: true, force: true }); for (const d of [sub, home, join(repo, claude ? ".claude" : ".codex")]) mkdirSync(d, { recursive: true });
  const git = (...a) => execFileSync("git", ["-c", "user.name=lab", "-c", "user.email=lab@example.invalid", ...a], { cwd: repo, stdio: "ignore", windowsHide: true });
  writeFileSync(join(sub, "a.txt"), "x"); git("init", "-q"); git("add", "packages"); git("commit", "-qm", "init"); git("worktree", "add", "-q", wt); // 수집 설정은 커밋하지 않은 개인 파일이다

  let S; const reset = () => (S = { p: [], u: [], hook: [0, 0], otel: [0, 0] }); reset();
  const server = http.createServer(async (req, res) => {
    const raw = (await readBody(req)).toString("utf8"), otel = req.url.startsWith("/otlp"), ok = req.headers[HEADER] === KEY; res.writeHead(otel ? 200 : 204, { "content-type": "application/json" }).end(otel ? "{}" : undefined);
    const n = otel ? S.otel : S.hook; n[1]++; n[0] += ok; if (!otel) S[req.url === "/p" ? "p" : "u"].push(JSON.parse(raw).cwd);
  });
  const port = await listen(server), base = `http://127.0.0.1:${port}`;
  const sh = (cmd) => claude ? { name: "Bash", input: { command: cmd, description: "x" } } : { type: "function_call", name: "exec_command", arguments: q({ cmd }) };
  const mock = await (claude ? startMockAnthropic : startMockOpenAI)({ scope: claude ? [{ tools: [sh("cd packages/api 2>/dev/null; pwd")] }, { tools: [sh("pwd")] }, { text: "done" }] : [{ tools: [sh("Write-Output 1")] }, { text: "done" }] }, () => {});
  const EVENTS = ["UserPromptSubmit", "PreToolUse", "Stop"];
  if (claude) {
    const hooks = (path) => Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [{ type: "http", url: base + path, headers: { [HEADER]: KEY }, timeout: 5 }] }]]));
    writeFileSync(join(repo, ".claude", "settings.local.json"), q({ hooks: hooks("/p") }));
    writeFileSync(join(home, "settings.json"), q({ hooks: hooks("/u"), env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_ENDPOINT: `${base}/otlp`, OTEL_EXPORTER_OTLP_HEADERS: `${HEADER}=${KEY}`, OTEL_LOGS_EXPORT_INTERVAL: "500" } }));
  } else {
    const hooks = (server) => q({ hooks: Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [{ type: "mcp_tool", server, tool: "ingest", timeout: 5, input: { event: "${hook_event_name}", cwd: "${cwd}" } }] }]])) });
    const mcp = (name, path) => `[mcp_servers.${name}]\ncommand = ${q(process.execPath)}\nargs = [${[join(LIB, "ingest-mcp.mjs"), String(port), join(root, "spool.jsonl"), path].map((a) => q(a)).join(", ")}]\n`;
    writeFileSync(join(repo, ".codex", "hooks.json"), hooks("ls_project")); writeFileSync(join(repo, ".codex", "config.toml"), mcp("ls_project", "/p")); writeFileSync(join(home, "hooks.json"), hooks("ls_user"));
    writeFileSync(join(home, "config.toml"), `model = "gpt-6.3-astra"\nmodel_provider = "mock"\ncheck_for_update_on_startup = false\n[model_providers.mock]\nname = "mock"\nbase_url = "http://127.0.0.1:${mock.port}/v1"\nwire_api = "responses"\nenv_key = "MOCK_KEY"\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[windows]\nsandbox = "unelevated"\n${[hub, repo, wt].map((p) => `[projects.${q(p)}]\ntrust_level = "trusted"\n`).join("")}[otel]\nlog_sse_deltas = false\nexporter = { otlp-http = { endpoint = "${base}/otlp/v1/logs", protocol = "json", headers = { ${q(HEADER)} = ${q(KEY)} } } }\n${mcp("ls_user", "/u")}`);
  }
  const rows = [], total = { hook: [0, 0], otel: [0, 0] };
  for (const [label, cwd] of [["저장소 루트", repo], ["하위 폴더", sub], ["git 워크트리", wt], ["상위 폴더", hub]]) {
    reset(); const prompt = "[[scenario:scope]] go";
    const args = claude ? ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", "claude-haiku-5-5", "--no-session-persistence", "--allowedTools", "Bash"] : ["exec", "--json", "--skip-git-repo-check", "-s", "read-only", "-C", cwd, "--dangerously-bypass-hook-trust", prompt];
    const env = cleanEnv(claude ? { CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: "mock-key-not-real", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } : { CODEX_HOME: home, MOCK_KEY: "mock-key-not-real" });
    const c = spawn(BIN[bin], args, { cwd, env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); let out = "", late;
    c.stdout.on("data", (d) => { out += d; if (!late && /"type":"(turn\.completed|result)"/.test(out)) late = setTimeout(() => c.kill(), 2500); }); const guard = setTimeout(() => c.kill(), 30_000); await ended(c); clearTimeout(guard); clearTimeout(late); await new Promise((r) => setTimeout(r, 700));
    rows.push(`  ${label}에서 시작: 프로젝트 설정 훅 ${S.p.length}건 / 사용자 설정 훅 ${S.u.length}건 | 훅의 cwd: ${[...new Set(S.u)].map((x) => x ? relative(root, x) || "." : "없음").join(" → ")}`); for (const k of ["hook", "otel"]) for (const i of [0, 1]) total[k][i] += S[k][i];
  }
  server.close(); server.closeAllConnections(); mock.close(); tidy(home);
  console.log([`\n■ ${bin}`, ...rows, `  키 헤더: OTel 요청 ${total.otel.join("/")}${claude ? `, 훅 요청 ${total.hook.join("/")}` : " (훅은 수집용 서버가 보낸다)"}`].join("\n"));
}
for (const b of bins) if (!BIN[b]) { console.error(`실행 파일 경로 없음: ${b}`); process.exit(2); }
await Promise.all(bins.map(lane)); process.exit(0);
