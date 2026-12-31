// 직접 만든 MCP 서버나 스크립트가 안에서 한 일을 재는 계측. 다른 프로그램이 loopscope 패키지에서 가져다 쓰는 것은 이 파일의 trace 하나다.
// 단계의 이름, 시작한 시각, 걸린 시간, 성공 여부, 오류의 종류만 남긴다. 인자와 결과, 오류 문구는 저장하지도 보내지도 않는다.
import { AsyncLocalStorage } from "node:async_hooks";
import { homePath, isActive, paths, watchConfig, type Config, type Project } from "./config.ts";
import { HIDDEN, isName, isStepName, type Step } from "./events.ts";
import { looksSecret } from "./filter.ts";
import { pseudonymizer, randomStepKey } from "./ids.ts";
import { Outbox } from "./outbox.ts";
import { findProject } from "./project.ts";

const MOST = 1000; // 바깥 단계 하나가 남기는 안쪽 단계의 수. 넘으면 저장하지 않고 수만 센다
const TOGETHER = 200, WAIT_MS = 2_000; // 바깥 단계가 끝날 때 한꺼번에 적는다. 오래 걸리면 이만큼 쌓이거나 지났을 때 먼저 적는다
const STEPS_BYTES = 2 * 1024 * 1024; // 수집기가 꺼져 있을 때 단계가 차지할 수 있는 크기. 훅이 남긴 기록을 밀어내지 않도록 따로 센다

interface Root { key: string; rows: Step[]; made: number; missed: number; at: number; isOver: boolean }
interface Span { id: string; name: string; project: string; call: string | null; parent: string | null; at: number; from: number; root: Root; isExtra?: true } // isExtra: 넘쳐서 저장하지 않는 단계. 그 안쪽 단계도 세려고 바깥 단계를 이어 준다

// MCP SDK가 처리기에 주는 둘째 인자(v1의 extra, v2의 ctx)나 요청의 params, _meta를 그대로 받는다. 두 제품은 여기에 호출 ID를 싣는다. 공식 문서에 없는 값이라 없을 수 있다.
function callId(request: unknown): unknown {
  const r = request as { _meta?: unknown; mcpReq?: { _meta?: unknown }; params?: { _meta?: unknown } } | null | undefined, meta = (r?._meta ?? r?.mcpReq?._meta ?? r?.params?._meta ?? r) as Record<string, unknown> | null | undefined;
  return meta?.["claudecode/toolUseId"] ?? meta?.callId;
}
const safe = (v: unknown, ok: (v: string) => boolean) => typeof v === "string" && ok(v) && !looksSecret(v) ? v : HIDDEN;
// 오류의 종류: ECONNREFUSED 같은 코드가 있으면 코드, 없으면 오류 클래스의 이름. 문구에는 원문이 섞이므로 읽지 않는다.
function kind(e: unknown): string {
  if (typeof e !== "object" || e === null) return "other";
  const { code, name } = e as { code?: unknown; name?: unknown }, made = (e as object).constructor?.name;
  return safe(typeof code === "string" && /^[A-Z][A-Z0-9_]{2,40}$/.test(code) ? code : name === "Error" && made ? made : name ?? made, isName);
}
const isThenable = (v: unknown): v is PromiseLike<unknown> => (typeof v === "object" || typeof v === "function") && v !== null && typeof (v as { then?: unknown }).then === "function";

/** @internal 시험에서는 저장 폴더와 일하는 폴더를 정해서 만든다. */
export function createTrace(place: () => { home: string; dir: string }): typeof trace {
  const spans = new AsyncLocalStorage<Span | null>(); // null: 기록하지 않기로 한 단계의 안쪽
  let read: (() => Config | null) | undefined, where = { home: "", dir: "" }, last: Config | null = null, project: Project | null = null, box: Outbox | undefined;
  // 지금 기록하는 프로젝트. 설정을 바깥 단계마다 다시 보므로 도중에 끄면 다음 단계부터 멈춘다.
  const current = () => {
    if (!read) { where = place(); read = watchConfig(where.home); }
    const c = read(); if (c !== last) { last = c; project = c && findProject(where.dir, c.projects); }
    return c && project && isActive(c, project.id) ? { config: c, project: project.id } : null;
  };
  const callOf = (config: Config, request: unknown) => pseudonymizer(Buffer.from(config.secret, "hex"))("c", callId(request));

  function begin(name: string, request: unknown): Span | null {
    const outer = spans.getStore(), started = (root: Root) => ({ id: `${root.key}${root.made.toString(16).padStart(6, "0")}`, name: safe(name, isStepName), at: Date.now(), from: performance.now(), root }); // 같은 순간에 시작한 단계도 ID의 순서가 시작한 순서다
    if (outer === null && request === undefined) return null;
    const now = outer && request === undefined ? null : current(), call = now && callOf(now.config, request);
    if (outer && (call === null || call === outer.call)) {
      if (outer.root.made >= MOST) { outer.root.missed++; return { ...outer, isExtra: true }; }
      outer.root.made++; return { ...started(outer.root), project: outer.project, call: outer.call, parent: outer.id };
    }
    // 바깥 단계가 없거나 다른 호출의 것이다. 서버를 켜는 일까지 감싸 두면 그 안에서 호출을 받는다. 새로 시작한다.
    return now && { ...started({ key: randomStepKey(), rows: [], made: 0, missed: 0, at: performance.now(), isOver: false }), project: now.project, call, parent: null };
  }
  function finish(span: Span | null, isError: boolean, value: unknown) {
    if (!span || span.isExtra) return;
    const t = performance.now(), { root, from, id, ...rest } = span;
    try {
      const told = !isError && typeof value === "object" && value !== null && (value as { isError?: unknown }).isError === true; // MCP 도구는 실패를 던지지 않고 결과에 적어서 돌려주기도 한다
      if (rest.parent === null) root.isOver = true;
      root.rows.push({ step: id, ...rest, duration_ms: Math.max(0, Math.round(t - from)), outcome: isError || told ? "error" : "success", error_type: isError ? kind(value) : told ? "mcp_error" : null, missed: rest.parent === null && root.missed ? root.missed : null });
      if (root.isOver || root.rows.length >= TOGETHER || t - root.at > WAIT_MS) { root.at = t; keep(root.rows.splice(0)); }
    } catch { /* 재지 못해도 일은 계속한다 */ }
  }
  function keep(rows: Step[]) {
    const now = current(); if (now?.project !== rows[0]?.project) return; // 그사이에 기록을 껐다
    box ??= new Outbox({ dir: paths(where.home).outbox, prefix: "steps-", totalBytes: STEPS_BYTES, isIdle: true, port: () => (read!() ?? now!.config).port, key: () => (read!() ?? now!.config).key, hello: () => ({ client: "server", sessions: [] }) });
    box.add(rows);
  }

  return <T>(name: string, work: () => T, request?: unknown): T => {
    let span: Span | null = null, result: T;
    try { span = begin(name, request); } catch { /* 설정을 읽지 못해도 일은 한다 */ }
    try { result = spans.run(span, work); } catch (e) { finish(span, true, e); throw e; }
    if (!isThenable(result)) { finish(span, false, result); return result; }
    const done = Promise.resolve(result); // Promise면 그대로고, then을 부를 때 일을 시작하는 값(쿼리 빌더)이면 한 번만 부른다
    return (span ? done.then((v) => { finish(span, false, v); return v; }, (e: unknown) => { finish(span, true, e); throw e; }) : done) as T;
  };
}

const real = createTrace(() => ({ home: homePath(), dir: process.env.CLAUDE_PROJECT_DIR || process.cwd() })); // 두 제품은 대화를 연 폴더에서 MCP 서버를 띄운다

/**
 * work를 실행하고 걸린 시간과 성공 여부를 LoopScope에 남깁니다. work의 결과나 오류를 그대로 돌려줍니다.
 *
 * 안에서 다시 부르면 안쪽 단계가 됩니다. MCP 도구의 처리기에서는 둘째 인자(v1의 `extra`, v2의 `ctx`)를 `request`로 넘겨야 화면에서 그 호출에 붙습니다.
 *
 * ```js
 * server.registerTool("find_orders", config, (args, extra) => trace("request", async () => {
 *   const rows = await trace("database.search", () => database.search(args.query));
 *   return answer(rows);
 * }, extra));
 * ```
 *
 * 이름, 시각, 걸린 시간, 성공 여부, 오류의 종류만 이 PC에 저장하고 인자와 결과, 오류 문구는 저장하지 않습니다.
 * LoopScope가 없거나 기록하지 않는 폴더에서는 work만 실행합니다. work가 Promise가 아닌 thenable을 돌려주면 Promise로 바꿔 돌려줍니다.
 *
 * @param name 단계의 이름. 글자와 숫자, `. _ : -`만 64자까지 쓸 수 있고, 그 밖의 이름은 가려집니다. 코드에 고정된 말을 쓰세요.
 */
export function trace<T>(name: string, work: () => T, request?: unknown): T { return real(name, work, request); }
