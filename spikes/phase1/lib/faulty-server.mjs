// 시험용: 일부러 고장 낸 수집용 서버. 인자: <방식> <실제 서버 파일> [그 서버의 인자...]
// slow:<ms> 늦게 뜬다 | crash:<n> n번째 호출 뒤에 죽는다 | mute 연결은 되지만 호출에 답하지 않는다 | hang 연결 요청에도 답하지 않는다
import { createInterface } from "node:readline"; const [mode, file, ...rest] = process.argv.slice(2), [kind, value] = mode.split(":"), real = async () => { process.argv = [process.argv[0], file, ...rest]; await import("file:///" + file.replaceAll("\\", "/")); };
if (kind === "slow") { await new Promise((r) => setTimeout(r, Number(value))); await real(); }
else if (kind === "crash") { let n = 0; process.stdin.on("data", (d) => { n += (d.toString("utf8").match(/"tools\/call"/g) ?? []).length; if (n > Number(value)) process.exit(1); }); await real(); }
else if (kind === "ok") await real();
else createInterface({ input: process.stdin }).on("line", (line) => { let m; try { m = JSON.parse(line); } catch { return; } if (m.id === undefined || kind === "hang" || m.method === "tools/call") return;
  const result = { initialize: { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "x", version: "0" } }, "tools/list": { tools: [{ name: "ingest", description: "x", inputSchema: { type: "object", additionalProperties: true } }] }, ping: {} }[m.method]; process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) }) + "\n"); }).on("close", () => process.exit(0));
