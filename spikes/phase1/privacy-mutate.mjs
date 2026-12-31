// 변조 시험: 실제로 받은 이벤트의 모든 값을 하나씩 비밀처럼 생긴 값으로 바꿔 필터에 넣는다.
// 클라이언트가 업데이트돼 엉뚱한 필드에 원문이 실려도 저장되지 않아야 한다.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { RAW, readHooks, readOtlp } from "./lib/common.mjs";
import { createFilter } from "./lib/filter.mjs";
const SENTENCE = "LEAK 비밀 문장 C:\\Users\\me sk-ant-api03-zzzz a@b.co"; // 공백·경로·한글이 섞인 원문
const TOKEN = "LEAK-sk-ant-api03-zzzz";                               // 이름처럼 생긴 토큰
const paths = function* (v, at = []) { if (v && typeof v === "object") { for (const k of Object.keys(v)) { yield [...at, k]; yield* paths(v[k], [...at, k]); } } };
const put = (v, [k, ...rest], x) => { const c = Array.isArray(v) ? [...v] : { ...v }; c[k] = rest.length ? put(c[k], rest, x) : x; return c; };
const seen = new Set(), tally = { sentence: [0, 0], token: [0, 0], object: [0, 0], crash: 0 }, open = {}, bad = {};
const f = createFilter({ secret: Buffer.from("lab"), project: "lab" });
const attempt = (client, source, name, run, base) => {
  const sig = `${client}|${source}|${name}|${[...paths(base)].map((p) => p.join(".")).join(",")}`; if (seen.has(sig)) return; seen.add(sig); // 같은 모양은 한 번만
  for (const path of paths(base)) for (const [kind, value] of [["sentence", SENTENCE], ["token", TOKEN], ["object", { LEAK: SENTENCE, a: [SENTENCE] }]]) {
    if (path.join(".") === "hook_event_name") continue; // 이벤트 이름은 허용 목록으로만 분기한다
    let out; try { out = JSON.stringify(run(put(base, path, value)) ?? null); } catch (e) { tally.crash++; bad[`${name}.${path.join(".")}: ${e.message}`] = 1; continue; }
    tally[kind][0]++; if (/LEAK/.test(out)) { tally[kind][1]++; (kind === "token" ? open : bad)[`${client} ${name}.${path.join(".")}`] = 1; }
  }
};
for (const run of readdirSync(join(RAW, "runs")).filter((n) => !n.startsWith("bench"))) {
  const client = run.startsWith("claude") ? "claude" : "codex", dir = join(RAW, "runs", run);
  for (const { payload } of readHooks(dir)) attempt(client, "hook", payload.hook_event_name, (p) => f.hook(client, 0, p), payload);
  for (const l of readOtlp(dir).logs) attempt(client, "otel", l.name, (a) => f.otel(client, 0, l.name, a), l.attrs);
}
console.log(`서로 다른 이벤트 모양 ${seen.size}종`);
for (const [k, label] of [["sentence", "원문 문장"], ["object", "객체로 바뀐 값"], ["token", "이름처럼 생긴 토큰"]]) console.log(`${label}: ${tally[k][0]}회 주입 → 통과 ${tally[k][1]}회`);
console.log(`예외 발생: ${tally.crash}회`);
if (Object.keys(bad).length) console.log("문제:", Object.keys(bad).slice(0, 20));
console.log("이름 모양이면 통과하는 필드(의도된 통로):", [...new Set(Object.keys(open).map((k) => k.split(" ")[0] + " " + k.split(".").pop()))].join(", "));
process.exit(Object.keys(bad).length || tally.crash ? 1 : 0);
