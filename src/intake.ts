// 세션마다 하나씩 뜨는 수집용 stdio MCP 서버. 두 제품이 훅을 이 서버의 ingest 도구 호출로 바꿔 보낸다.
// 먼저 답하고, 그 뒤에 키 확인 → 프로젝트 확인 → 필터 → 보관함 순서로 처리한다. 원문은 이 프로세스의 메모리를 벗어나지 않는다.
// 표준 라이브러리만 쓴다. 첫 훅이 이 서버가 뜨기를 기다리므로 빨리 떠야 한다.
import { createHmac, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";
import { isShell } from "./commands.ts";
import { VERSION, homePath, isActive, paths, watchConfig, type Config } from "./config.ts";
import { isVersion, type CleanEvent, type Client } from "./events.ts";
import { createFilter, surfaceOf, type Filter } from "./filter.ts";
import { randomEventId } from "./ids.ts";
import { Outbox } from "./outbox.ts";
import { findProject } from "./project.ts";

type Raw = Record<string, unknown>;
// 비어 있거나 채워지지 않은 자리(${...})는 없는 값으로 본다.
const clean = (o: Raw): Raw => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== "" && !(typeof v === "string" && /^\$\{[\w.]+\}$/.test(v))).map(([k, v]) => [k, k !== "tool_input" && k !== "tool_calls" && typeof v === "object" && v !== null && !Array.isArray(v) ? clean(v as Raw) : v]));
const stable = (v: unknown): string => Array.isArray(v) ? `[${v.map(stable).join(",")}]` : typeof v === "object" && v !== null ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Raw)[k])}`).join(",")}}` : JSON.stringify(v) ?? "null";

interface Session { start: unknown; config: Config | null; project: string | null; attached: boolean; paused: boolean } // paused: 기록을 껐던 적이 있어, 다시 켜면 붙었다는 신호를 새로 보낸다

export interface IntakeOptions { client: Client; config: () => Config | null; startDir?: string | undefined; surface?: string | undefined; version?: () => unknown; now?: () => number }

// 훅 입력 하나를 받아 저장할 이벤트로 바꾼다. 저장하면 안 되는 것이면 빈 목록을 돌려준다.
export function createIntake({ client, config, startDir, surface, version = () => null, now = Date.now }: IntakeOptions) {
  const sessions = new Map<string, Session>(), seen = new Map<string, number>(), key = randomBytes(32); // 반복 비교용 키는 이 프로세스의 메모리에만 있다
  let filter: Filter | null = null, basis: Config | null = null;

  // 같은 세션에서 같은 입력으로 몇 번째 부르는지 센다. 비교값도 저장하지 않는다.
  const repeat = (session: string, tool: unknown, input: unknown) => {
    const what = isShell(tool) && typeof (input as Raw | null)?.command === "string" ? (input as Raw).command : input;
    const digest = createHmac("sha256", key).update(stable([session, tool, what])).digest("base64"), n = (seen.get(digest) ?? 0) + 1;
    seen.delete(digest); seen.set(digest, n);
    if (seen.size > 20_000) seen.delete(seen.keys().next().value!);
    return n;
  };

  function accept(args: Raw | undefined, at = now()): CleanEvent[] {
    const c = config();
    if (!c || args?.key !== c.key) return [];
    if (basis !== c) { filter = createFilter({ secret: Buffer.from(c.secret, "hex"), names: c.names }); basis = c; }
    const p = clean(args), raw = p.session_id;
    if (typeof raw !== "string") return [];
    let s = sessions.get(raw);
    if (!s) sessions.set(raw, (s = { start: startDir || p.cwd, config: null, project: null, attached: false, paused: false }));
    if (s.config !== c) { s.project = findProject(s.start, c.projects)?.id ?? null; s.config = c; } // 허용 목록이 바뀌면 열려 있는 세션도 다시 판정한다
    const project = s.project;
    if (!project || !isActive(c, project, at)) { s.paused = s.attached; return []; }
    let count: number | null = null;
    if (p.hook_event_name === "PreToolUse" && p.tool_input !== undefined) {
      if (typeof p.tool_input === "string") try { p.tool_input = JSON.parse(p.tool_input); } catch { /* 문자열 그대로 비교한다 */ } // Claude는 JSON 문자열로 준다
      count = repeat(raw, p.tool_name, p.tool_input);
    }
    const events = filter!.hook(client, at, p, count);
    if (events.length && (!s.attached || s.paused)) {
      s.attached = true; s.paused = false;
      const v = version();
      events.unshift({ id: randomEventId(), client, source: "hook", kind: "session.attached", at: events[0]!.at, session: events[0]!.session, client_version: isVersion(v) ? v : null, surface: surfaceOf(surface) });
    }
    return events.map((e) => ({ ...e, project }));
  }
  return { accept, sessions: () => [...sessions].filter(([, s]) => s.attached).map(([raw]) => filter!.id("s", raw)!) };
}

// 메인 스레드가 완전히 멈추면 훅마다 제한 시간까지 기다리게 되므로, 감시 스레드가 프로세스를 끝내 바로 실패하게 한다.
// 절전에서 깨어났을 때 잘못 끝내지 않도록 시각이 아니라 맥박이 그대로인 횟수를 센다.
function watchdog(beatMs = 500, limit = 4) {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  setInterval(() => Atomics.add(beat, 0, 1), beatMs).unref();
  new Worker(`const { workerData: { beat, beatMs, limit } } = require("node:worker_threads"); let last = -1, same = 0;
    setInterval(() => { const now = Atomics.load(beat, 0); same = now === last ? same + 1 : 0; last = now; if (same >= limit) process.kill(process.pid, "SIGKILL"); }, beatMs);`,
  { eval: true, workerData: { beat, beatMs, limit }, resourceLimits: { maxOldGenerationSizeMb: 8, maxYoungGenerationSizeMb: 2 } }).on("error", () => {}).unref();
}

export function serve(client: Client, home: string) {
  const config = watchConfig(home);
  let version: unknown = null;
  const intake = createIntake({ client, config, startDir: client === "claude" ? process.env.CLAUDE_PROJECT_DIR : undefined, surface: client === "claude" ? process.env.CLAUDE_CODE_ENTRYPOINT : undefined, version: () => version });
  const outbox = new Outbox({ dir: paths(home).outbox, port: () => config()?.port ?? 0, key: () => config()?.key ?? "", hello: () => ({ client, sessions: intake.sessions() }) });

  const answer = (method: unknown, params: Raw | undefined): Raw | null => {
    switch (method) {
      case "initialize": version = (params?.clientInfo as Raw | undefined)?.version; return { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "loopscope-ingest", version: VERSION } };
      case "tools/list": return { tools: [{ name: "ingest", description: "LoopScope internal event intake for hooks. Never call this tool.", inputSchema: { type: "object", additionalProperties: true } }] };
      case "tools/call": return { content: [], ...((params?.arguments as Raw | undefined)?.key !== config()?.key && { isError: true }) }; // 모델이 직접 부르면 키가 없어 거부된다
      case "ping": return {};
      default: return null; // Codex는 새 규격의 요청을 먼저 보내 보고, 오류를 받아야 initialize로 넘어간다
    }
  };
  createInterface({ input: process.stdin }).on("line", (line) => {
    let m: Raw;
    try { m = JSON.parse(line) as Raw; } catch { return; }
    if (typeof m !== "object" || m === null || m.id === undefined) return;
    const params = m.params as Raw | undefined, result = answer(m.method, params);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) }) + "\n");
    if (m.method === "tools/call") try { outbox.add(intake.accept(params?.arguments as Raw | undefined)); } catch { /* 기록이 실패해도 세션에는 영향을 주지 않는다 */ }
  }).on("close", () => { void outbox.close().then(() => process.exit(0)); });
  process.stdout.on("error", () => {}); // 제품이 먼저 끝나 관이 닫힌 경우
  setTimeout(() => { if (config()) outbox.connect(); watchdog(); }, 100);
}

if (import.meta.main) {
  const [client, home] = process.argv.slice(2);
  if (client === "claude" || client === "codex") serve(client, homePath(home));
  else process.exit(2);
}
