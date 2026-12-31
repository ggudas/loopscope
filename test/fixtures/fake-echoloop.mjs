// 시험용 EchoLoop. 실제 것과 같은 방식(표준 입출력의 MCP)으로 답하고, 받은 문장을 FAKE_ECHOLOOP_OUT 파일에 한 줄씩 남긴다.
// FAKE_ECHOLOOP_HOW: ok(기본), fail(보내지 못했다고 답함), timeout(전송하다 시간이 지났다고 답함), dead(뜨자마자 끝남), hang(답하지 않음), quit(맡기자마자 끝남), noise(다른 글을 섞음)
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const how = process.env.FAKE_ECHOLOOP_HOW ?? "ok", chat = "Telegram (chat 987654321)";
console.error(`echoloop: using ${chat}`); // 실제 것도 채팅 ID를 여기에 남긴다
if (how === "dead") process.exit(1);
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result })), say = (text, isError) => ({ content: [{ type: "text", text }], ...(isError && { isError }) });
let ready = false;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") { if (how === "noise") console.log("시작했습니다\n{\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{}}"); return reply(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "echoloop", version: "0.1.0" } }); }
  if (m.method === "notifications/initialized") { ready = true; return; }
  if (m.method !== "tools/call") return;
  if (!ready || m.params.name !== "notify" || Object.keys(m.params.arguments).join() !== "message") return reply(m.id, say("순서나 인자가 다름", true));
  if (process.env.FAKE_ECHOLOOP_OUT) appendFileSync(process.env.FAKE_ECHOLOOP_OUT, `${JSON.stringify({ text: m.params.arguments.message, cwd: process.cwd(), how })}\n`);
  if (how === "quit") process.exit(0);
  if (how === "hang") return;
  reply(m.id, how === "fail" ? say("Send failed: Telegram sendMessage failed: Unauthorized", true) : how === "timeout" ? say("Send failed: The operation was aborted due to timeout", true) : say(`Sent to ${chat}.`));
});
