// 실험용 훅: 표준 입력을 원본 그대로 임시 폴더에 저장한다. (제품용 훅은 filter.mjs처럼 허용 필드만 남겨야 한다)
// 출력은 하지 않고 항상 0으로 끝난다. 클라이언트의 판단에 영향을 주지 않기 위해서다.
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
const startedAt = performance.timeOrigin;
const dir = process.argv[2];
let text = "";
for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
let payload;
try { payload = JSON.parse(text); } catch { payload = { unparsed: text }; }
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(TRACE|CLAUDE|CODEX|OTEL)/.test(k)).map(([k, v]) => [k, /^TRACE|ENTRYPOINT$/.test(k) ? v : "(set)"]));
const receivedAt = performance.timeOrigin + performance.now();
writeFileSync(`${dir}/hooks/${startedAt.toFixed(3)}-${process.pid}.json`, JSON.stringify({ startedAt, receivedAt, env, payload }));
