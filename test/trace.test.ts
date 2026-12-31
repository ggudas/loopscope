// 계측 SDK. 감싼 일의 결과가 달라지지 않는지, 기록하면 안 될 때 아무것도 남기지 않는지가 먼저다.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { TurnDetail } from "../src/api.ts";
import { paths, readConfig, writeConfig } from "../src/config.ts";
import { pseudonymizer } from "../src/ids.ts";
import { createTrace } from "../src/trace.ts";
import { Reader } from "../src/query.ts";
import { tempDir, until } from "./helpers.ts";
import { count, lab, type Collector } from "./lab.ts";

type Lab = Awaited<ReturnType<typeof lab>>;
const at = (L: Lab, dir = L.folder) => createTrace(() => ({ home: L.home, dir })), claude = (id: string) => ({ _meta: { "claudecode/toolUseId": id, progressToken: 1 } }), wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const rows = (c: Collector) => (c.store.db.prepare("SELECT * FROM steps ORDER BY at, duration_ms DESC, name").all() as Record<string, string | number | null>[]).map((r) => ({ ...r })), call = (L: Lab, id: string) => pseudonymizer(Buffer.from(L.config.secret, "hex"))("c", id);
const written = (L: Lab) => L.files().map((f) => readFileSync(join(paths(L.home).outbox, f), "utf8")).join("");

describe("감싼 일은 그대로다", () => {
  const each = async (test: (trace: ReturnType<typeof createTrace>) => unknown) => { const L = await lab(); for (const t of [at(L), at(L, tempDir()), createTrace(() => { throw new Error("고장"); })]) await test(t); return L; }; // 기록할 때, 기록하지 않을 때, 계측이 고장 났을 때
  test("결과와 오류를 바꾸지 않고, 한 번만 실행한다", () => each(async (trace) => {
    let ran = 0; const value = { rows: [1] }, error = new TypeError("비밀"); expect(trace("a", () => (ran++, value))).toBe(value); expect(ran).toBe(1); expect(trace("a", () => undefined)).toBe(undefined); expect(trace("a", () => null)).toBe(null);
    const later = trace("a", async () => { ran++; await wait(5); return value; }); expect(later).toBeInstanceOf(Promise); expect(await later).toBe(value); expect(ran).toBe(2);
    expect(() => trace("a", () => { throw error; })).toThrow(error); await expect(trace("a", async () => { await wait(1); throw error; })).rejects.toBe(error); await expect(trace("a", () => Promise.reject(undefined))).rejects.toBe(undefined); // eslint-disable-line
    let thens = 0; const query = { then: (ok: (v: number) => void) => { thens++; setTimeout(ok, 5, 7); } }; expect(await trace("a", () => query as unknown as Promise<number>)).toBe(7); expect(thens).toBe(1); // then을 부를 때마다 실행되는 쿼리 빌더
    const wild = new Proxy({}, { get: (_, k) => { if (k === "then") return undefined; throw new Error("건드리면 안 됨"); } }); expect(trace("a", () => wild)).toBe(wild); expect(() => trace("a", () => { throw wild; })).toThrow(); // 값을 들여다보다 오류가 나도 마찬가지다
  }));
  test("이름과 넘겨준 것이 이상해도 일은 한다", () => each((trace) => { for (const [name, request] of [["", null], [undefined, 5], ["x".repeat(500), "x"], ["a b", { _meta: null }], ["a", { get _meta() { throw new Error("x"); } }], [{}, { mcpReq: {} }]] as unknown as [string, unknown][]) expect(trace(name, () => 1, request)).toBe(1); }));
  test("나란히 돌거나 안에서 다시 불러도 서로 섞이지 않는다", () => each(async (trace) => {
    const job = (n: number): Promise<number> => trace("job", async () => { await wait(Math.random() * 10); return n ? n + await job(n - 1) : 0; }); expect(await Promise.all(Array.from({ length: 30 }, (_, i) => job(i % 5)))).toEqual(Array.from({ length: 30 }, (_, i) => [0, 1, 3, 6, 10][i % 5]));
  }));
});

describe("남기는 것", () => {
  test("안쪽 단계와 결과를 부른 호출에 잇는다. 두 제품과 SDK의 두 버전이 주는 모양을 모두 받는다", async () => {
    const L = await lab(), c = await L.start(), trace = at(L), shapes = [claude("k0"), { mcpReq: claude("k1") }, { params: claude("k2") }, claude("k3")._meta, { _meta: { callId: "k4" } }];
    await Promise.all(shapes.map((request, i) => trace(`request.${i}`, async () => { trace("auth", () => 1); await trace("주문.검색", async () => { await wait(20); await trace("fetch", () => wait(5)); }); }, request)));
    await until(() => count(c, "steps") === 20); const all = rows(c); for (const i of [0, 1, 2, 3, 4]) {
      const mine = all.filter((r) => r.call === call(L, `k${i}`)), of = (name: string) => mine.find((r) => r.name === name)!, root = of(`request.${i}`); expect(mine).toHaveLength(4); expect(root).toMatchObject({ project: L.project.id, parent: null, outcome: "success", error_type: null, missed: null });
      expect([of("auth").parent, of("주문.검색").parent, of("fetch").parent]).toEqual([root.step, root.step, of("주문.검색").step]); expect(root.duration_ms).toBeGreaterThanOrEqual(of("주문.검색").duration_ms as number); expect(of("주문.검색").duration_ms).toBeGreaterThanOrEqual(20); expect(Math.abs((root.at as number) - Date.now())).toBeLessThan(10_000);
    }
    await until(() => L.files().length === 0); // 저장했다는 답을 받은 뒤에 파일을 지운다
  });
  test("실패는 오류의 종류만 남긴다. 던진 오류, 거절된 Promise, isError로 답한 결과를 모두 실패로 본다", async () => {
    const L = await lab(), c = await L.start(), trace = at(L), fail = (name: string, e: unknown) => trace(name, async () => { throw e; }).catch(() => {}); class NotFound extends Error {} class Named extends Error { override name = "QuotaError"; }
    await trace("root", async () => {
      try { trace("sync", () => { throw new RangeError("비밀"); }); } catch { /* 시험 */ } await fail("code", Object.assign(new Error("connect ECONNREFUSED 10.0.0.7"), { code: "ECONNREFUSED" })); await fail("class", new NotFound("비밀")); await fail("named", new Named("비밀")); await fail("abort", AbortSignal.abort().reason);
      await fail("word", "비밀 문자열"); await fail("odd", Object.assign(new Error("x"), { name: "비밀이 든 이름" })); await fail("db", Object.assign(new Error("x"), { code: "23505" })); trace("told", () => ({ isError: true, content: [{ type: "text", text: "비밀" }] })); trace("fine", () => ({ isError: false }));
    }, claude("비밀-호출"));
    await until(() => count(c, "steps") === 11); expect(Object.fromEntries(rows(c).map((r) => [r.name, [r.outcome, r.error_type]]))).toEqual({ root: ["success", null], sync: ["error", "RangeError"], code: ["error", "ECONNREFUSED"], class: ["error", "NotFound"], named: ["error", "QuotaError"], abort: ["error", "AbortError"], word: ["error", "other"], odd: ["error", "(가려짐)"], db: ["error", "Error"], told: ["error", "mcp_error"], fine: ["success", null] });
    const kept = readdirSync(L.home).filter((f) => f.startsWith("loopscope.db")).map((f) => readFileSync(join(L.home, f)).toString("latin1")).join(""); for (const secret of ["비밀", "10.0.0.7", "비밀-호출"]) expect(kept.includes(Buffer.from(secret).toString("latin1")), secret).toBe(false);
  });
  test("코드에 고정된 말로 보이지 않는 이름은 가린다", async () => {
    const L = await lab(), c = await L.start(), trace = at(L); for (const name of ["db.query", "주문_조회", "SELECT * FROM users", "https://example.com/x", "sk-ant-api03-AbCdEf0123456789", "a".repeat(65), ""]) trace(name, () => 0); await until(() => count(c, "steps") === 7);
    expect(rows(c).map((r) => r.name).sort()).toEqual(["(가려짐)", "(가려짐)", "(가려짐)", "(가려짐)", "(가려짐)", "db.query", "주문_조회"]);
  });
  test("너무 많은 안쪽 단계는 저장하지 않고 수를 남긴다", async () => {
    const L = await lab(), c = await L.start(), trace = at(L); trace("loop", () => { for (let i = 0; i < 1300; i++) trace("item", () => i); }, claude("many")); await until(() => count(c, "steps") === 1001); expect(rows(c).find((r) => r.name === "loop")).toMatchObject({ missed: 300, call: call(L, "many") }); expect(rows(c).filter((r) => r.missed)).toHaveLength(1);
    trace("deep", () => { for (let i = 0; i < 700; i++) trace("outer", () => trace("inner", () => { if (i === 699) trace("request", () => 0, claude("other")); })); }, claude("nested")); await until(() => count(c, "steps") === 2003); // 넘친 단계의 안쪽도 세고, 그 안에서 받은 다른 호출은 남긴다
    expect(rows(c).find((r) => r.name === "deep")).toMatchObject({ missed: 400 }); expect(rows(c).find((r) => r.name === "request")).toMatchObject({ parent: null, call: call(L, "other"), missed: null });
  });
  test("화면에서 그 호출에 붙는다", async () => {
    const L = await lab(), c = await L.start(), trace = at(L), s = L.session("one"); for (const e of [{ hook_event_name: "UserPromptSubmit" }, { hook_event_name: "PreToolUse", tool_use_id: "k", tool_name: "mcp__shop__find", tool_input: {} }]) s.hook(e);
    await trace("request", () => trace("db", () => wait(10)), claude("k")); for (const e of [{ hook_event_name: "PostToolUse", tool_use_id: "k", tool_name: "mcp__shop__find", duration_ms: 12 }, { hook_event_name: "Stop" }]) s.hook(e);
    await until(() => count(c, "turns", "outcome = 'completed'") === 1 && count(c, "steps") === 2); const q = new Reader(c.store.db), d = q.turn([L.project.id], s.intake.sessions()[0]!, "latest", { limit: 100 }) as TurnDetail; expect(d.calls[0]).toMatchObject({ name: "mcp__shop__find", steps: [{ name: "request", under: null }, { name: "db", under: expect.stringMatching(/^i_/) }] }); expect(d.calls[0]!.more_steps).toBeUndefined();
  });
  test("같은 순간에 시작한 단계도 시작한 순서대로 나온다", async () => {
    const L = await lab(), c = await L.start(), trace = at(L), s = L.session("one"); for (const e of [{ hook_event_name: "UserPromptSubmit" }, { hook_event_name: "PreToolUse", tool_use_id: "k", tool_name: "mcp__shop__find", tool_input: {} }]) s.hook(e);
    const names = Array.from({ length: 12 }, (_, i) => `s${i}`); trace("request", () => { for (const n of names) trace(n, () => trace(`${n}.in`, () => 0)); }, claude("k")); await until(() => count(c, "steps") === 25 && count(c, "calls") === 1);
    expect(((new Reader(c.store.db)).turn([L.project.id], s.intake.sessions()[0]!, "latest", { limit: 100 }) as TurnDetail).calls[0]!.steps!.map((x) => x.name)).toEqual(["request", ...names.flatMap((n) => [n, `${n}.in`])]);
  });
});

describe("언제 남기나", () => {
  test("기록하지 않는 폴더에서는 파일도 만들지 않는다", async () => {
    const L = await lab(), none = join(tempDir(), "없는-폴더"), run = async (home: string, dir: string) => { const trace = createTrace(() => ({ home, dir })); await trace("a", () => trace("b", () => wait(1)), claude("k")); };
    await run(L.home, tempDir()); await run(none, L.folder); expect(existsSync(none)).toBe(false); writeConfig(L.home, { ...readConfig(L.home)!, paused_at: Date.now() - 1 }); await run(L.home, L.folder); writeConfig(L.home, { ...readConfig(L.home)!, paused_at: null, projects: [{ ...L.project, off_at: Date.now() - 1 }] }); await run(L.home, L.folder); writeFileSync(paths(L.home).config, "{"); await run(L.home, L.folder); expect(L.files()).toEqual([]);
  });
  test("도중에 끄면 그때부터 멈추고, 다시 켜면 이어진다", async () => {
    const L = await lab(), trace = at(L), off = (v: number | null) => writeConfig(L.home, { ...readConfig(L.home)!, projects: [{ ...L.project, off_at: v }] }); trace("first", () => 0);
    await trace("cut", async () => { trace("inner", () => 0); off(Date.now()); await wait(5); }); trace("hidden", () => 0); off(null); trace("last", () => 0); const text = written(L); expect(text).toContain('"first"'); expect(text).toContain('"last"'); expect(text).not.toMatch(/"(cut|inner|hidden)"/);
  });
  test("수집기가 꺼져 있으면 파일에 남겼다가 켤 때 들어온다", async () => {
    const L = await lab(), trace = at(L); for (let i = 0; i < 5; i++) trace("request", () => trace("db", () => 0), claude(`k${i}`)); expect(L.files().length).toBe(1); expect(L.files()[0]).toMatch(/^steps-[0-9a-f]{16}-0\.ndjson$/);
    const c = await L.start(); await until(() => count(c, "steps") === 10); await until(() => L.files().length === 0);
  });
  test("단계가 넘쳐도 훅이 남긴 기록을 밀어내지 않는다", async () => {
    const L = await lab(), s = L.session("one"), trace = at(L); s.hook({ hook_event_name: "UserPromptSubmit" }); const hooks = L.files(); for (let n = 0; n < 16; n++) trace("loop", () => { for (let i = 0; i < 1000; i++) trace(`item.${"x".repeat(40)}`, () => i); });
    const size = L.files().filter((f) => f.startsWith("steps-")).reduce((n, f) => n + readFileSync(join(paths(L.home).outbox, f)).length, 0); expect(size).toBeLessThan(2.8 * 1024 * 1024); expect(L.files()).toEqual(expect.arrayContaining(hooks)); const lost = readFileSync(join(paths(L.home).outbox, "lost.ndjson"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { lost: number }).lost); expect(lost.reduce((a, b) => a + b, 0)).toBeGreaterThan(1000);
  });
  test("오래 도는 바깥 단계는 끝나기 전에도 나눠 적고, 그 안에서 받은 다른 호출은 따로 시작한다", async () => {
    const L = await lab(), c = await L.start(), trace = at(L); let stop = () => {}; const serving = trace("serve", async () => { for (const id of ["k1", "k2"]) await trace("request", () => trace("db", () => wait(3)), claude(id)); for (let i = 0; i < 250; i++) trace("tick", () => 0); await new Promise<void>((ok) => { stop = ok; }); });
    await until(() => count(c, "steps") >= 204); const seen = rows(c); expect(seen.filter((r) => r.name === "request").map((r) => [r.call, r.parent])).toEqual([[call(L, "k1"), null], [call(L, "k2"), null]]); expect(seen.filter((r) => r.name === "tick")).toHaveLength(200); expect(seen.some((r) => r.name === "serve")).toBe(false);
    stop(); await serving; await until(() => count(c, "steps") === 255); const top = rows(c).find((r) => r.name === "serve")!; expect(top.call).toBe(null); expect(rows(c).filter((r) => r.name === "tick").every((r) => r.parent === top.step)).toBe(true);
  });
  test("바깥 단계가 끝난 뒤에 끝난 안쪽 단계도 남는다", async () => {
    const L = await lab(), c = await L.start(), trace = at(L); let late: Promise<void> | undefined; await trace("request", async () => { late = trace("later", () => wait(40)); }, claude("k")); await until(() => count(c, "steps") === 1); await late; await until(() => count(c, "steps") === 2);
    const [root, later] = ["request", "later"].map((n) => rows(c).find((r) => r.name === n)!); expect(later).toMatchObject({ parent: root!.step, call: call(L, "k") }); expect(later!.duration_ms).toBeGreaterThanOrEqual(35);
  });
});
