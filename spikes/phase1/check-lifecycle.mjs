// 재개·압축·백그라운드에서 집계가 틀어지지 않는지 확인한다. 먼저 README의 "수명 주기" 실행이 필요하다.
import { join } from "node:path"; import { existsSync } from "node:fs";
import { RAW, readHooks, readOtlp } from "./lib/common.mjs"; import { createFilter } from "./lib/filter.mjs"; import { merge } from "./lib/merge.mjs";
const load = (run) => { const dir = join(RAW, "runs", run), client = run.split("-")[0], f = createFilter({ secret: Buffer.from("lab"), project: "lab" }); if (!existsSync(dir)) throw new Error("실행 결과 없음: " + run);
  return [...readHooks(dir).map((h) => f.hook(client, h.startedAt, h.payload)), ...readOtlp(dir).logs.map((l) => f.otel(client, l.time, l.name, l.attrs))].filter(Boolean); };
let bad = 0; const check = (label, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); bad += !ok; console.log(ok ? "통과" : "실패", label, ok ? "" : `받음 ${JSON.stringify(got)} / 기대 ${JSON.stringify(want)}`); };
const sessions = (ev) => new Set(ev.map((e) => e.session).filter(Boolean)).size, users = (ev) => new Set(ev.filter((e) => e.kind === "turn.started").map((e) => e.turn)).size;
for (const c of ["claude-cli", "codex-cli"]) { const ev = [...load(c + "_simple_keep"), ...load(c + "_simple_resumed")]; check(c + " 재개: 세션 1개, 사용자 턴 2개", [sessions(ev), users(ev)], [1, 2]); }
const bg = load("claude-cli_background"), calls = [...merge(bg).calls.values()];
check("claude 백그라운드: 사용자 턴 1개, 최종 결과 error/exit 3", [bg.filter((e) => e.kind === "turn.started").length, calls.filter((x) => x.background).map((x) => [x.outcome, x.exit_code])], [1, [["error", 3]]]);
const cc = load("claude-cli_simple_compacted"); check("claude 압축: 압축 1회, 사용자 턴으로 세지 않음", [new Set(cc.filter((e) => e.kind === "context.compacted" && e.source === "hook").map((e) => e.turn)).size, users(cc)], [1, 0]);
const xc = load("codex-cli_tools_compact"), n = (k) => xc.filter((e) => e.kind === k).length; check("codex 압축: 압축용 모델 요청이 구분되고 세션·턴 수는 그대로", [n("context.compacted") === xc.filter((e) => e.kind === "model.finished" && e.purpose === "foreground_compaction").length, sessions(xc), users(xc)], [true, 1, 1]);
process.exit(bad ? 1 : 0);
