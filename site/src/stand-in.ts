// 수집기의 대역. 화면이 수집기에 묻는 것을 가로채 미리 받아 둔 답을 준다. 어디에도 요청을 보내지 않는다. 화면 코드보다 먼저 불러야 한다.
import { answer, sameClock, write, type Baked } from "./answers.ts";

declare global { interface Window { LOOPSCOPE_DEMO: string } } // data.js가 둔다
const data = JSON.parse(window.LOOPSCOPE_DEMO) as Baked, now = sameClock(data.now, data.zone), opened = performance.now(), ask = window.fetch.bind(window);
export const today = new Date(now);

Date.now = () => Math.round(now + performance.now() - opened); // 기록을 만든 때부터 시계가 간다
Object.defineProperty(window, "localStorage", { value: { getItem: () => "demo", setItem() {}, removeItem() {} } }); // 이 브라우저에 아무것도 남기지 않는다

// 바뀐 것을 알리는 연결은 열어 둔 채로, 살아 있다는 신호만 보낸다.
const quiet = () => new ReadableStream<Uint8Array>({ start(to) { const beat = () => to.enqueue(new TextEncoder().encode(":\n\n")); beat(); setInterval(beat, 15_000); } });
window.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input); if (!url.startsWith("/v1/")) return ask(input, init);
  if (url === "/v1/changes") return new Response(quiet());
  const body = answer(data, url); return body === null ? new Response(null, { status: 404 }) : new Response(write(body, data.zone), { headers: { "content-type": "application/json" } });
};
