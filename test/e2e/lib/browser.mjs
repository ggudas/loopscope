// 화면 시험용 브라우저. 이 PC에 깔린 Edge나 Chrome을 창 없이 띄우고 개발자 도구 규격(CDP)으로 움직인다. 사용자 프로필은 쓰지 않는다.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep, until } from "./common.mjs";

const PLACES = [process.env.LOOPSCOPE_TEST_BROWSER, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"];
const KEYS = { Tab: 9, Enter: 13, Escape: 27, " ": 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 };

// page()는 매번 저장된 것이 없는 새 프로필로 연다. 같은 프로필로 다시 열려면 앞 화면의 context를 넘긴다. 브라우저는 프로필마다 한 주소에 연결을 여섯 개까지만 연다.
export async function openBrowser() {
  const file = PLACES.find((p) => p && existsSync(p)); if (!file) throw new Error("Edge나 Chrome을 찾지 못했습니다. LOOPSCOPE_TEST_BROWSER에 실행 파일 경로를 적으세요.");
  const dir = mkdtempSync(join(tmpdir(), "loopscope-browser-")), note = join(dir, "DevToolsActivePort");
  const child = spawn(file, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-component-update", "--mute-audio", "--lang=ko-KR", "about:blank"], { stdio: "ignore", windowsHide: true });
  const [port, path] = await until(() => existsSync(note) && readFileSync(note, "utf8").includes("\n") && readFileSync(note, "utf8").trim().split("\n"), 20_000) ?? [];
  if (!port) { child.kill(); throw new Error("브라우저가 켜지지 않았습니다."); }
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`), waiting = new Map(), pages = new Map(); let serial = 0;
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error("브라우저에 연결하지 못했습니다.")); });
  const send = (method, params = {}, sessionId) => new Promise((ok, fail) => { const id = ++serial, late = setTimeout(() => { waiting.delete(id); fail(new Error(`브라우저가 20초 안에 답하지 않음: ${method} ${JSON.stringify(params).slice(0, 200)}`)); }, 20_000), end = (f) => (v) => { clearTimeout(late); f(v); }; waiting.set(id, { ok: end(ok), fail: end(fail), method }); ws.send(JSON.stringify({ id: serial, method, params, sessionId })); });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w?.fail(new Error(`${w.method}: ${m.error.message}`)); else w?.ok(m.result); } else pages.get(m.sessionId)?.on(m.method, m.params);
  };
  return {
    async page({ context, ...options } = {}) { context ??= (await send("Target.createBrowserContext")).browserContextId; const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId: context }), { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }); const p = new Page((method, params) => send(method, params, sessionId), () => send("Target.closeTarget", { targetId }), context); pages.set(sessionId, p); await p.ready(options); return p; },
    async close() { await Promise.race([send("Browser.close").catch(() => {}), sleep(3000)]); ws.close(); if (child.exitCode === null) await Promise.race([new Promise((ok) => child.once("exit", ok)), sleep(3000)]); if (child.exitCode === null) child.kill(); await sleep(200); try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* 브라우저가 늦게 놓는 파일은 임시 폴더에 남겨 둔다 */ } },
  };
}

class Page {
  problems = []; urls = []; bodies = []; #loaded = () => {}; #kinds = new Map(); // problems: 콘솔 오류, 보안 정책 위반, 처리하지 못한 예외
  constructor(send, close, context) { Object.assign(this, { send, close, context }); }
  async ready({ width = 1440, height = 900 } = {}) { await Promise.all(["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"].map((m) => this.send(m))); await this.send("Emulation.setFocusEmulationEnabled", { enabled: true }); await this.size(width, height); }
  on(method, p) {
    if (method === "Page.loadEventFired") this.#loaded();
    else if (method === "Log.entryAdded" && p.entry.level === "error") this.problems.push(`${p.entry.source}: ${p.entry.text} ${p.entry.url ?? ""}`);
    else if (method === "Runtime.exceptionThrown") this.problems.push(`예외: ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`);
    else if (method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "warning")) this.problems.push(`${p.type}: ${p.args.map((a) => a.value ?? a.description).join(" ")}`);
    else if (method === "Network.requestWillBeSent") { this.urls.push(p.request.url); this.#kinds.set(p.requestId, p.request.url); }
    else if (method === "Network.loadingFinished") { const url = this.#kinds.get(p.requestId); if (url?.includes("/v1/")) this.send("Network.getResponseBody", { requestId: p.requestId }).then((r) => this.bodies.push(r.body), () => {}); }
  }
  size(width, height, scale = 1) { return this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: width < 600 }); }
  async open(url) { const done = new Promise((ok) => { this.#loaded = ok; }), r = await this.send("Page.navigate", { url }); if (r.errorText) throw new Error(`${r.errorText}: ${url}`); if (r.loaderId) await this.#soon(done, url); } // 주소 끝의 # 뒤만 바뀌면 새로 읽지 않는다
  async reload() { const done = new Promise((ok) => { this.#loaded = ok; }); await this.send("Page.reload"); await this.#soon(done, "새로 고침"); }
  #soon(done, what) { return Promise.race([done, sleep(15_000).then(() => { throw new Error(`화면을 15초 안에 다 읽지 못함: ${what}`); })]); }
  async run(fn, ...args) { const r = await this.send("Runtime.evaluate", { expression: `Promise.resolve((${fn})(...${JSON.stringify(args)})).then((v) => v instanceof Node ? true : v)`, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; }
  async wait(fn, ...args) { const v = await until(() => this.run(fn, ...args), 10_000); if (!v) throw new Error(`화면에서 기다리던 것이 나오지 않음: ${fn} ${JSON.stringify(args)}\n${(await this.text()).slice(0, 600)}`); return v; }
  text(selector = "[role=main]") { return this.run((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? "", selector); }
  sees(text) { return this.wait((t) => document.body.innerText.replace(/\s+/g, " ").includes(t), text); }
  async key(key, times = 1) { for (; times > 0; times--) { const e = { key, code: key === " " ? "Space" : key, windowsVirtualKeyCode: KEYS[key], ...(key === "Enter" && { text: "\r" }), ...(key === " " && { text: " " }) }; await this.send("Input.dispatchKeyEvent", { type: e.text ? "keyDown" : "rawKeyDown", ...e }); await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...e, text: undefined }); } }
  type(text) { return this.send("Input.insertText", { text }); }
  // 화면에 보이는 요소 하나를 찾는다. 글자로 찾을 때는 정확히 같은 것을 고른다.
  find(selector, text) { return this.wait((s, t) => { const el = [...document.querySelectorAll(s)].find((x) => (t === undefined || t === null || x.innerText?.trim() === t || x.getAttribute("aria-label") === t) && x.getClientRects().length && x.closest("[inert]") === null); if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; return { x, y, width: r.width, height: r.height, left: r.x, top: r.y, isHit: el.contains(document.elementFromPoint(x, y)) }; }, selector, text ?? null); }
  async move(x, y) { await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }); }
  // 다시 그리는 동안 자리가 바뀌면 엉뚱한 곳을 누르게 되므로, 움직임이 멈춘 뒤에 누른다. 그리기가 밀리면 멈춘 것처럼 보이므로 두 번 그려질 때까지 기다렸다가 잰다.
  frames() { return this.run(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true))))); }
  async click(selector, text) { let { x, y } = await this.find(selector, text); for (let still = 0, i = 0; still < 3 && i < 100; i++) { await this.frames(); const r = await this.find(selector, text); still = r.x === x && r.y === y && r.isHit ? still + 1 : 0; ({ x, y } = r); } await this.move(x, y); for (const type of ["mousePressed", "mouseReleased"]) await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }); }
  async nameless() { const { nodes } = await this.send("Accessibility.getFullAXTree"); return nodes.filter((n) => !n.ignored && ["button", "link", "textbox", "searchbox", "radio", "combobox", "image", "img", "table"].includes(n.role?.value) && !n.name?.value?.trim()).map((n) => n.role.value); } // 이름이 없어 화면 읽기 프로그램이 알려 주지 못하는 것
  async shot(file) { writeFileSync(file, Buffer.from((await this.send("Page.captureScreenshot", { format: "png" })).data, "base64")); }
}

// 화면 안에서 돌려, 창을 넘어가거나 잘린 글자와 흐린 글자를 찾는다. 사용법: p.run(look)
export const look = () => {
  const ink = document.createElement("canvas").getContext("2d", { willReadFrequently: true }), rgb = (c) => { ink.clearRect(0, 0, 1, 1); ink.fillStyle = c; ink.fillRect(0, 0, 1, 1); return [...ink.getImageData(0, 0, 1, 1).data]; }, lum = (c) => { const [r, g, b] = c.map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const under = (el) => { const over = []; for (let e = el; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c[3]) over.push(c); if (c[3] === 255) break; } return over.reverse().reduce((a, c) => a.map((v, i) => v + (c[i] - v) * c[3] / 255), [255, 255, 255]); };
  const out = [], cut = [], faint = new Set();
  for (const el of document.querySelectorAll("body *")) {
    if (!["TD", "TH"].includes(el.tagName) && ![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el), text = el.textContent.trim().slice(0, 40); if (r.width < 2 || r.height < 2 || s.visibility === "hidden" || el.closest("[inert], dialog:not([open]), title, style, script")) continue;
    if (r.right > innerWidth + 1 || r.left < -1) out.push(text); if (el.clientWidth && el.scrollWidth > el.clientWidth + 1 && s.overflowX !== "visible") cut.push(text);
    if (el.closest(":disabled, [aria-disabled=true]") || ["TD", "TH"].includes(el.tagName)) continue; const a = lum(rgb(el instanceof SVGElement ? s.fill : s.color)), b = lum(under(el instanceof SVGElement ? el.closest("svg").parentElement : el)), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); if (ratio < 4.5) faint.add(`${text} ${ratio.toFixed(1)}`);
  }
  return { wide: document.documentElement.scrollWidth - innerWidth, out, cut, faint: [...faint] };
};
