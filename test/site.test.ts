// 공개 데모가 미리 받아 적은 답으로 진짜 수집기와 똑같이 답하는지. 화면은 test/e2e/site.mjs가 본다.
import { hostname, tmpdir, userInfo } from "node:os";
import { afterAll, beforeAll, expect, test } from "vitest";
import { bake } from "../site/bake.mjs";
import { answer, sameClock, write, type Baked } from "../site/src/answers.ts";

let real: { data: Baked; example: string; ask: (path: string) => Promise<unknown>; stop: () => Promise<void> };
beforeAll(async () => { real = await bake(); });
afterAll(() => real.stop());
const differ = async (paths: string[]) => { const wrong: string[] = []; for (const p of paths) if (JSON.stringify(sorted(answer(real.data, p))) !== JSON.stringify(sorted(await real.ask(p)))) wrong.push(p); return wrong; };
const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1).map(([k, x]) => [k, sorted(x)])) : v;

test("세션을 찾고 거르고 늘려도 진짜 수집기와 같은 답을 준다", async () => {
  const words = ["", "docs", "SHOP", "s-42", "S28", "42", "release", " kit ", "없는 이름", "s-", "9999"];
  expect(await differ(words.flatMap((q) => ["", "codex", "claude"].flatMap((client) => [3, 40, 200].map((limit) => `/v1/sessions?${new URLSearchParams({ limit: String(limit), ...(q.trim() && { q: q.trim() }), ...(client && { client }) })}`))))).toEqual([]);
});

test("턴을 어느 만큼 잘라 달라고 해도 진짜 수집기와 같은 답을 준다", async () => {
  const { turns } = real.data, keys = Object.keys(turns), big = keys.toSorted((a, b) => turns[b]!.total - turns[a]!.total).slice(0, 3), of = (key: string) => `/v1/sessions/${key.split("/")[0]}/turns/${key.split("/")[1]}`;
  const paths = keys.map((k) => `${of(k)}?limit=100`);
  for (const key of new Set([...big, keys.find((k) => k.startsWith(real.example))!])) for (const show of ["all", "tools", "errors"]) {
    const { calls } = turns[key]!, some = [calls[0]!, calls[calls.length >> 1]!, calls.at(-1)!, ...calls.filter((c) => c.outcome === "error").slice(0, 2)].map((c) => `around=${c.id}`);
    for (const where of ["", "offset=0", "offset=37", "offset=99999", "around=c_0", ...some]) paths.push(`${of(key)}?show=${show}&limit=100${where && `&${where}`}`);
  }
  paths.push(...Object.keys(real.data.details).slice(0, 12).map((s) => `/v1/sessions/${s}/turns/latest?limit=100`));
  expect(await differ(paths)).toEqual([]);
});

test("세션, 통계, 연결 상태도 같고, 없는 것은 없다고 답한다", async () => {
  expect(await differ([...Object.keys(real.data.details).map((s) => `/v1/sessions/${s}`), ...["tools", "usage", "alerts"].flatMap((v) => [1, 7, 14, 90].flatMap((d) => ["", "&client=codex", "&client=claude"].map((c) => `/v1/${v}?days=${d}${c}`)))])).toEqual([]);
  const here = answer(real.data, "/v1/connection") as Baked["connection"], there = await real.ask("/v1/connection") as Baked["connection"], at = here.collector.started_at;
  expect({ ...here, collector: { ...here.collector, started_at: 0 } }).toEqual({ ...there, collector: { ...there.collector, started_at: 0 } }); expect(at).toBe(Math.max(...there.gaps.map((g) => g.ended_at)));
  for (const path of ["/v1/sessions/s_0", `/v1/sessions/${real.example}/turns/t_0`, "/v1/sessions/s_0/turns/latest", "/v1/tools?days=3", "/v1/nothing"]) expect(answer(real.data, path)).toBeNull();
});

test("다른 시간대에서 열어도 기록을 만든 곳의 날짜와 시각으로 보인다", () => {
  const read = (t: number) => { const d = new Date(t); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getMilliseconds()]; }, utc = Date.UTC(2026, 11, 31, 18, 20, 5, 7);
  expect(read(sameClock(utc, 540))).toEqual([2027, 1, 1, 3, 20, 7]); expect(read(sameClock(utc, -300))).toEqual([2026, 12, 31, 13, 20, 7]); expect(read(sameClock(utc, 330))).toEqual([2026, 12, 31, 23, 50, 7]);
  expect(JSON.parse(write({ at: utc, tokens: 39_120_364, ms: 12_400, list: [{ from: utc, name: "x" }], none: null }, 540))).toEqual({ at: sameClock(utc, 540), tokens: 39_120_364, ms: 12_400, list: [{ from: sameClock(utc, 540), name: "x" }], none: null });
});

test("공개하는 답에 이 PC의 이름, 계정, 경로가 없다", () => {
  const text = JSON.stringify(real.data).toLowerCase(), account = userInfo().username.toLowerCase(), home = tmpdir().toLowerCase();
  for (const secret of [account, hostname().toLowerCase(), home, home.replaceAll("\\", "\\\\"), "loopscope-site-"]) expect(text.includes(secret), "들어가면 안 되는 값").toBe(false);
  expect(text).not.toMatch(/[a-z]:\\\\|\/users\/|@[a-z]+\.[a-z]/);
});
