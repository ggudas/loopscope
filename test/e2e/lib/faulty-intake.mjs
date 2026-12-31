// 일부러 고장 낸 수집용 서버나 조회용 서버. 인자: <방식> <intake.js나 mcp.js> <제품> <저장 폴더>
// slow:<ms> 늦게 뜬다 | crash:<n> n번째 호출 뒤에 죽는다 | freeze:<n> n번째 호출 뒤에 메인 스레드가 멈춘다 | hang 처음부터 답하지 않는다
// crash와 freeze는 처음 뜬 프로세스에서만 일어난다. 제품이 서버를 다시 띄우면 그때부터는 정상이다.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const [mode, file, client, home] = process.argv.slice(2), [kind, value] = mode.split(":"), count = (d) => (d.toString("utf8").match(/"tools\/call"/g) ?? []).length;
const first = () => { try { writeFileSync(join(dirname(home), "faulty-once"), "", { flag: "wx" }); return true; } catch { return false; } };
if (kind === "slow") await new Promise((r) => setTimeout(r, Number(value)));
if ((kind === "crash" || kind === "freeze") && first()) { let n = 0; process.stdin.on("data", (d) => { n += count(d); if (n <= Number(value)) return; if (kind === "crash") process.exit(1); for (;;) { /* 멈춤 */ } }); }
if (kind === "hang") process.stdin.resume(); else { const { serve } = await import(pathToFileURL(file).href); serve(client, home); }
