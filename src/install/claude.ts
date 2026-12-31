// Claude Code 연결: ~/.claude/settings.json의 훅·권한·환경 변수와, claude mcp add로 넣는 수집용·조회용 서버
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HEADER, SERVER, type Config } from "../config.ts";
import { hookGroups } from "../hooks.ts";
import { addHooks, formatJson, inspectServers, isObject, matchingHooks, parseJson, readText, serverLabel, stripHooks, type Edited, type Json, type Servers } from "./files.ts";

export const settingsFile = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json");
export const registryFile = () => join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json");
const RULE = `mcp__${SERVER}`; // 모델의 도구 목록에서 수집용 도구를 뺀다

// 로그에만 적용되는 변수를 써서, 사용자가 메트릭이나 트레이스를 다른 곳으로 보내고 있어도 건드리지 않는다.
const otelEnv = (c: Pick<Config, "key" | "port">): Record<string, string> => ({
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${c.port}/otlp/v1/logs`,
  OTEL_EXPORTER_OTLP_LOGS_HEADERS: `${HEADER}=${c.key}`,
  OTEL_LOGS_EXPORT_INTERVAL: "1000",
});
export const isOurEnv = (env: Json) => /^http:\/\/127\.0\.0\.1:\d+\/otlp\/v1\/logs$/.test(String(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT)) && String(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).startsWith(`${HEADER}=`);

// 이미 다른 곳으로 보내고 있는 텔레메트리. 하나라도 있으면 덮어쓰지 않고 멈춘다.
export function otelConflicts(env: Json): string[] {
  const set = (k: string) => env[k] !== undefined && env[k] !== "" && env[k] !== "none";
  const out = Object.keys(env).filter((k) => set(k) && (k === "OTEL_LOGS_EXPORTER" || k.startsWith("OTEL_EXPORTER_OTLP_LOGS_")));
  // 꺼 둔 텔레메트리를 켜면 메트릭이나 트레이스까지 나가기 시작할 수 있다.
  if (!/^(1|true)$/i.test(String(env.CLAUDE_CODE_ENABLE_TELEMETRY ?? ""))) out.push(...["OTEL_METRICS_EXPORTER", "OTEL_TRACES_EXPORTER"].filter(set));
  return out;
}

export function stripSettings(text: string, added: string[]): string {
  const root = parseJson(text, settingsFile()), was = structuredClone(root);
  if (stripHooks(root, SERVER) && !Object.keys(root.hooks as Json).length) delete root.hooks;
  const deny = isObject(root.permissions) ? root.permissions.deny : undefined;
  if (isObject(root.permissions) && Array.isArray(deny) && deny.includes(RULE)) {
    const kept = deny.filter((r) => r !== RULE);
    if (kept.length) root.permissions.deny = kept; else delete root.permissions.deny;
    if (!Object.keys(root.permissions).length) delete root.permissions;
  }
  if (isObject(root.env) && isOurEnv(root.env)) {
    const env = root.env, names = added.filter((a) => a.startsWith("env.")).map((a) => a.slice(4));
    for (const k of names.length ? names : Object.keys(otelEnv({ key: "", port: 0 }))) delete env[k];
    if (!Object.keys(env).length) delete root.env;
  }
  return isDeepStrictEqual(root, was) ? text : formatJson(root, text); // 우리 것이 없으면 형식도 건드리지 않는다
}

export function editSettings(before: string | null, config: Config): Edited {
  const path = settingsFile(), root = parseJson(before, path), added: string[] = [];
  addHooks(root, hookGroups("claude", config.key), path);
  if (root.permissions !== undefined && !isObject(root.permissions)) throw new Error(`permissions가 예상한 구조가 아니라서 고치지 않았습니다: ${path}`);
  if (root.env !== undefined && !isObject(root.env)) throw new Error(`env가 예상한 구조가 아니라서 고치지 않았습니다: ${path}`);
  const permissions = (root.permissions ??= {}) as Json, deny = Array.isArray(permissions.deny) ? permissions.deny : [];
  if (!deny.includes(RULE)) { permissions.deny = [...deny, RULE]; added.push("deny"); }
  const env = (root.env ??= {}) as Json, conflicts = otelConflicts(env);
  if (conflicts.length) throw new Error(`이미 텔레메트리를 다른 곳으로 보내고 있어 멈췄습니다 (${conflicts.join(", ")}): ${path}`);
  for (const [k, v] of Object.entries(otelEnv(config))) if (env[k] === undefined || (k !== "OTEL_LOGS_EXPORT_INTERVAL" && env[k] !== v)) { env[k] = v; added.push(`env.${k}`); }
  return { text: formatJson(root, before), added };
}

// ~/.claude.json은 Claude Code가 실행 중에 계속 쓰는 파일이라 직접 고치지 않고 등록 명령을 쓴다.
export function findClaude(): string[] | null {
  if (process.env.LOOPSCOPE_CLAUDE) return [process.env.LOOPSCOPE_CLAUDE];
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const file of process.platform === "win32" ? [join(dir, "claude.exe"), join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")] : [join(dir, "claude")]) if (existsSync(file)) return [file];
    if (process.platform === "win32" && existsSync(join(dir, "claude.cmd"))) return [process.env.ComSpec ?? "cmd.exe", "/d", "/s", "/c", join(dir, "claude.cmd")];
  }
  return null;
}
export function claudeMcp(args: string[]): { ok: boolean; output: string } {
  const found = findClaude();
  if (!found) return { ok: false, output: "claude 명령을 찾지 못했습니다" };
  const [exe, ...rest] = found as [string, ...string[]];
  const r = rest.length
    ? spawnSync(exe, [...rest.slice(0, 3), `"${[rest[3]!, "mcp", ...args].map((a) => `"${a}"`).join(" ")}"`], { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true, timeout: 30_000 })
    : spawnSync(exe, ["mcp", ...args], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() || (r.error?.message ?? "") };
}
export function registered(name: string): { command: string; args: string[] } | null {
  const text = readText(registryFile());
  if (!text) return null;
  try { const s = ((JSON.parse(text) as Json).mcpServers as Json | undefined)?.[name] as Json | undefined; return s ? { command: String(s.command), args: Array.isArray(s.args) ? s.args.map(String) : [] } : null; } catch { return null; }
}
export function register(name: string, command: string, args: string[]) {
  const now = registered(name);
  if (now && now.command === command && JSON.stringify(now.args) === JSON.stringify(args)) return;
  if (now) unregister(name);
  const r = claudeMcp(["add", "--scope", "user", name, "--", command, ...args]);
  if (!r.ok || registered(name)?.command !== command) throw new Error(`${serverLabel(name)}를 등록하지 못했습니다: ${r.output.split("\n")[0]}`);
}
export function unregister(name: string) {
  if (!registered(name)) return;
  const r = claudeMcp(["remove", "--scope", "user", name]);
  if (registered(name)) throw new Error(`${serverLabel(name)} 등록을 지우지 못했습니다: ${r.output.split("\n")[0]}`);
}

// 연결이 지금 설정과 맞는지 본다. 문제가 없으면 빈 목록이다.
export function inspectClaude(config: Config, servers: Servers): string[] {
  let root: Json;
  try { root = parseJson(readText(settingsFile()), settingsFile()); } catch (e) { return [(e as Error).message]; }
  const groups = hookGroups("claude", config.key), total = Object.keys(groups).length, found = matchingHooks(root, groups), env = isObject(root.env) ? root.env : {}, out: string[] = [];
  if (found < total) out.push(`훅 ${total}개 중 ${total - found}개가 없거나 지금 버전과 다릅니다`);
  if (root.disableAllHooks === true) out.push("설정에서 모든 훅을 꺼 두었습니다 (disableAllHooks)");
  if (Object.entries(otelEnv(config)).some(([k, v]) => k !== "OTEL_LOGS_EXPORT_INTERVAL" && env[k] !== v)) out.push("OTel 환경 변수가 없거나 지금 포트, 키와 다릅니다");
  if (!(isObject(root.permissions) && Array.isArray(root.permissions.deny) && root.permissions.deny.includes(RULE))) out.push("수집용 도구를 모델에게서 숨기는 권한 규칙이 없습니다");
  return [...out, ...inspectServers(servers, registered)];
}
