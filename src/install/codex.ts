// Codex 연결: ~/.codex/hooks.json의 훅과 ~/.codex/config.toml의 수집용·조회용 서버, OTel 로그 내보내기
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { HEADER, QUERY_SERVER, SERVER, VERSION, type Config } from "../config.ts";
import { hookGroups } from "../hooks.ts";
import { addHooks, formatJson, inspectServers, isObject, isOurs, matchingHooks, parseJson, readText, stripHooks, type Edited, type Json, type Servers } from "./files.ts";

export const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");
export const hooksFile = () => join(codexHome(), "hooks.json");
export const configFile = () => join(codexHome(), "config.toml");

export function stripHooksJson(text: string): string { const root = parseJson(text, hooksFile()); return stripHooks(root, SERVER) ? formatJson(root, text) : text; }
export function editHooksJson(before: string | null, config: Config): Edited {
  const root = parseJson(before, hooksFile());
  addHooks(root, hookGroups("codex", config.key), hooksFile());
  return { text: formatJson(root, before), added: [] };
}

const OURS = [SERVER, QUERY_SERVER], serversIn = (root: Json) => (root.mcp_servers ?? {}) as Json;
const NOTE = "# LoopScope가 추가한 설정. 지울 때는 loopscope disconnect codex";
const q = (s: string) => JSON.stringify(s); // TOML의 기본 문자열은 JSON 문자열과 같은 방식으로 이스케이프한다
const read = (text: string): Json => { try { return parse(text) as Json; } catch { throw new Error(`TOML 형식이 아니라서 고치지 않았습니다: ${configFile()}`); } };
const isOurOtel = (otel: unknown) => /^http:\/\/127\.0\.0\.1:\d+\/otlp\/v1\/logs$/.test(String((((otel as Json | undefined)?.exporter as Json | undefined)?.["otlp-http"] as Json | undefined)?.endpoint));

// 원래 내용은 한 글자도 바꾸지 않고 끝에 붙인다.
// 적지 않으면 답이 없는 서버를 계속 기다려 훅마다 제한 시간만큼 늦어진다. 정상이면 0.2초 안에 답한다.
const STARTUP = 10;
export function editConfigToml(before: string | null, config: Config, command: string, servers: Servers): Edited {
  const text = before ?? "", root = read(text), eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const otel = root.otel, exporter = isObject(otel) ? otel.exporter : undefined;
  if (otel !== undefined && (!isObject(otel) || (exporter !== undefined && exporter !== "none"))) throw new Error(`이미 텔레메트리를 다른 곳으로 보내고 있어 멈췄습니다 ([otel] exporter): ${configFile()}`);
  if (exporter === "none" || (isObject(otel) && otel.tool_result !== undefined)) throw new Error(`[otel] 설정과 겹쳐 멈췄습니다. exporter와 tool_result를 지우고 다시 실행하세요: ${configFile()}`);
  const block = [
    NOTE,
    ...Object.entries(servers).flatMap(([name, args]) => [`[mcp_servers.${name}]`, `command = ${q(command)}`, `args = [${args.map(q).join(", ")}]`, `startup_timeout_sec = ${STARTUP}`, ""]),
    ...(otel === undefined ? ["[otel]", "log_sse_deltas = false", ""] : []),
    "[otel.exporter.otlp-http]", `endpoint = "http://127.0.0.1:${config.port}/otlp/v1/logs"`, `protocol = "json"`, `headers = { ${q(HEADER)} = ${q(config.key)} }`, "",
    "[otel.tool_result]", "max_bytes = 512", "", // 출력은 앞부분만 받는다. 종료 코드는 첫머리에 있다
  ].join(eol);
  const out = text + (text && !text.endsWith("\n") ? eol : "") + (text ? eol : "") + block, after = read(out);
  if (!isDeepStrictEqual(without(after), without(root))) throw new Error(`안전하게 고칠 수 없는 구조라서 멈췄습니다: ${configFile()}`);
  return { text: out, added: [otel === undefined ? "otel" : "otel.exporter"] };
}
// 우리가 넣은 값을 뺀 나머지. 고치기 전후를 비교하는 데 쓴다.
const without = (root: Json, approvals: string[] = []): Json => {
  const { otel, mcp_servers, hooks, ...rest } = structuredClone(root), servers = { ...(mcp_servers as Json | undefined) }, o = { ...(otel as Json | undefined) };
  for (const name of OURS) delete servers[name];
  if (isOurOtel(o)) { delete o.exporter; delete o.tool_result; if (o.log_sse_deltas === false) delete o.log_sse_deltas; }
  const { state, ...h } = { ...(hooks as Json | undefined) }, kept = Object.fromEntries(Object.entries({ ...(state as Json | undefined) }).filter(([k]) => !approvals.includes(k)));
  if (Object.keys(kept).length) h.state = kept;
  return { ...rest, ...(Object.keys(servers).length && { mcp_servers: servers }), ...(Object.keys(o).length && { otel: o }), ...(Object.keys(h).length && { hooks: h }) };
};
// 표의 첫 줄이면 이름을, 아니면 null을 준다. 이름에 대괄호나 점이 든 표(훅 승인 기록)가 있어 파서로 읽는다.
function header(line: string): string[] | null {
  if (!line.trimStart().startsWith("[")) return null;
  let v: unknown;
  try { v = parse(line); } catch { return null; }
  const names: string[] = [];
  while (isObject(v) && Object.keys(v).length) { const k = Object.keys(v)[0]!; names.push(k); v = v[k]; if (Array.isArray(v)) v = v[0]; }
  return names;
}
const starts = (name: string[], ...with_: string[]) => with_.every((w, i) => name[i] === w);

// Codex는 승인한 훅을 "파일:이벤트:묶음 순번:훅 순번"으로 적어 둔다. 우리 훅의 기록만 골라낸다.
export function approvalKeys(hooksText: string | null): string[] {
  if (hooksText === null) return [];
  const root = parseJson(hooksText, hooksFile()), out: string[] = [];
  for (const [event, groups] of Object.entries(isObject(root.hooks) ? root.hooks : {})) (Array.isArray(groups) ? groups : []).forEach((g, i) => (isObject(g) && Array.isArray(g.hooks) ? g.hooks : []).forEach((h, j) => { if (isOurs(h, SERVER)) out.push(`${hooksFile()}:${event.replace(/(?<=[a-z])(?=[A-Z])/g, "_").toLowerCase()}:${i}:${j}`); }));
  return out;
}

// 연결한 뒤에 파일이 바뀐 경우: 우리가 넣은 표만 뺀다. 뺀 결과가 예상과 다르면 손대지 않고 알린다.
export function stripConfigToml(text: string, added: string[], approvals: string[] = []): string {
  const root = read(text), ours = isOurOtel(root.otel), state = (root.hooks as Json | undefined)?.state as Json | undefined;
  if (!ours && OURS.every((s) => serversIn(root)[s] === undefined) && !approvals.some((k) => state?.[k] !== undefined)) return text;
  const recorded = Object.keys(state ?? {}), emptied = recorded.length > 0 && recorded.every((k) => approvals.includes(k));
  const sections: { name: string[]; lines: string[] }[] = [{ name: [], lines: [] }];
  for (const line of text.split(/(?<=\n)/)) { const name = line.trim() === NOTE ? [NOTE] : header(line); if (name) sections.push({ name, lines: [line] }); else sections.at(-1)!.lines.push(line); }
  const isBlank = (l: string | undefined) => l !== undefined && l.trim() === "", isValue = (l: string) => !isBlank(l) && !l.trim().startsWith("#");
  // 표를 빼더라도 그 뒤에 적힌 설명은 다음 표의 것이므로 남긴다
  const comments = (lines: string[]) => { const tail = lines.slice(lines.findLastIndex(isValue) + 1); return tail.slice(tail.findIndex((l) => !isBlank(l) && l.trim() !== NOTE) >>> 0); };
  const keep = ({ name, lines }: { name: string[]; lines: string[] }): string[] | null => { // null: 우리 표
    if (name[0] === NOTE || OURS.some((s) => starts(name, "mcp_servers", s)) || (ours && (starts(name, "otel", "exporter", "otlp-http") || starts(name, "otel", "tool_result")))) return null;
    if (name.length === 3 && starts(name, "hooks", "state") && approvals.includes(name[2]!)) return null;
    if (name.length === 2 && starts(name, "hooks", "state") && emptied && !lines.slice(1).some(isValue)) return null; // 우리 기록만 있던 묶음의 빈 머리표
    if (!ours || name.length !== 1 || name[0] !== "otel" || added.includes("otel.exporter")) return lines;
    const rest = lines.filter((l) => !/^\s*log_sse_deltas\s*=\s*false\s*$/.test(l.trimEnd())); // 우리가 만든 [otel]이라도 그 뒤에 더해진 값이 있으면 남긴다
    return rest.slice(1).some(isValue) ? rest : null;
  };
  const kept: string[] = [], eol = /\r\n/.test(text) ? "\r\n" : "\n";
  let gap = false; // 바로 앞에서 우리 표를 뺐다. 뒤에 남는 것이 있을 때만 빈 줄로 띄운다
  for (const section of sections) {
    const lines = keep(section), piece = lines ?? comments(section.lines);
    if (!lines && !gap && isBlank(kept.at(-1))) kept.pop();
    if (!lines) gap = true;
    if (!piece.length) continue;
    if (gap && kept.length && !isBlank(kept.at(-1))) kept.push(eol);
    kept.push(...piece); gap = false;
  }
  const out = kept.join("");
  let left: Json | null = null;
  try { left = parse(out) as Json; } catch { /* 아래에서 알린다 */ }
  if (!left || isOurOtel(left.otel) || OURS.some((s) => serversIn(left)[s] !== undefined) || !isDeepStrictEqual(without(left), without(root, approvals)))
    throw new Error(`연결한 뒤에 설정이 바뀌어 자동으로 되돌리지 못했습니다. ${OURS.map((s) => `[mcp_servers.${s}]`).join(", ")}와 [otel] 표를 직접 지워 주세요: ${configFile()}`);
  return out;
}

// 이미 있는 승인 기록 중에서 우리 훅과 자리가 겹치는 것
export const approvalsIn = (text: string | null, keys: string[]): string[] => { const state = ((text === null ? {} : read(text)).hooks as Json | undefined)?.state as Json | undefined; return keys.filter((k) => state?.[k] !== undefined); };

// 연결이 지금 설정과 맞는지 본다. 훅 승인 여부는 approvals()로 따로 확인한다.
export function inspectCodex(config: Config, servers: Servers): string[] {
  let hooks: Json, toml: Json;
  try { hooks = parseJson(readText(hooksFile()), hooksFile()); toml = read(readText(configFile()) ?? ""); } catch (e) { return [(e as Error).message]; }
  const groups = hookGroups("codex", config.key), total = Object.keys(groups).length, found = matchingHooks(hooks, groups), out: string[] = [];
  const http = isOurOtel(toml.otel) ? ((toml.otel as Json).exporter as Json)["otlp-http"] as Json : undefined;
  if (found < total) out.push(`훅 ${total}개 중 ${total - found}개가 없거나 지금 버전과 다릅니다`);
  if (http?.endpoint !== `http://127.0.0.1:${config.port}/otlp/v1/logs` || (http.headers as Json | undefined)?.[HEADER] !== config.key) out.push("OTel 설정이 없거나 지금 포트, 키와 다릅니다");
  return [...out, ...inspectServers(servers, (name) => serversIn(toml)[name] as { command?: string; args?: string[]; enabled?: boolean } | undefined)];
}

export function findCodex(): string[] | null {
  if (process.env.LOOPSCOPE_CODEX) return [process.env.LOOPSCOPE_CODEX];
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const exe = join(dir, process.platform === "win32" ? "codex.exe" : "codex"), script = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (existsSync(exe)) return [exe];
    if (existsSync(script)) return [process.execPath, script];
  }
  return null;
}
// Codex에 직접 물어 우리 훅의 승인 상태를 센다. 승인은 사용자가 /hooks에서만 한다.
export function approvals(cwd: string, ms = 15_000): Promise<Record<string, number> | null> {
  const found = findCodex();
  if (!found) return Promise.resolve(null);
  return new Promise((ok) => {
    const child = spawn(found[0]!, [...found.slice(1), "app-server"], { cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const end = (v: Record<string, number> | null) => { clearTimeout(timer); child.stdin.end(); child.kill(); ok(v); }, timer = setTimeout(() => end(null), ms), send = (m: unknown) => child.stdin.write(JSON.stringify(m) + "\n");
    child.on("error", () => end(null)); child.on("exit", () => end(null)); child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      let m: { id?: number; error?: unknown; result?: { data?: { hooks?: { handlerType?: string; server?: string; trustStatus?: string }[] }[] } };
      try { m = JSON.parse(line); } catch { return; }
      if (m.id === 1) { if (m.error) return end(null); send({ method: "initialized" }); send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } }); }
      if (m.id === 2) {
        if (m.error) return end(null);
        const count: Record<string, number> = {};
        for (const h of m.result?.data?.flatMap((d) => d.hooks ?? []) ?? []) if (h.handlerType === "mcpTool" && h.server === SERVER) count[h.trustStatus ?? "unknown"] = (count[h.trustStatus ?? "unknown"] ?? 0) + 1;
        end(count);
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "loopscope", title: "LoopScope", version: VERSION }, capabilities: { experimentalApi: true } } });
  });
}
