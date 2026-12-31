import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { CleanEvent } from "../src/events.ts";
import { Store, localDate } from "../src/store.ts";
import { A, C, PROJECT, R, SESSION, T, T0, demo, event, project, shuffled, tempDir } from "./helpers.ts";

const DAY = 86_400_000;
const opened: Store[] = []; afterAll(() => { for (const s of opened) try { s.close(); } catch { /* 이미 닫았다 */ } });
const open = (now = T0 + 60_000, file = join(tempDir(), "t.db")) => { let at = now; const s = new Store(file, () => at); opened.push(s); s.syncProjects([project()]); return { s, file, go: (t: number) => (at = t) }; };
const dump = (s: Store) => [...["sessions", "turns", "calls"].map((t) => `${t} ORDER BY key`), "alerts ORDER BY session, turn, rule, name, command"].map((t) => s.db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r })));
const calls = (s: Store) => s.db.prepare("SELECT * FROM calls ORDER BY started_at, key").all() as Record<string, unknown>[];
const turns = (s: Store) => s.db.prepare("SELECT * FROM turns ORDER BY started_at").all() as Record<string, unknown>[];
const run = (events: CleanEvent[]) => { const { s } = open(); s.append(events); return s; };

describe("마지막 작업의 신호", () => {
  const work = (at: number, turn: number, otel: boolean): CleanEvent[] => [event("turn.started", at, { client: "codex", turn: T(turn), trigger: "user" }), event("tool.finished", at + 50, { client: "codex", turn: T(turn), call: C(turn), tool: "Bash", outcome: otel ? "success" : "unknown", ...(otel && { source: "otel" as const, duration_ms: 5 }) }), event("turn.ended", at + 100, { client: "codex", turn: T(turn), outcome: "completed" })];
  test("마지막으로 끝난 턴에 OTel이 왔는지 알려 준다", () => {
    const { s, go } = open(T0 + 1_000), latest = () => s.summary(0).latest.map((x) => [x.client, x.ended_at, x.otel]);
    s.append(work(T0, 1, true)); expect(latest()).toEqual([]); // 신호가 늦게 올 수 있어 끝난 직후에는 판단하지 않는다
    go(T0 + 10_000); expect(latest()).toEqual([["codex", T0 + 100, 1]]);
    s.append(work(T0 + 20_000, 2, false)); go(T0 + 40_000); expect(latest()).toEqual([["codex", T0 + 20_100, 0]]);
    s.append(work(T0 + 50_000, 3, true)); go(T0 + 70_000); expect(latest()).toEqual([["codex", T0 + 50_100, 1]]);
  });
});

describe("호출과 턴 계산", () => {
  test("설계 문서의 예시: 12.4초 턴에서 3회 중 2회 실패, 마지막은 성공", () => {
    const s = run(demo()), [t] = turns(s), c = calls(s).filter((x) => x.type === "tool");
    expect(t).toMatchObject({ outcome: "completed", trigger: "user", tool_calls: 3, tool_errors: 2, requests: 4, requests_completed: 4, requests_with_usage: 4 });
    expect((t!.ended_at as number) - (t!.started_at as number)).toBe(12_400);
    expect(c.map((x) => [x.outcome, x.duration_ms, x.repeat])).toEqual([["error", 4200, 1], ["error", 4200, 2], ["success", 800, 3]]);
    expect(c.map((x) => [x.started_at, x.ended_at])).toEqual([[T0 + 1000, T0 + 5200], [T0 + 5500, T0 + 9700], [T0 + 10_000, T0 + 10_800]]);
  });
  test("Codex 토큰은 캐시를 뺀 입력으로 맞춘다", () => expect(turns(run(demo()))[0]).toMatchObject({ input_tokens: 800, cache_read_tokens: 4000, output_tokens: 160, reasoning_tokens: 100, cache_write_tokens: null, cost_usd_micros: null }));
  test("백그라운드 명령은 완료 알림이 오면 원래 호출에 붙고, 이어진 턴은 사용자 턴이 아니다", () => {
    const s = run([
      event("turn.started", T0, { turn: T(1), trigger: "user" }), event("tool.started", T0 + 10, { turn: T(1), call: C(1), tool: "Bash", command: "test" }),
      event("tool.finished", T0 + 20, { turn: T(1), call: C(1), tool: "Bash", outcome: "background", evidence: "PostToolUse" }), event("tool.finished", T0 + 20, { source: "otel", turn: T(1), call: C(1), outcome: "success", duration_ms: 10, evidence: "otel.tool_result" }),
      event("turn.ended", T0 + 100, { turn: T(1), outcome: "completed" }), event("tool.background_ended", T0 + 5000, { turn: T(2), call: C(1), outcome: "error", error_type: "exit_code", exit_code: 3, evidence: "task-notification" }), event("turn.ended", T0 + 5100, { turn: T(2), outcome: "completed" }),
    ]);
    expect(calls(s)).toHaveLength(1);
    expect(calls(s)[0]).toMatchObject({ turn: T(1), outcome: "error", exit_code: 3, background: 1, started_at: T0 + 10, ended_at: T0 + 5000, conflict: 0 });
    expect(turns(s).map((t) => [t.trigger, t.tool_calls, t.tool_errors])).toEqual([["user", 1, 1], ["background", 0, 0]]);
  });
  test("일하는 도중에 온 완료 알림과 사용자의 말은 턴의 시작으로 보지 않는다", () => {
    const say = (at: number) => event("turn.started", T0 + at, { turn: T(1), trigger: "user" }), notice = (at: number) => event("tool.background_ended", T0 + at, { turn: T(1), call: C(1), outcome: "success", evidence: "task-notification" });
    const tool = (n: number, at: number) => [event("tool.started", T0 + at, { turn: T(1), call: C(n), tool: "Bash" }), event("tool.finished", T0 + at + 10, { turn: T(1), call: C(n), tool: "Bash", outcome: n === 1 ? "background" : "success", evidence: "PostToolUse" })];
    const model = (at: number, ms: number) => event("model.finished", T0 + at + ms, { source: "otel", turn: T(1), request: R(1), outcome: "completed", duration_ms: ms });
    const seen = (...events: (CleanEvent | CleanEvent[])[]) => turns(run(events.flat())).map((t) => [t.trigger, (t.started_at as number) - T0, t.tool_calls]);
    expect(seen(say(0), tool(1, 100), tool(2, 200), notice(20_000), say(30_000), tool(3, 40_000))).toEqual([["user", 0, 3]]); // 같은 턴 ID로 온다
    expect(seen(tool(1, 100), tool(2, 200), notice(20_000), tool(3, 40_000))).toEqual([[null, 100, 3]]); // 도중에 등록해 시작을 보지 못한 턴
    expect(seen(model(0, 8_000), say(9_000), tool(2, 9_100))).toEqual([[null, 0, 1]]);
    expect(seen(notice(0), model(50, 300), say(20_000))).toEqual([["background", 0, 0]]);
    expect(seen(tool(2, 100), say(2_500), tool(3, 3_000))).toEqual([["user", 2_500, 2]]); // 세션의 첫 훅은 수집용 서버가 뜨느라 늦을 수 있다
  });
  test("끝나지 않은 호출은 근거가 있을 때만 닫는다", () => {
    const base = (outcome: "completed" | "interrupted" | "error", client: "claude" | "codex") => run([event("turn.started", T0, { client, turn: T(1), trigger: "user" }), event("tool.started", T0 + 10, { client, turn: T(1), call: C(1), tool: "Bash" }), event("turn.ended", T0 + 100, { client, turn: T(1), outcome })]);
    expect(calls(base("completed", "claude"))[0]!.outcome).toBe("not_run"); expect(calls(base("completed", "codex"))[0]!.outcome).toBe("unclosed");
    expect(calls(base("interrupted", "claude"))[0]!.outcome).toBe("interrupted"); expect(calls(base("error", "claude"))[0]!.outcome).toBe("unclosed");
    const denied = run([event("turn.started", T0, { turn: T(1), trigger: "user" }), event("tool.started", T0 + 10, { turn: T(1), call: C(1), tool: "Bash" }), event("tool.decision", T0 + 20, { source: "otel", turn: T(1), call: C(1), decision: "reject", decided_by: "user_reject" }), event("turn.ended", T0 + 100, { turn: T(1), outcome: "completed" })]);
    expect(calls(denied)[0]).toMatchObject({ outcome: "denied", decided_by: "user_reject" }); expect(turns(denied)[0]!.tool_errors).toBe(0);
  });
  test("진행 중인 턴은 실행 중으로 두고, 세션이 끊기거나 다음 턴이 시작되면 끝을 모름으로 바꾼다", () => {
    const { s } = open(), at = (n: number) => T0 + n;
    s.append([event("turn.started", at(0), { turn: T(1), trigger: "user" }), event("tool.started", at(10), { turn: T(1), call: C(1), tool: "Bash" })]);
    expect([turns(s)[0]!.outcome, calls(s)[0]!.outcome]).toEqual(["running", "running"]);
    s.append([event("session.closed", at(50), { source: "collector" })]); expect([turns(s)[0]!.outcome, calls(s)[0]!.outcome]).toEqual(["unclosed", "unclosed"]);
    s.append([event("turn.ended", at(40), { turn: T(1), outcome: "completed" })]); expect(turns(s)[0]!.outcome).toBe("completed"); // 종료 훅이 늦게 도착
    s.append([event("turn.started", at(100), { turn: T(2), trigger: "user" })]); expect(turns(s)[1]!.outcome).toBe("running");
    expect((s.db.prepare("SELECT closed_at FROM sessions").get() as { closed_at: unknown }).closed_at).toBeNull(); // 다시 열린 세션
    s.append([event("turn.started", at(200), { turn: T(3), trigger: "user" })]); expect(turns(s).map((t) => t.outcome)).toEqual(["completed", "unclosed", "running"]);
  });
  test("Codex가 API 오류로 끝난 턴은 추론임을 표시한다", () => {
    const codex = { client: "codex" as const, turn: T(1), request: R(1) }, { s } = open();
    s.append([event("turn.started", T0, { client: "codex", turn: T(1), trigger: "user" }), event("model.started", T0 + 10, { ...codex, attempt: 1 }), event("model.finished", T0 + 20, { ...codex, attempt: 1, outcome: "failed" })]);
    expect(turns(s)[0]).toMatchObject({ outcome: "error", inferred: 1, ended_at: T0 + 20 });
    s.append([event("model.started", T0 + 300, { ...codex, attempt: 2 })]); expect(turns(s)[0]).toMatchObject({ outcome: "running", inferred: 0 }); // 다시 시도했다
  });
  test("Codex 하위 에이전트의 턴은 사용자 턴과 구분하고 부모 턴을 닫지 않는다", () => {
    const x = { client: "codex" as const }, s = run([event("turn.started", T0, { ...x, turn: T(1), trigger: "user" }), event("turn.started", T0 + 100, { ...x, turn: T(2), trigger: "user" }), event("agent.started", T0 + 101, { ...x, turn: T(2), agent: A(1), agent_type: "worker" }), event("tool.started", T0 + 110, { ...x, turn: T(2), call: C(1), tool: "Bash" })]);
    expect(turns(s).map((t) => [t.trigger, t.outcome, t.agent])).toEqual([["user", "running", null], ["agent", "running", A(1)]]); expect(calls(s)[0]!.agent).toBe(A(1));
  });
  test("Codex 앱이 스스로 시작한 턴과 압축부터 한 턴의 시작을, 도중부터 본 턴과 구분한다", () => {
    const client = "codex" as const, x = { client, turn: T(1) }, at = (n: number) => T0 + n, say = (n: number) => event("turn.started", at(n), { ...x, trigger: "user" }), attach = (n: number) => event("session.attached", at(n), { client });
    const ask = (n: number, r: number, purpose = "sampling") => [event("model.started", at(n), { ...x, request: R(r), attempt: 1 }), event("model.finished", at(n + 10), { ...x, request: R(r), attempt: 1, outcome: "completed", purpose })];
    const begun = [attach(0), event("session.started", at(0), { client })], pack = [event("context.compacting", at(100), { ...x, reason: "auto" }), ...ask(101, 9, "foreground_compaction"), event("context.compacted", at(30_000), { ...x, reason: "auto" })];
    const seen = (...list: (CleanEvent | CleanEvent[])[]) => {
      const events = list.flat(), s = run(events), want = dump(s), t = turns(s).find((t) => t.key === T(1)); s.rebuild(); expect(dump(s)).toEqual(want);
      for (const order of [events, [...events].reverse(), shuffled(events, events.length)]) { const { s } = open(); for (const e of order) s.append([e]); expect(dump(s)).toEqual(want); } // 한 건씩 어떤 순서로 와도 같다
      return [t!.trigger, (t!.started_at as number) - T0];
    };
    expect(seen(begun, say(50), ask(100, 1))).toEqual(["user", 50]);
    expect(seen(begun, ask(100, 1))).toEqual(["other", 100]); // 예약 작업
    expect(seen(begun, ask(100, 1), say(2_000), ask(2_100, 2))).toEqual(["other", 100]); // 예약 작업 도중에 말을 더함
    expect(seen(attach(100), ask(100, 1))).toEqual([null, 100]); expect(seen(ask(100, 1))).toEqual([null, 100]); // 일하는 도중에 붙었거나, 언제 붙었는지 모름
    expect(seen(attach(-90_000), event("turn.ended", at(-80_000), { client, turn: T(2), outcome: "completed" }), attach(100), ask(100, 1))).toEqual([null, 100]); // 앱을 다시 켠 대화에 도중부터 붙음
    expect(seen(begun, pack, say(30_100), ask(30_200, 1))).toEqual(["user", 100]); // 압축이 끝난 뒤에 입력 훅이 온다
    expect(seen(begun, pack, ask(30_200, 1))).toEqual(["other", 100]);
    expect(seen(begun, pack.slice(0, 2))).toEqual([null, 100]); // 아직 압축하는 중이라 모른다
  });
  test("승인 요청은 열려 있는 같은 도구가 하나뿐일 때만 잇는다", () => {
    const ask = (n: number) => run([event("turn.started", T0, { turn: T(1), trigger: "user" }), ...Array.from({ length: n }, (_, i) => event("tool.started", T0 + 10, { turn: T(1), call: C(i), tool: "Bash" })), event("permission.requested", T0 + 20, { turn: T(1), tool: "Bash" })]);
    expect(calls(ask(1))[0]!.approval_at).toBe(T0 + 20); expect(calls(ask(2)).map((c) => c.approval_at)).toEqual([null, null]);
  });
  test("LoopScope 자신의 도구는 세지 않는다", () => expect(turns(run([event("turn.started", T0, { turn: T(1), trigger: "user" }), event("tool.started", T0 + 5, { turn: T(1), call: C(1), tool: "mcp__loopscope__list_sessions" }), event("tool.finished", T0 + 9, { source: "otel", turn: T(1), call: C(1), outcome: "success", duration_ms: 3, evidence: "otel.tool_result" })]))[0]!.tool_calls).toBe(0));
  test("훅과 OTel의 결과가 다르면 충돌로 표시한다", () => expect(calls(run([event("tool.started", T0, { turn: T(1), call: C(1), tool: "x" }), event("tool.finished", T0 + 9, { turn: T(1), call: C(1), tool: "x", outcome: "success", evidence: "PostToolUse" }), event("tool.finished", T0 + 9, { source: "otel", turn: T(1), call: C(1), outcome: "error", error_type: "mcp_error", duration_ms: 3, evidence: "otel.tool_result" })]))[0]).toMatchObject({ outcome: "error", conflict: 1 }));
  test("다른 세션이 같은 호출 번호를 써도 섞이지 않는다", () => {
    const other = `s_${"2".repeat(16)}`, s = run([event("tool.started", T0, { turn: T(1), call: C(1), tool: "a" }), event("tool.started", T0, { session: other, turn: T(1), call: C(1), tool: "b" })]);
    expect(calls(s).map((c) => c.name).sort()).toEqual(["a", "b"]);
  });
});

describe("순서와 중복", () => {
  test("뒤섞고 겹쳐 나눠 보내도 한 번에 넣은 결과와 같다", () => {
    const bg = [event("turn.started", T0 + 20_000, { client: "codex", turn: T(5), trigger: "user" }), event("model.started", T0 + 20_010, { client: "codex", turn: T(5), request: R(9), attempt: 1 }), event("model.finished", T0 + 20_020, { client: "codex", turn: T(5), request: R(9), attempt: 1, outcome: "failed" }), event("turn.started", T0 + 21_000, { client: "codex", turn: T(6), trigger: "user" }), event("agent.started", T0 + 21_001, { client: "codex", turn: T(6), agent: A(2) }), event("tool.started", T0 + 21_010, { client: "codex", turn: T(6), call: C(7), tool: "Bash" }), event("tool.finished", T0 + 21_050, { client: "codex", source: "otel", call: C(8), tool: "Bash", outcome: "success", duration_ms: 5, evidence: "otel.tool_result" })];
    const all = [...demo(), ...bg], want = dump(run(all));
    for (let seed = 1; seed <= 40; seed++) {
      const { s } = open(), list = shuffled([...all, ...all, ...all.slice(0, 9)], seed);
      for (let i = 0; i < list.length; i += 1 + (seed % 7)) s.append(list.slice(i, i + 1 + (seed % 7)));
      expect(dump(s)).toEqual(want); s.rebuild(); expect(dump(s)).toEqual(want); s.close();
    }
  });
  // 새 이벤트가 오면 바뀐 호출만 고쳐 쓴다. 그 결과가 저장한 이벤트로 전부 다시 계산한 것과 늘 같아야 한다.
  test("아무렇게나 섞인 기록에서도, 조금씩 고쳐 쓴 결과가 전부 다시 계산한 것과 같다", () => {
    for (let seed = 1; seed <= Number(process.env.SEEDS ?? 60); seed++) {
      const slow = seed % 3 ? 1 : 20; let x = seed * 7919; const pick = (n: number) => { x = (x * 1103515245 + 12345) & 0x7fffffff; return (x >> 8) % n; }, one = <X>(list: readonly X[]) => list[pick(list.length)]!;
      const { s } = open(T0 + 200_000 * slow), client = one(["claude", "codex"] as const), list = Array.from({ length: 70 }, () => {
        const at = T0 + (pick(2) ? pick(120_000) : pick(40) * 3_000) * slow, // 반은 시각이 자주 겹치게 하고, 셋 중 하나는 사십 분에 걸치게 한다
          n = pick(12), turn = T(1 + n % 4), call = C(n), request = R(n), tool = ["Bash", "Read", "mcp__docs__search", "mcp__loopscope__get_turn"][n % 5 % 4]!, masked = client === "claude" && tool.startsWith("mcp__") ? "mcp_tool" : tool, of = { client, turn }, maybe = pick(6) ? of : { client }; // 호출과 모델 요청은 저마다 한 턴에 속하고, 가끔 턴을 모르는 채로 온다
        return one<() => CleanEvent>([
          () => event("turn.started", at, { ...of, trigger: "user" }), () => event("turn.ended", at, { ...of, outcome: one(["completed", "error", "interrupted"]) }),
          () => event("tool.started", at, { ...maybe, call, tool, repeat: 1 + pick(3) }), () => event("tool.started", at, { ...maybe, call, tool }),
          () => event("tool.finished", at, { ...maybe, call, tool, outcome: one(["success", "error", "unknown", "background"]), duration_ms: pick(5000), evidence: "PostToolUse" }),
          () => event("tool.finished", at, { client, source: "otel", call, tool: masked, outcome: one(["success", "error"]), duration_ms: pick(5000), evidence: "otel.tool_result" }),
          () => event("tool.decision", at, { client, source: "otel", call, tool: masked, decision: one(["accept", "reject"]) }), () => event("permission.requested", at, { ...of, tool: one(["Bash", "Read"]) }), () => event("tool.background_ended", at, { client, turn: T(1 + pick(4)), call, outcome: one(["success", "error"]) }),
          () => event("model.started", at, { ...of, request, attempt: 1 }), () => event("model.finished", at, { ...of, request, attempt: 1, outcome: one(["completed", "failed"]), input_tokens: pick(900), output_tokens: pick(90) }),
          () => event("agent.started", at, { ...of, agent: A(1) }), () => event("session.closed", at, { client, source: "collector" }), () => event("session.described", at, { client, surface: one(["desktop", "cli"]), client_version: `1.${pick(9)}` }),
          () => event("session.attached", at, { client }), () => event("session.started", at, { client }), () => event("context.compacting", at, { ...of, reason: "auto" }), () => event("context.compacted", at, { ...of, reason: one(["auto", "manual"]) }),
        ])();
      });
      for (let i = 0, n; i < list.length; i += n) { n = 1 + pick(5); s.append(list.slice(i, i + n)); }
      const kept = dump(s); s.rebuild(); expect(dump(s), `씨앗 ${seed}`).toEqual(kept); s.close();
    }
  });
  test("턴에 호출이 많아도 바뀐 호출만 쓰고, 저장하다 실패하면 쓴 것으로 여기지 않는다", () => {
    const { s } = open(), start = (n: number) => event("tool.started", T0 + n, { turn: T(1), call: C(n), tool: "Read" }), changes = () => (s.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    s.append([event("turn.started", T0, { turn: T(1), trigger: "user" }), ...Array.from({ length: 400 }, (_, i) => start(i + 1))]); const before = changes(); s.append([start(401)]); expect(changes() - before).toBeLessThan(6);
    s.db.exec(`CREATE TRIGGER boom BEFORE INSERT ON calls WHEN new.key = '${C(403)}' BEGIN SELECT RAISE(ABORT, '일부러'); END`); const more = [start(402), start(403), event("tool.finished", T0 + 900, { turn: T(1), call: C(5), tool: "Read", outcome: "error" })];
    expect(() => s.append(more)).toThrow("일부러"); s.db.exec("DROP TRIGGER boom"); expect(s.append(more).stored).toBe(3); const kept = dump(s); expect(calls(s).filter((c) => c.outcome === "error")).toHaveLength(1); expect(calls(s)).toHaveLength(403); s.rebuild(); expect(dump(s)).toEqual(kept);
  });
  test("같은 이벤트를 1만 번 보내도 저장은 한 번이다", () => {
    const all = demo(), { s } = open(), list = shuffled(Array.from({ length: 10_000 }, (_, i) => all[i % all.length]!), 3); let stored = 0, duplicate = 0;
    for (let i = 0; i < list.length; i += 500) { const r = s.append(list.slice(i, i + 500)); stored += r.stored; duplicate += r.duplicate; }
    expect([stored, duplicate]).toEqual([all.length, 10_000 - all.length]); expect(dump(s)).toEqual(dump(run(all)));
  });
});

describe("보존과 삭제", () => {
  const disk = (file: string) => ["", "-wal"].filter((x) => existsSync(file + x)).map((x) => readFileSync(file + x, "latin1")).join("");
  test("보존 기간이 지나면 합계로 접고, 파일에서도 지운다", () => {
    const { s, file, go } = open(); s.append(demo()); go(T0 + 14 * DAY + 60_000); s.append([event("turn.started", T0 + 14 * DAY, { turn: T(9), trigger: "user" })]);
    expect(disk(file)).toContain(C(1)); const done = s.purge(); expect(done).toMatchObject({ turns: 1 });
    expect(turns(s).map((t) => t.key)).toEqual([T(9)]); expect(disk(file)).not.toContain(C(1)); expect(disk(file)).not.toContain(T(2));
    const totals = () => s.db.prepare("SELECT type, name, count, errors, input_tokens, output_tokens, cost_usd_micros, completed, measured FROM daily_totals ORDER BY type").all().map((r) => ({ ...r })), none = { input_tokens: null, output_tokens: null, cost_usd_micros: null, completed: 0, measured: 0 };
    const want = [{ type: "model", name: "m", count: 4, errors: 0, input_tokens: 800, output_tokens: 160, cost_usd_micros: null, completed: 4, measured: 4 }, { type: "tool", name: "mcp__docs__search", count: 3, errors: 2, ...none }, { type: "turn", name: "user", count: 1, errors: 0, ...none }];
    expect(totals()).toEqual(want); expect((s.db.prepare("SELECT date FROM daily_totals").get() as { date: string }).date).toBe(localDate(T0));
    expect(s.append(demo())).toMatchObject({ stored: 0 }); s.purge(); expect(totals()).toEqual(want); // 늦게 다시 와도 두 번 세지 않는다
  });
  test("비용과, 토큰을 알려 주지 않은 요청이 있었다는 것도 합계에 남긴다", () => {
    const { s, go } = open(), ask = (n: number, more: Partial<CleanEvent>) => event("model.finished", T0 + n * 1000, { source: "otel", turn: T(1), request: R(n), model: "opus", outcome: "completed", duration_ms: 500, ...more });
    s.append([ask(1, { input_tokens: 10, cost_usd_micros: 700 }), ask(2, { input_tokens: 20, cost_usd_micros: 300 }), ask(3, {}), ask(4, { outcome: "failed" }), event("turn.ended", T0 + 9_000, { turn: T(1), outcome: "completed" })]); go(T0 + 15 * DAY); s.purge();
    expect({ ...s.db.prepare("SELECT count, errors, input_tokens, cost_usd_micros, completed, measured FROM daily_totals WHERE type = 'model'").get() }).toEqual({ count: 4, errors: 1, input_tokens: 30, cost_usd_micros: 1000, completed: 3, measured: 2 });
  });
  test("이상 징후와 내부 단계는 세부 기록과 함께, 알림을 보낸 기록은 40일 뒤에 지운다", () => {
    const { s, go } = open(), fail = (n: number) => event("tool.finished", T0 + n * 1000, { source: "otel", turn: T(1), call: C(n), tool: "mcp__docs__search", outcome: "error", duration_ms: 500 }), n = (t: string) => (s.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n, step = (n: number, at: number, more = {}) => ({ step: `i_${n.toString(16).padStart(24, "0")}`, project: PROJECT, call: C(1), name: "query", at, duration_ms: 5, outcome: "success" as const, ...more });
    s.append([fail(1), fail(2), fail(3), event("turn.ended", T0 + 9_000, { turn: T(1), outcome: "completed" })]); expect(s.addSteps([step(1, T0), step(1, T0), step(2, T0, { project: "p_0000dead" }), step(3, T0 - 15 * DAY), step(4, T0 + 3 * DAY)])).toBe(1); s.notice("x"); s.notice("x");
    expect([n("alerts"), n("steps"), n("notices"), s.noticed("x"), s.noticed("y")]).toEqual([1, 1, 1, true, false]); go(T0 + 15 * DAY); s.purge(); expect([n("alerts"), n("steps"), n("notices")]).toEqual([0, 0, 1]); go(T0 + 41 * DAY); s.purge(); expect(n("notices")).toBe(0);
  });
  test("일별 합계는 13개월 뒤 지운다", () => { const { s, go } = open(); s.append(demo()); go(T0 + 15 * DAY); s.purge(); go(T0 + 380 * DAY); s.purge(); const n = () => (s.db.prepare("SELECT count(*) AS n FROM daily_totals").get() as { n: number }).n; expect(n()).toBe(3); go(T0 + 400 * DAY); s.purge(); expect(n()).toBe(0); });
  test("프로젝트를 지우면 합계까지 모두 지우고 다른 프로젝트는 남긴다", () => {
    const { s, file, go } = open(), P2 = "p_00000002", S2 = `s_${"3".repeat(16)}`; s.syncProjects([project(), project({ id: P2, alias: "beta" })]);
    s.append(demo()); s.append([event("turn.started", T0, { project: P2, session: S2, turn: T(3), trigger: "user" })]); go(T0 + 15 * DAY); s.purge(); go(T0 + 30_000); s.append(demo()); s.append([1, 2, 3].map((n) => event("tool.finished", T0 + n, { turn: T(4), call: C(40 + n), tool: "mcp__docs__read", outcome: "error" }))); s.addSteps([{ step: `i_${"0".repeat(24)}`, project: PROJECT, name: "query", at: T0, duration_ms: 5, outcome: "success" }]); s.notice(`${SESSION} 알림`, PROJECT);
    const tables = ["events", "calls", "turns", "sessions", "daily_totals", "alerts", "steps", "notices"]; for (const t of tables) expect((s.db.prepare(`SELECT count(*) AS n FROM ${t} WHERE project = '${PROJECT}'`).get() as { n: number }).n, t).toBeGreaterThan(0);
    s.deleteProject(PROJECT); for (const t of tables) expect(s.db.prepare(`SELECT count(*) AS n FROM ${t} WHERE project = '${PROJECT}'`).get()).toEqual({ n: 0 });
    expect(disk(file)).not.toContain(SESSION); expect(s.projectOf(SESSION)).toBeNull(); expect((s.db.prepare("SELECT count(*) AS n FROM daily_totals").get() as { n: number }).n).toBe(1);
  });
  test("보존 기간보다 오래되거나 미래의 이벤트는 받지 않는다", () => { const { s } = open(); expect(s.append([event("turn.started", T0 - 15 * DAY, { turn: T(1) }), event("turn.started", T0 + 3 * DAY, { turn: T(1) })])).toEqual({ stored: 0, duplicate: 0, expired: 2 }); });
  test("닫았다 다시 열어도 기록과 세션 정보를 이어서 쓴다", () => { const { s, file } = open(); s.append(demo()); const want = dump(s); s.close(); const again = open(T0 + 60_000, file); expect(dump(again.s)).toEqual(want); expect(again.s.projectOf(SESSION)).toBe(PROJECT); expect(again.s.check()).toBe(true); });
});
