// 훅만 / OTel만 / 둘 다 썼을 때 정답과 얼마나 맞는지 비교한다. 정답은 두 경로와 무관한 CLI 자체 출력에서 뽑는다.
import { existsSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { RAW, readHooks, readOtlp, save } from "./lib/common.mjs";
import { createFilter } from "./lib/filter.mjs";
import { merge, plain } from "./lib/merge.mjs";
import { score, truth } from "./lib/truth.mjs";

const rows = [], dedupe = [];
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(join(RAW, "runs")).filter((n) => /_(tools|real|denied|apifail|interrupt)(_real|_tight)?$/.test(n) && !/app-/.test(n));
for (const run of wanted) {
  const dir = join(RAW, "runs", run); if (!existsSync(join(dir, "stdout.jsonl"))) continue;
  const client = run.startsWith("claude") ? "claude" : "codex", T = truth(client, dir), f = createFilter({ secret: Buffer.from("lab"), project: "lab" });
  const H = readHooks(dir).map((h) => f.hook(client, h.startedAt, h.payload)).filter(Boolean), O = readOtlp(dir).logs.map((l) => f.otel(client, l.time, l.name, l.attrs)).filter(Boolean);
  for (const [src, ev] of [["훅", H], ["OTel", O], ["둘 다", [...H, ...O]]]) {
    rows.push({ run, src, ...score(client, T, merge(ev), f) });
  }
  // 중복·역순 전송: 같은 이벤트를 1만 건까지 불려 뒤섞어도 집계가 같아야 한다
  const all = [...H, ...O], big = []; while (big.length < 10000) big.push(...all); let seed = 7; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = big.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [big[i], big[j]] = [big[j], big[i]]; }
  dedupe.push([run, big.length, plain(merge(big)) === plain(merge(all))]);
}
console.table(rows);
console.log("중복·역순 1만 건 집계 일치:", `${dedupe.filter((d) => d[2]).length}/${dedupe.length}`, dedupe.filter((d) => !d[2]).map((d) => d[0]).join(", "));
mkdirSync(join(RAW, "view"), { recursive: true }); save(join(RAW, "view"), "evaluate.json", { rows, dedupe });
