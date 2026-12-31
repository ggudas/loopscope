// 사용법: node run-claude.mjs <claude-cli|claude-desktop> <시나리오> [--real] [--details] [--traces]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BIN, LIB, RAW, cleanEnv, jsonl, listen, runDir, save, startOtlp } from "./lib/common.mjs";
import { startMockAnthropic } from "./lib/mock-anthropic.mjs";
import { createHttpMcp } from "./lib/probe-mcp.mjs";
import { CLAUDE_EVENTS as EVENTS, claudeScenarios as SCENARIOS } from "./lib/scenarios.mjs";

const [binKey, scenario, ...flags] = process.argv.slice(2);
const real = flags.includes("--real");
const label = flags.find((f) => f.startsWith("--label="))?.slice(8);
const name = [binKey, scenario, real && "real", label].filter(Boolean).join("_");
rmSync(join(RAW, "runs", name), { recursive: true, force: true });
const dir = runDir(name);


const PROMPTS = {
  real: `Do these steps in order, one tool call per step, no extra tools, then reply with only the word done.
1. Run this exact shell command: printf 'CANARY-%s' OUT
2. Call the MCP tool mcp__probe__ok with note "CANARY-ARG".
3. Call the MCP tool mcp__probe__fail with note "CANARY-ARG". It returns an error on purpose; do not retry.
4. In one single message, call mcp__probe__slow twice in parallel, with ms 600 and ms 900.
5. Call the MCP tool mcp__probehttp__ok with note "CANARY-ARG".
6. Run this exact shell command, which fails on purpose; do not retry: exit 3`,
};

const project = join(RAW, "projects", "CANARY-PATH");
mkdirSync(project, { recursive: true });
rmSync(join(project, "note.txt"), { force: true });

const otlp = await startOtlp(dir);
const mock = real ? null : await startMockAnthropic(SCENARIOS, (r) => jsonl(join(dir, "api.jsonl"), { at: Date.now(), ...r }));
const httpMcp = createHttpMcp((r) => jsonl(join(dir, "mcp.jsonl"), r));
const mcpPort = await listen(httpMcp);

const hook = { type: "command", command: process.execPath, args: [join(LIB, "capture-hook.mjs"), dir], timeout: 20 };
const extraEvents = flags.includes("--unknown-event") ? ["PreModelRequest", "PostModelRequest"] : [];
writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks: Object.fromEntries([...EVENTS, ...extraEvents].map((e) => [e, [{ hooks: [hook] }]])) }));
writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: {
  probe: { type: "stdio", command: process.execPath, args: [join(LIB, "probe-mcp.mjs"), dir] },
  probehttp: { type: "http", url: `http://127.0.0.1:${mcpPort}/mcp` },
} }));

const env = cleanEnv({
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_LOGS_EXPORTER: "otlp", OTEL_METRICS_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${otlp.port}`,
  OTEL_LOGS_EXPORT_INTERVAL: "500", OTEL_METRIC_EXPORT_INTERVAL: "1000",
  ...(flags.includes("--traces") && { CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1", OTEL_TRACES_EXPORTER: "otlp", OTEL_TRACES_EXPORT_INTERVAL: "500", CLAUDE_CODE_PROPAGATE_TRACEPARENT: "1" }),
  ...(scenario === "timeout" && { MCP_TOOL_TIMEOUT: "1500" }),
  ...(flags.includes("--details") && { OTEL_LOG_TOOL_DETAILS: "1" }),
  ...(real ? {} : { CLAUDE_CONFIG_DIR: join(RAW, "claude-home"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: "mock-key-not-real" }),
});
const resume = flags.find((f) => f.startsWith("--resume="))?.slice(9);
const prompt = real ? PROMPTS.real : flags.find((f) => f.startsWith("--prompt="))?.slice(9) ?? `[[scenario:${scenario}]] CANARY-PROMPT`;
const interactive = scenario === "interrupt";
const model = flags.find((f) => f.startsWith("--model="))?.slice(8) ?? "claude-haiku-5-5";
const args = ["-p", ...(interactive ? ["--input-format", "stream-json"] : [prompt]), "--output-format", "stream-json", "--verbose",
  "--model", model, "--setting-sources", "", "--settings", join(dir, "settings.json"),
  "--mcp-config", join(dir, "mcp.json"), "--strict-mcp-config", ...(resume ? ["--resume", resume] : flags.includes("--keep") ? [] : ["--no-session-persistence"]),
  "--allowedTools", scenario === "denied" ? "mcp__probe" : "Bash Read Write Agent mcp__probe mcp__probehttp"];
const t0 = Date.now();
const child = spawn(BIN[binKey], args, { cwd: project, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
let out = "", err = "";
child.stderr.on("data", (d) => (err += d));
if (interactive) {
  child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] }, parent_tool_use_id: null }) + "\n");
  let sent = false;
  child.stdout.on("data", (d) => {
    if (!sent && String(d).includes('"tool_use"')) { sent = true;
      setTimeout(() => child.stdin.write(JSON.stringify({ type: "control_request", request_id: "int-1", request: { subtype: "interrupt" } }) + "\n"), 1500);
      setTimeout(() => child.stdin.end(), 4000);
    }
  });
} else child.stdin.end();
child.stdout.on("data", (d) => (out += d));
const timer = setTimeout(() => child.kill(), 180_000);
const code = await new Promise((ok) => child.on("close", ok));
clearTimeout(timer);
await new Promise((r) => setTimeout(r, 1200));
save(dir, "stdout.jsonl", out); save(dir, "stderr.txt", err);
save(dir, "meta.json", { binKey, scenario, real, model, code, ms: Date.now() - t0, flags });
otlp.close(); mock?.close(); httpMcp.close(); httpMcp.closeAllConnections?.();
console.log(`${name}: exit=${code} ${Date.now() - t0}ms -> ${dir}`);
if (err.trim()) console.log("stderr:", err.trim().slice(0, 500));
process.exit(0);
