// 시험용 텔레그램. 메시지를 받아 두고, 답장을 넣으면 getUpdates로 돌려준다.
// 진짜 EchoLoop은 api.telegram.org로만 보내므로, 이 파일을 --import로 먼저 읽힌 프로세스에서는 그 주소를 시험 서버로 돌린다. 다른 바깥 주소는 모두 막는다.
import { createServer } from "node:http";

if (process.env.FAKE_TELEGRAM) {
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const u = new URL(String(url instanceof Request ? url.url : url));
    if (u.hostname === "api.telegram.org") return real(`${process.env.FAKE_TELEGRAM}${u.pathname}`, init);
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error(`시험 중에는 바깥으로 나갈 수 없음: ${u.hostname}`);
    return real(url, init);
  };
}

export async function startFakeTelegram(token, chat) {
  const sent = [], updates = [], waits = new Set(), calls = {}; let serial = 100, update = 1, broken = null;
  const server = createServer((request, response) => {
    let body = ""; request.setEncoding("utf8").on("data", (d) => (body += d)).on("end", async () => {
      const method = request.url.split("/").at(-1), params = body ? JSON.parse(body) : {}, answer = (o) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o)); calls[method] = (calls[method] ?? 0) + 1;
      if (!request.url.startsWith(`/bot${token}/`)) return answer({ ok: false, error_code: 401, description: "Unauthorized" });
      if (broken && method === "sendMessage") return answer({ ok: false, error_code: 500, description: broken });
      if (method === "sendMessage") { const m = { message_id: ++serial, chat: { id: chat }, text: params.text, at: Date.now(), silent: params.disable_notification, forced: !!params.reply_markup?.force_reply }; sent.push(m); return answer({ ok: true, result: m }); }
      if (method === "getUpdates") {
        const ready = () => updates.filter((u) => u.update_id >= params.offset); if (!ready().length && params.timeout) await new Promise((ok) => { const t = setTimeout(ok, Math.min(params.timeout * 1000, 1000)); waits.add(() => { clearTimeout(t); ok(); }); });
        return answer({ ok: true, result: ready() });
      }
      answer({ ok: true, result: {} });
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  // 휴대폰에서 어느 말풍선에 답장하는 것
  const reply = (message, text) => { updates.push({ update_id: update++, message: { message_id: ++serial, chat: { id: chat, type: "private" }, text, reply_to_message: { message_id: message.message_id, text: message.text, from: { id: Number(token.split(":")[0]) } } } }); for (const w of waits) w(); waits.clear(); };
  return { url: `http://127.0.0.1:${server.address().port}`, sent, calls, reply, fail: (why) => { broken = why; }, close: () => { server.close(); server.closeAllConnections(); } };
}
