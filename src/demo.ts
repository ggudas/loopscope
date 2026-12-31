// 견본 기록. loopscope demo와 화면 시험이 쓴다. 두 제품이 실제로 보내는 신호와 같은 순서로 만들고, 같은 now를 주면 같은 기록이 나온다.
// 프로젝트와 도구의 이름, 시간, 토큰은 모두 지어낸 것이다. 사용자의 설정과 기록은 읽지도 쓰지도 않는다.
import { mkdirSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startCollector } from "./collector.ts";
import { HEADER, addProject, createConfig, paths, writeConfig, type Config } from "./config.ts";
import { invite, pickPort } from "./control.ts";
import type { CleanEvent, Client, Command, Kind, Source, Step } from "./events.ts";
import { writeState } from "./install/files.ts";
import { Store } from "./store.ts";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
let state = 20261229, serial = 0;
const rnd = () => (state = (state * 48271) % 2147483647) / 2147483647, between = (a: number, b: number) => Math.round(a + rnd() * (b - a)), pick = <T>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]!;
const id = (p: string, n = 16) => `${p}_${(++serial).toString(16).padStart(n, "0")}`;
const MODEL = { claude: "claude-opus-5-5", codex: "gpt-6.3-astra" }, VERSION = { claude: "2.1.337", codex: "0.175.0" };

interface ModelOptions { outcome?: CleanEvent["outcome"]; purpose?: CleanEvent["purpose"]; usage?: boolean; agent?: string; attempt?: number; at?: number }
interface ToolOptions { outcome?: "success" | "error" | "denied"; command?: Command | undefined; error_type?: CleanEvent["error_type"]; exit_code?: number; agent?: string; wait?: number; at?: number; same?: string; end?: boolean; otel?: boolean }
type Size = readonly [number, number];

// 세션 하나. t는 지금까지 흐른 시각이다.
export class Session {
  project: string; client: Client; t: number; out: CleanEvent[] = []; key = id("s"); seen = new Map<string, number>(); turnId = ""; turnAt = 0;
  constructor(project: string, client: Client, at: number, { surface = "cli" }: { surface?: CleanEvent["surface"] } = {}) {
    this.project = project; this.client = client; this.t = at;
    this.emit("session.attached", { client_version: VERSION[client], surface }); this.emit("session.started", { reason: "startup" });
  }
  emit(kind: Kind, more: Partial<CleanEvent> = {}, source: Source = "hook", at = this.t) { this.out.push({ id: id("e", 24), project: this.project, client: this.client, source, kind, at: Math.round(at), session: this.key, ...more }); }
  turn(trigger: CleanEvent["trigger"] = "user") { this.t += between(400, 900); this.turnId = id("t"); this.emit("turn.started", { turn: this.turnId, trigger }); return this; }
  // 모델 요청 하나. Codex는 시작과 끝을 훅으로, Claude는 끝난 것만 OTel로 알려 준다.
  model(ms = between(900, 5200), { outcome = "completed", purpose = "sampling", usage = true, agent, attempt = 1, at = this.t + between(20, 90) }: ModelOptions = {}) {
    const claude = this.client === "claude", request = id("r"), input = between(800, 5200), cached = between(9000, 46_000), output = between(80, 900), tokens = outcome === "completed" && usage ? { input_tokens: claude ? input : input + cached, cached_tokens: cached, output_tokens: output, reasoning_tokens: claude ? null : Math.round(output * 0.4), ...(claude && { cache_write_tokens: between(0, 2400), cost_usd_micros: between(9000, 88_000) }) } : {};
    const shared = { turn: this.turnId, request, attempt: claude ? undefined : attempt, model: MODEL[this.client], ...(agent && { agent }) };
    if (!claude) this.emit("model.started", shared, "hook", at);
    this.emit("model.finished", { ...shared, outcome, purpose: claude ? purpose : undefined, duration_ms: claude ? ms : undefined, ttft_ms: claude && outcome === "completed" ? Math.round(ms * 0.35) : undefined, status_code: outcome === "failed" ? 529 : undefined, ...tokens }, claude ? "otel" : "hook", at + ms);
    this.t = at + ms; return this;
  }
  // 도구 호출 하나. wait: 승인을 기다린 시간, late: 실행 시간을 알려 주는 OTel이 오지 않음
  tool(name: string, ms = between(60, 2400), { outcome = "success", command, error_type, exit_code, agent, wait = 0, at = this.t + between(10, 60), same, end = true, otel = true }: ToolOptions = {}) {
    const claude = this.client === "claude", call = id("c"), shared = { turn: this.turnId, call, tool: name, ...(agent && { agent }) }, input = same ?? `${name}${serial}`, repeat = (this.seen.get(input) ?? 0) + 1, go = at + wait; this.seen.set(input, repeat);
    this.emit("tool.started", { ...shared, command, repeat }, "hook", at);
    if (wait) { this.emit("permission.requested", { turn: this.turnId, tool: name }, "hook", at + 25); this.emit("tool.decision", { turn: this.turnId, call, decision: outcome === "denied" ? "reject" : "accept", decided_by: outcome === "denied" ? "user_reject" : "user_temporary" }, "otel", go); }
    if (outcome === "denied") { this.t = go; return this; }
    if (!end) { this.t = go + ms; return this; }
    const bad = outcome === "error", failure = bad ? { error_type: error_type ?? (command ? "exit_code" : name.startsWith("mcp__") ? "mcp_error" : "tool_error"), exit_code: command && !error_type ? exit_code ?? 1 : undefined } : {};
    this.emit("tool.finished", { ...shared, outcome: !claude && !bad ? "unknown" : outcome, duration_ms: claude ? ms : undefined, evidence: bad && claude ? "PostToolUseFailure" : "PostToolUse", ...(claude && failure) }, "hook", go + ms + 25);
    if (otel) this.emit("tool.finished", { turn: claude ? this.turnId : undefined, call, tool: claude ? undefined : name, outcome, duration_ms: ms, evidence: "otel.tool_result", ...failure }, "otel", go + ms);
    this.t = go + ms + 30; return this;
  }
  // 백그라운드로 띄운 명령. 끝났다는 알림을 붙일 수 있게 호출의 ID를 준다.
  background(command: Command): string {
    const at = this.t + between(10, 60), call = id("c"), shared = { turn: this.turnId, call, tool: "Bash" }; this.emit("tool.started", { ...shared, command, repeat: 1 }, "hook", at);
    this.emit("tool.finished", { ...shared, outcome: "background", evidence: "PostToolUse" }, "hook", at + 40); this.t = at + 40; return call;
  }
  end(outcome: CleanEvent["outcome"] = "completed", more: Partial<CleanEvent> = {}) { this.t += between(60, 200); this.emit("turn.ended", { turn: this.turnId, outcome, ...more }); return this; }
  close() { this.t += between(2000, 30_000); this.emit("session.closed", {}, "collector"); return this; }
}

const WORK: Record<Client, readonly (readonly [string, Command?])[]> = {
  claude: [["Read"], ["Read"], ["Grep"], ["Glob"], ["Edit"], ["Bash", "test"], ["Bash", "git"], ["Bash", "build"], ["Bash", "search"], ["mcp__docs__search"], ["Write"]],
  codex: [["shell", "read"], ["shell", "search"], ["shell", "test"], ["shell", "git"], ["shell", "lint"], ["apply_patch"], ["mcp__docs__search"], ["mcp__docs__read"]],
};
const LENGTH: Partial<Record<Command, Size>> = { test: [3000, 42_000], build: [6000, 58_000], install: [4000, 31_000], lint: [1200, 9000], git: [60, 700], search: [40, 500], read: [30, 200] };
const step = (s: Session) => { const [name, command] = pick(WORK[s.client]), bad = rnd() < (command === "test" ? 0.24 : command === "build" ? 0.14 : name === "mcp__docs__search" ? 0.12 : 0.02); return s.tool(name, between(...((command && LENGTH[command]) ?? (name.startsWith("mcp__") ? [300, 4200] as const : [15, 260] as const))), { command, outcome: bad ? "error" : "success" }); };
const ordinary = (s: Session, tools: number) => { s.turn().model(); for (let i = 0; i < tools; i++) { step(s); if (rnd() < 0.7) s.model(); } return s.model().end(); };
const history = (project: string, client: Client, at: number, size: Size) => { const s = new Session(project, client, at); for (let i = between(1, 4); i > 0; i--) { ordinary(s, between(...size)); s.t += between(20_000, 6 * MIN); } return s.close(); };

// 설계 문서의 예시. 두 번째 턴이 12.4초이고, docs.search가 4.2초씩 두 번 실패한 뒤 세 번째에 성공한다.
export function example(project: string, at: number) {
  const s = new Session(project, "codex", at - 4 * MIN), out = "mcp__docs__search"; ordinary(s, 6);
  s.t = at; s.turnId = id("t"); s.emit("turn.started", { turn: s.turnId, trigger: "user" });
  s.model(900, { at: at + 60 }).tool(out, 4200, { outcome: "error", at: at + 1000, same: "q" }).model(230, { at: at + 5240 }).tool(out, 4200, { outcome: "error", at: at + 5500, same: "q" }).model(240, { at: at + 9730 }).tool(out, 800, { at: at + 10_000, same: "q" }).model(1500, { at: at + 10_850 });
  s.emit("turn.ended", { turn: s.turnId, outcome: "completed" }, "hook", at + 12_400); s.t = at + 12_400; s.turnAt = at; return s;
}
// 드문 상태를 한 턴에 모은 것: 승인 대기, 거절, 백그라운드, 하위 에이전트, 겹친 호출, 구간 미확인, 토큰 누락, 요청 실패
function unusual(project: string, at: number) {
  const s = new Session(project, "claude", at, { surface: "desktop" }), agent = id("a"); s.turn().model(2100);
  const from = s.t; s.tool("Read", 180, { at: from + 40 }); s.tool("Grep", 420, { at: from + 45 }); s.tool("mcp__docs__search", 6200, { at: from + 50 }); s.tool("mcp__shop_api__find_orders", 4800, { at: from + 2100 });
  s.model(1800, { usage: false }).tool("Bash", 5200, { command: "install", wait: 9400 }).model(700, { outcome: "failed" }).model(2600);
  s.tool("Bash", 0, { command: "network", wait: 6100, outcome: "denied" }).model(1500); const job = s.background("run"); s.model(1300);
  s.emit("agent.started", { turn: s.turnId, agent, agent_type: "Explore" }); s.tool("Agent", 14_000, { at: s.t + 20 }); const back = s.t; s.t = back - 13_800;
  s.model(1500, { agent }).tool("Glob", 60, { agent }).tool("Read", 90, { agent }).tool("Read", 110, { agent }).model(2400, { agent }).tool("Grep", 340, { agent, outcome: "error" }).model(2900, { agent }); s.emit("agent.ended", { turn: s.turnId, agent, agent_type: "Explore" });
  s.t = back; s.model(2000); s.emit("tool.finished", { turn: s.turnId, call: id("c"), tool: "mcp__docs__read", outcome: "success", evidence: "PostToolUse" }, "hook", s.t + 200); s.t += 300;
  s.tool("Bash", 21_000, { command: "test", outcome: "error", same: "t" }).model(3100).tool("Edit", 40).tool("Bash", 19_400, { command: "test", outcome: "error", same: "t" }).model(2800).tool("Edit", 35).tool("Bash", 20_100, { command: "test", same: "t" }).model(2400);
  s.end(); s.model(1700, { purpose: "auxiliary", at: s.t + 900 });
  s.t += 21_000; s.turnId = id("t"); s.emit("tool.background_ended", { turn: s.turnId, call: job, outcome: "success", evidence: "task-notification" }); s.model(2300).end(); return s; // 백그라운드 명령이 끝났다는 알림은 새 턴을 연다
}
// 규칙에 걸리는 것을 모은 세션: 서버가 연달아 실패한 턴, 같은 입력을 되풀이하다 승인을 오래 기다린 턴, 오류로 끝난 턴
function troubled(project: string, at: number) {
  const s = new Session(project, "claude", at); s.turn().model(1800);
  for (let i = 0; i < 4; i++) s.tool("mcp__shop_api__find_orders", 30_000, { outcome: "error", error_type: "timeout" }).model(1500);
  s.tool("mcp__docs__search", 900).model(2600).end(); s.t += 40_000;
  s.turn().model(1600); for (let i = 0; i < 7; i++) s.tool("mcp__shop_api__get_status", 240, { same: "status" }).model(1100);
  s.tool("Bash", 3200, { command: "install", wait: 7 * MIN }).model(2100).end(); s.t += 30_000;
  s.turn().model(1900).tool("Read", 60).model(800, { outcome: "failed" }).end("error", { error_type: "rate_limit" }); return s;
}
// 직접 만든 서버(shop_api)가 알려 준 내부 단계. 성공한 호출에는 바깥 단계 하나와 안쪽 단계 둘이 있고, 한 번은 어느 호출인지 모른다.
function inside(sessions: Session[]) {
  const steps: Step[] = [], add = (project: string, call: string | null, name: string, at: number, ms: number, more: Partial<Step> = {}) => { const step = id("i", 24); steps.push({ step, project, call, name, at: Math.round(at), duration_ms: Math.round(ms), outcome: "success", ...more }); return step; };
  for (const s of sessions) for (const e of s.out) {
    if (e.source !== "otel" || e.kind !== "tool.finished" || !s.out.some((x) => x.call === e.call && x.tool?.startsWith("mcp__shop_api__"))) continue;
    const ms = e.duration_ms!, from = e.at - ms, call = e.call!, bad: Partial<Step> = e.outcome === "error" ? { outcome: "error", error_type: "TimeoutError" } : {}, top = add(s.project, call, "request", from + 4, ms - 8, bad);
    add(s.project, call, "auth.check", from + 6, 18, { parent: top }); add(s.project, call, "database.search", from + 26, ms * 0.8, { parent: top, ...bad }); if (!bad.outcome) add(s.project, call, "render", from + 30 + ms * 0.8, ms * 0.08, { parent: top });
  }
  if (steps[0]) add(steps[0].project, null, "cache.warm", steps[0].at - 60_000, 340);
  return steps;
}
// 호출이 많은 턴
function long(project: string, at: number, calls: number) {
  const s = new Session(project, "claude", at); s.turn().model(); let n = 0; const quick: readonly (readonly [string, Command?])[] = [["Read"], ["Grep"], ["Edit"], ["Bash", "test"], ["Bash", "git"], ["mcp__docs__search"]];
  while (n < calls) { for (let i = between(1, 4); i > 0; i--, n++) { const [name, command] = pick(quick); s.tool(name, command === "test" ? between(1500, 7000) : between(20, 500), { command, outcome: rnd() < 0.018 ? "error" : "success", at: s.t + between(5, 30) }); } s.model(between(700, 3200)); }
  return s.end();
}

// 호출마다 남길 것이 많은 긴 턴. 에이전트에게 주는 답이 가장 커지는 경우다
export function heavy(project: string, at: number) {
  const s = new Session(project, "claude", at).turn(); for (let i = 0; i < 70; i++) s.tool(`mcp__long_server_name_${i % 24}__find_matching_records`, 1200 + i, { outcome: "error", wait: 3000, same: `h${i % 24}` }).model(900);
  return s.end().close();
}

// 공개 데모와 문서의 그림에 쓰는 때. 언제 만들어도 같은 기록이 나온다.
export const DEMO_AT = new Date(2026, 11, 31, 15, 20).getTime();

// 시험용 폴더에 설정과 저장소를 만든다. 지난 기록은 그 시각에 받은 것처럼 넣어서 보존 기간이 지난 날은 합계로 접히게 한다.
export function seed(home: string, { port, now = Date.now(), days = 24 }: { port: number; now?: number; days?: number }) {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); mkdirSync(home, { recursive: true }); state = 20261229; serial = 0;
  const config = createConfig(port), [docs, shop, notes] = ["docs-kit", "shop-api", "release-notes"].map((name, i) => { const p = addProject(config, join(home, "folders", name), name); p.created_at = now - (days + 1) * DAY + i * MIN; return p; }) as [Config["projects"][0], Config["projects"][0], Config["projects"][0]]; writeConfig(home, config);
  for (const client of ["claude", "codex"] as const) writeState(home, client, { files: [], node: "", intake: "", installed_at: now - days * DAY }); // 연결된 것으로 보이게만 한다. 사용자의 설정은 건드리지 않는다
  const list: Session[] = [], midnight = new Date(now).setHours(0, 0, 0, 0), work = (day: number) => midnight - day * DAY + between(9 * HOUR, 19 * HOUR);
  for (let i = 0; i < 41; i++) list.push(history(docs.id, pick(["codex", "codex", "claude"] as const), work(1 + Math.floor((41 - i) * days / 42)), [6, 40]));
  for (let i = 0; i < 26; i++) list.push(history(shop.id, pick(["claude", "claude", "codex"] as const), work(1 + Math.floor((26 - i) * (days - 3) / 27)), [8, 60]));
  for (let i = 0; i < 9; i++) list.push(history(notes.id, "claude", work(1 + (9 - i) * 2), [1, 5]));
  const big = long(shop.id, now - 5 * HOUR, 420).close(), stopped = new Session(notes.id, "claude", now - 95 * MIN); ordinary(stopped, 3); stopped.turn().model().tool("Bash", 21_000, { command: "build", end: false }); stopped.emit("turn.ended", { turn: stopped.turnId, outcome: "interrupted" }); stopped.close();
  const odd = unusual(shop.id, now - 38 * MIN), demo = example(docs.id, now - 6 * MIN); list.push(big, stopped, odd, demo);
  const bad = troubled(shop.id, now - 70 * MIN).close(); list.push(bad);

  let clock = 0; const store = new Store(paths(home).db, () => clock); store.syncProjects(config.projects);
  for (const s of list.sort((a, b) => a.out[0]!.at - b.out[0]!.at)) { clock = Math.min(now, s.out.at(-1)!.at + 1000); store.append(s.out); }
  store.addGap(now - 2 * DAY, now - 2 * DAY + 47 * MIN); store.addGap(odd.out[0]!.at + 61_000, odd.out[0]!.at + 74_000, 3); store.setMeta("alive_at", now); clock = now; const folded = store.purge(); store.addSteps(inside([odd, bad])); store.close();
  return { config, projects: { docs: docs.id, shop: shop.id, notes: notes.id }, sessions: { example: demo, unusual: odd, long: big, stopped, troubled: bad }, folded, total: list.length };
}

// ── 견본 띄우기 ── 진짜 수집기를 임시 폴더에 띄운다. 사용자의 설정과 기록은 쓰지 않고, 끝나면 임시 폴더를 지운다.
const LIVE: readonly (readonly [string, number, Command?])[] = [["Read", 90], ["Grep", 240], ["Edit", 60], ["Bash", 5200, "test"], ["mcp__docs__search", 2100], ["Bash", 400, "git"]];
export async function startDemo(wanted?: number) {
  const port = await pickPort(wanted ?? 47_611); if (wanted !== undefined && port !== wanted) throw new Error(`포트 ${wanted}을 다른 프로그램이 쓰고 있습니다.`);
  const home = join(tmpdir(), "loopscope-demo", String(port)), { config, projects } = seed(home, { port }), collector = await startCollector({ home }), stopped = new AbortController(); // 갑자기 꺼져 남은 폴더는 같은 포트로 다시 켤 때 지운다
  const wait = (ms: number) => new Promise<void>((ok) => { if (stopped.signal.aborted) return ok(); const t = setTimeout(ok, ms); stopped.signal.addEventListener("abort", () => { clearTimeout(t); ok(); }, { once: true }); });
  // 이미 지난 시각의 것까지만 보내서, 실행 중인 호출은 끝날 때까지 실행 중으로 보이게 한다.
  const feed = async (s: Session) => {
    for (const e of s.out.splice(0)) {
      if (e.at > Date.now()) await wait(e.at - Date.now());
      if (stopped.signal.aborted) return;
      if (e.source !== "hook") collector.store.append([e]);
      else await fetch(`http://127.0.0.1:${port}/ingest`, { method: "POST", headers: { "content-type": "application/json", [HEADER]: config.key }, body: JSON.stringify({ intake: "00000000000000aa", client: s.client, sessions: [s.key], events: [e] }), signal: stopped.signal });
    }
  };
  // 진행 중인 세션 하나. 세 턴을 마치면 새 세션을 연다.
  const live = async () => {
    while (!stopped.signal.aborted) {
      const s = new Session(projects.shop, "claude", Date.now());
      for (let turn = 0; turn < 3 && !stopped.signal.aborted; turn++) {
        s.t = Date.now(); s.turn(); await feed(s);
        for (let i = 0; i < 12 && !stopped.signal.aborted; i++) {
          const [name, ms, command] = LIVE[(turn * 5 + i) % LIVE.length]!;
          s.t = Math.max(s.t, Date.now()); s.model(1200 + (i % 4) * 500); await feed(s); s.tool(name, ms, { command, outcome: i % 5 === 3 ? "error" : "success", otel: false }); await feed(s);
        }
        s.end(); await feed(s); await wait(15_000);
      }
    }
  };
  const running = live().catch(() => {}); // 멈출 때 보내던 요청이 끊긴다. 화면은 이 세션이 없어도 볼 수 있다
  return {
    port, url: () => invite(config),
    async stop() {
      stopped.abort(); await running; await collector.stop(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      try { rmdirSync(dirname(home)); } catch { /* 다른 포트로 띄운 견본이 쓰고 있다 */ }
    },
  };
}
