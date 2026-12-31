// 실제 모델로 1턴만 실행한다. 인증만 기존 CODEX_HOME을 쓰고 사용자 설정(notify=EchoLoop 포함)은 불러오지 않는다.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BIN, LIB, RAW, cleanEnv, jsonl, listen, runDir, save, startOtlp } from "./lib/common.mjs";
import { createHttpMcp } from "./lib/probe-mcp.mjs";
const [binKey, ...flags] = process.argv.slice(2); const tight = flags.includes("--tight");
const name = `${binKey}_real${tight ? "_tight" : ""}`; rmSync(join(RAW, "runs", name), { recursive: true, force: true }); const dir = runDir(name);
const EVENTS = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PreModelRequest", "PostModelRequest", "SubagentStart", "SubagentStop", "Stop", "Interrupt"];
const project = join(RAW, "projects", "CANARY-PATH"); mkdirSync(project, { recursive: true });
const otlp = await startOtlp(dir), httpMcp = createHttpMcp((r) => jsonl(join(dir, "mcp.jsonl"), r)), mcpPort = await listen(httpMcp);
const s = (v) => `'${v}'`; // TOML 리터럴 문자열
const command = `& "${process.execPath}" "${join(LIB, "capture-hook.mjs")}" "${dir}"`;
const conf = [
  ...EVENTS.map((e) => `hooks.${e}=[{hooks=[{type="command",command=${s(command)},timeout=${/SessionEnd|Interrupt/.test(e) ? 3 : 20}}]}]`),
  `otel.exporter={otlp-http={endpoint="http://127.0.0.1:${otlp.port}/v1/logs",protocol="json"}}`,
  `mcp_servers.probe={command=${s(process.execPath)},args=[${s(join(LIB, "probe-mcp.mjs"))},${s(dir)}]}`,
  `mcp_servers.probehttp={url="http://127.0.0.1:${mcpPort}/mcp"}`,
  `windows.sandbox="unelevated"`, `model_reasoning_effort="low"`, `notify=[]`,
  ...(tight ? [`otel.log_sse_deltas=false`, `otel.tool_result.max_bytes=72`] : []),
];
const prompt = `Do these steps in order, one tool call per step, no extra tools, then reply with only the word done. CANARY-PROMPT
1. Run this exact PowerShell command: Write-Output ('CANARY-' + 'OUT')
2. Call the MCP tool ok on server probe with note "CANARY-ARG".
3. Call the MCP tool fail on server probe with note "CANARY-ARG". It returns an error on purpose; do not retry.
4. Call the MCP tool slow on server probe twice in parallel, with ms 600 and ms 900.
5. Call the MCP tool ok on server probehttp with note "CANARY-ARG".
6. Run this exact PowerShell command, which fails on purpose; do not retry: exit 3`;
const args = ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--dangerously-bypass-hook-trust", "-s", "read-only", "-m", "gpt-6.3-astra", "-C", project, ...conf.flatMap((c) => ["-c", c]), prompt];
const t0 = Date.now(); const child = spawn(BIN[binKey], args, { cwd: project, env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let out = "", err = ""; child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d));
const timer = setTimeout(() => child.kill(), 110_000); const code = await new Promise((ok) => child.on("close", ok)); clearTimeout(timer);
await new Promise((r) => setTimeout(r, 1000)); save(dir, "stdout.jsonl", out); save(dir, "stderr.txt", err); save(dir, "meta.json", { binKey, scenario: "real", code, ms: Date.now() - t0 });
console.log(`${name}: exit=${code} ${Date.now() - t0}ms`); const last = out.trim().split("\n").filter((l) => /turn\.(completed|failed)|"error"/.test(l)).slice(-3).join("\n"); console.log(last.slice(0, 900)); if (code) console.log(err.slice(0, 900));
process.exit(0);
