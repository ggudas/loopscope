// EchoLoop의 Claude 훅과 같은 방식으로 답하는 대역. 텔레그램에는 연결하지 않는다.
// 첫 Stop: 잠시 기다렸다가 종료 코드 2로 답장을 넘겨 세션을 깨운다(asyncRewake). 권한 요청: 잠시 기다렸다가 허용한다.
import { existsSync, writeFileSync } from "node:fs"; const marker = process.argv[2], wait = (ms) => new Promise((r) => setTimeout(r, ms));
let s = ""; for await (const c of process.stdin.setEncoding("utf8")) s += c; const e = JSON.parse(s);
if (e.hook_event_name === "PermissionRequest") { await wait(1500); process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } })); }
else if (e.hook_event_name === "Stop" && !existsSync(marker)) { writeFileSync(marker, "1"); await wait(3000); process.stderr.write("[[scenario:reply]] CANARY-PROMPT 텔레그램에서 보낸 다음 작업 지시"); process.exitCode = 2; }
else process.stdout.write("{}");
