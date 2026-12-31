import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import type { Project } from "../src/config.ts";
import type { CleanEvent } from "../src/events.ts";

const made: string[] = [];
export const tempDir = () => { const d = mkdtempSync(join(tmpdir(), "loopscope-test-")); made.push(d); return d; };
afterAll(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
// 운영체제가 나눠 주는 임시 포트(49152~)는 확인하고 나서 쓰기 전에 다른 프로그램이 가져가기도 한다. 그 아래에서 고른다. 실제 수집기의 47600도 피한다.
export const freePort = async (): Promise<number> => { for (;;) { const p = 20_000 + Math.floor(Math.random() * 27_000), s = createServer(); if (await new Promise<boolean>((ok) => { s.once("error", () => ok(false)).listen(p, "127.0.0.1", () => s.close(() => ok(true))); })) return p; } };
export const until = async <T>(test: () => T | Promise<T>, ms = 20_000): Promise<T> => {
  for (const end = Date.now() + ms; ; ) { const v = await test(); if (v) return v; if (Date.now() > end) throw new Error("시간 안에 조건을 만족하지 못함"); await new Promise((r) => setTimeout(r, 20)); }
};

export const T0 = 1_798_000_000_000, PROJECT = "p_00000001", SESSION = `s_${"1".repeat(16)}`;
const hex = (p: string, n: number) => `${p}_${n.toString(16).padStart(p === "e" ? 24 : 16, "0")}`;
export const T = (n: number) => hex("t", n), C = (n: number) => hex("c", n), R = (n: number) => hex("r", n), A = (n: number) => hex("a", n);
let serial = 0;
export const event = (kind: CleanEvent["kind"], at: number, more: Partial<CleanEvent> = {}): CleanEvent => ({ id: hex("e", ++serial), project: PROJECT, client: "claude", source: "hook", kind, at, session: SESSION, ...more });
export const shuffled = <X>(list: readonly X[], seed: number): X[] => {
  const out = [...list]; let s = seed + 1; const rnd = () => (s = (s * 48271) % 2147483647) / 2147483647;
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
};
export const project = (more: Partial<Project> = {}): Project => ({ id: PROJECT, alias: "alpha", root: "x", off_at: null, retention_days: 14, created_at: 1, ...more });

// 설계 문서의 예시: docs.search 3회 중 앞의 두 번이 4.2초씩 걸려 실패하고 세 번째는 성공한다.
export const demo = (more: Partial<CleanEvent> = {}, base = T0) => {
  const codex = { client: "codex" as const, turn: T(2) }, tool = "mcp__docs__search", list: CleanEvent[] = [event("session.attached", base, { client: "codex", client_version: "0.175.0" }), event("turn.started", base, { ...codex, trigger: "user" })];
  [[1000, 4200, "error"], [5500, 4200, "error"], [10_000, 800, "success"]].forEach(([at, ms, outcome], i) => {
    list.push(event("tool.started", base + (at as number), { ...codex, call: C(i), tool, repeat: i + 1 }));
    if (outcome === "success") list.push(event("tool.finished", base + (at as number) + (ms as number) + 30, { ...codex, call: C(i), tool, outcome: "success", evidence: "PostToolUse" }));
    list.push(event("tool.finished", base + (at as number) + (ms as number), { client: "codex", source: "otel", call: C(i), tool, outcome: outcome as "error", ...(outcome === "error" && { error_type: "mcp_error" as const }), duration_ms: ms as number, evidence: "otel.tool_result" }));
  });
  for (let i = 0; i < 4; i++) { const at = base + 100 + i * 3000; list.push(event("model.started", at, { ...codex, request: R(i), attempt: 1, model: "m" }), event("model.finished", at + 500, { ...codex, request: R(i), attempt: 1, model: "m", outcome: "completed", input_tokens: 1200, cached_tokens: 1000, output_tokens: 40, reasoning_tokens: 25 })); }
  list.push(event("turn.ended", base + 12_400, { ...codex, outcome: "completed" }), event("session.closed", base + 13_000, { client: "codex", source: "collector" }));
  return list.map((e) => ({ ...e, ...more }));
};
