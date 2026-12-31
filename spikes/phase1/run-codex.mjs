// 사용법: node run-codex.mjs <codex-cli|codex-desktop> <시나리오> [--real] [--no-trust] [--label=..]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BIN, LIB, RAW, cleanEnv, jsonl, listen, runDir, save, startOtlp, tidy, ended } from "./lib/common.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";
import { createHttpMcp } from "./lib/probe-mcp.mjs";
import { CODEX_EVENTS as EVENTS, codexScenarios as SCENARIOS } from "./lib/scenarios.mjs";

const [binKey, scenario, ...flags] = process.argv.slice(2);
const opt = (k, d) => flags.find((f) => f.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const real = flags.includes("--real");
const name = [binKey, scenario, real && "real", opt("label")].filter(Boolean).join("_");
rmSync(join(RAW, "runs", name), { recursive: true, force: true });
const dir = runDir(name);


const project = join(RAW, "projects", "CANARY-PATH"); mkdirSync(project, { recursive: true });
const home = join(RAW, "homes", opt("home", name)); if (!opt("resume")) rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true });
const otlp = await startOtlp(dir);
const mock = await startMockOpenAI(scenario === "subagent2" ? { ...SCENARIOS, "*": SCENARIOS.child } : SCENARIOS, (r) => jsonl(join(dir, "api.jsonl"), { at: Date.now(), ...r }));
const httpMcp = createHttpMcp((r) => jsonl(join(dir, "mcp.jsonl"), r)); const mcpPort = await listen(httpMcp);

const q = JSON.stringify; // TOML 기본 문자열은 JSON 문자열과 호환된다
const command = `& ${q(process.execPath).replaceAll("\\\\", "\\")} ${q(join(LIB, "capture-hook.mjs")).replaceAll("\\\\", "\\")} ${q(dir).replaceAll("\\\\", "\\")}`;
writeFileSync(join(home, "hooks.json"), JSON.stringify({ hooks: Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [{ type: "command", command, timeout: /SessionEnd|Interrupt/.test(e) ? 3 : 20 }] }]])) }, null, 1));
const url = (s) => `http://127.0.0.1:${otlp.port}/v1/${s}`;
writeFileSync(join(home, "config.toml"), `
model = ${q(opt("model", "gpt-6.3-astra"))}
model_provider = "mock"
check_for_update_on_startup = false
${flags.includes("--compact") ? "model_auto_compact_token_limit = 500" : ""}
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:${mock.port}/v1"
wire_api = "responses"
env_key = "MOCK_KEY"
request_max_retries = 4
[analytics]
enabled = false
[feedback]
enabled = false
[windows]
sandbox = "unelevated"
[otel]
environment = "lab"
exporter = { otlp-http = { endpoint = ${q(url("logs"))}, protocol = "json" } }
trace_exporter = { otlp-http = { endpoint = ${q(url("traces"))}, protocol = "json" } }
metrics_exporter = { otlp-http = { endpoint = ${q(url("metrics"))}, protocol = "json" } }
[mcp_servers.probe]
command = ${q(process.execPath)}
args = [${q(join(LIB, "probe-mcp.mjs"))}, ${q(dir)}]
${scenario === "timeout" ? "tool_timeout_sec = 1.5" : ""}
[mcp_servers.probehttp]
url = "http://127.0.0.1:${mcpPort}/mcp"
`);
const args = ["exec", "--json", "--skip-git-repo-check", "-s", opt("sandbox", "read-only"), "-C", project, ...(flags.includes("--no-trust") ? [] : ["--dangerously-bypass-hook-trust"]), ...(opt("resume") ? ["resume", opt("resume")] : []), `[[scenario:${scenario}]] CANARY-PROMPT`];
const t0 = Date.now();
const child = spawn(BIN[binKey], args, { cwd: project, env: cleanEnv({ CODEX_HOME: home, MOCK_KEY: "mock-key-not-real" }), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let out = "", err = ""; child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d));
const timer = setTimeout(() => child.kill(), 55_000);
const code = await ended(child); clearTimeout(timer);
await new Promise((r) => setTimeout(r, 1000));
save(dir, "stdout.jsonl", out); save(dir, "stderr.txt", err); save(dir, "meta.json", { binKey, scenario, real, code, ms: Date.now() - t0, flags });
otlp.close(); mock.close(); httpMcp.close(); httpMcp.closeAllConnections?.();
console.log(`${name}: exit=${code} ${Date.now() - t0}ms`);
if (err.trim()) console.log("stderr:", err.trim().slice(0, 700));
if (!opt("home")) tidy(home); // --home으로 지정한 홈은 재개 시험에 쓰므로 남긴다
process.exit(0);
