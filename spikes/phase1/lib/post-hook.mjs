// 제품에 가까운 명령 훅: 표준 입력을 읽어 허용 필드만 남기고 로컬 수집기로 보낸다. 실패해도 조용히 0으로 끝난다.
import { createFilter } from "./filter.mjs";
import http from "node:http";
const [client, port] = process.argv.slice(2);
try {
  let text = ""; for await (const c of process.stdin.setEncoding("utf8")) text += c;
  const event = createFilter({ secret: Buffer.from("lab"), project: "lab" }).hook(client, performance.timeOrigin, JSON.parse(text));
  if (event) await new Promise((ok) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/event", method: "POST", timeout: 800, headers: { "content-type": "application/json" } }, (res) => res.resume().on("end", ok));
    req.on("error", ok).on("timeout", () => req.destroy()); req.end(JSON.stringify(event));
  });
} catch { /* 모니터링 실패가 작업을 막으면 안 된다 */ }
process.exit(0);
