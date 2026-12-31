// 수집기와 주고받는 부분. 화면 키는 이 브라우저에만 두고 요청 헤더로만 보낸다.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Change } from "../../src/api.ts";

const STORE = "loopscope.view", HEADER = "x-loopscope-view";
const SILENT_MS = 40_000, LOST_MS = 2_000, HIDDEN_MS = 5_000; // 수집기는 15초마다 신호를 보낸다

// 값 하나를 여러 컴포넌트가 함께 본다.
function shared<T>(value: T) {
  const seen = new Set<() => void>();
  return { get: () => value, set: (v: T) => { if (v !== value) { value = v; for (const f of seen) f(); } }, subscribe: (f: () => void) => { seen.add(f); return () => { seen.delete(f); }; } };
}
const use = <T,>(s: ReturnType<typeof shared<T>>) => useSyncExternalStore(s.subscribe, s.get);

// ── 들어오기 ── out: 키가 없음, used: 주소의 코드를 이미 썼거나 시간이 지남, refused: 저장해 둔 키가 더는 맞지 않음
export type Access = "in" | "out" | "used" | "refused";
let key = (() => { try { return localStorage.getItem(STORE); } catch { return null; } })();
const access = shared<Access>(key ? "in" : "out");
export const useAccess = () => use(access);
const keep = (v: string | null) => { key = v; try { if (v) localStorage.setItem(STORE, v); else localStorage.removeItem(STORE); } catch { /* 저장을 막아 둔 브라우저에서는 이 탭에서만 쓴다 */ } };

// loopscope open이 연 주소에는 한 번만 쓸 수 있는 코드가 들어 있다. 주소와 방문 기록에 남지 않게 먼저 지운다.
export async function enter(): Promise<void> {
  const code = /^#c=([\w-]{8,64})$/.exec(window.location.hash)?.[1];
  if (!code) return;
  window.history.replaceState(null, "", "#/sessions"); window.dispatchEvent(new HashChangeEvent("hashchange"));
  try {
    const res = await fetch("/v1/enter", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    if (res.ok) { keep(((await res.json()) as { key: string }).key); access.set("in"); } else if (!key) access.set("used");
  } catch { if (!key) access.set("used"); }
}
const refused = () => { keep(null); access.set("refused"); };

export async function get<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  const res = await fetch(path, { headers: { [HEADER]: key ?? "" }, cache: "no-store", ...(signal && { signal }) });
  if (res.status === 401) refused();
  if (res.status === 404) return null; // 지워졌거나 볼 수 없는 기록
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as T;
}

// ── 바뀐 것 듣기 ── 어느 세션이 바뀌었는지만 온다. 내용은 화면이 필요한 만큼 다시 읽는다.
export interface Link { state: "connecting" | "live" | "lost"; at: number | null } // at: 마지막으로 신호를 받은 시각
const link = shared<Link>({ state: "connecting", at: null }), listeners = new Set<(c: Change) => void>();
export const useLink = () => use(link);
const tell = (c: Change) => { for (const f of [...listeners]) f(c); };
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((ok) => { const t = setTimeout(ok, ms); signal.addEventListener("abort", () => { clearTimeout(t); ok(); }, { once: true }); });

async function follow(stop: AbortSignal) {
  let wait = 500, at: number | null = link.get().at, late: ReturnType<typeof setTimeout> | undefined;
  while (!stop.aborted) {
    const silent = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    const heard = () => { clearTimeout(timer); timer = setTimeout(() => silent.abort(), SILENT_MS); };
    try {
      heard();
      const res = await fetch("/v1/changes", { headers: { [HEADER]: key ?? "" }, cache: "no-store", signal: AbortSignal.any([stop, silent.signal]) });
      if (res.status === 401) { refused(); return; }
      if (!res.ok || !res.body) throw new Error(String(res.status));
      clearTimeout(late); late = undefined; wait = 500; at = Date.now(); link.set({ state: "live", at });
      tell({ sessions: "all", at }); // 끊긴 동안 바뀐 것을 모르므로 모두 다시 읽는다
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader(); let rest = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        heard(); at = Date.now();
        const parts = (rest + value).split("\n\n"); rest = parts.pop() ?? "";
        for (const p of parts) if (p.startsWith("data: ")) tell(JSON.parse(p.slice(6)) as Change);
      }
    } catch { /* 연결이 끊기거나 거부됨. 아래에서 기다렸다가 다시 잇는다 */ } finally { clearTimeout(timer); }
    if (stop.aborted) break;
    const seen = at; if (link.get().state === "live") link.set({ state: "connecting", at: seen });
    late ??= setTimeout(() => link.set({ state: "lost", at: seen }), LOST_MS); // 수집기를 잠깐 다시 켤 때는 알리지 않는다
    await sleep(wait, stop); wait = Math.min(5_000, wait * 2);
  }
  clearTimeout(late);
}
// 탭이 보일 때만 연결한다. 브라우저는 한 주소에 연결을 여섯 개까지만 열기 때문이다.
export function useLiveLink(on: boolean) {
  useEffect(() => {
    if (!on) return;
    let stop: AbortController | null = null, timer: ReturnType<typeof setTimeout> | undefined;
    const sync = () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") { if (!stop) { stop = new AbortController(); void follow(stop.signal); } }
      else timer = setTimeout(() => { stop?.abort(); stop = null; }, HIDDEN_MS);
    };
    document.addEventListener("visibilitychange", sync); sync();
    return () => { document.removeEventListener("visibilitychange", sync); clearTimeout(timer); stop?.abort(); };
  }, [on]);
}

// ── 읽기 ── 주소가 바뀌거나 관련된 기록이 바뀌면 다시 읽는다. 새 답이 올 때까지 앞의 답을 그대로 둔다.
export interface Answer<T> { path: string | null; data: T | null; state: "loading" | "ready" | "missing" | "failed" } // path: data를 받은 주소
export function useAnswer<T>(path: string | null, { concerns = () => true, every = 250, poll = 0 }: { concerns?: (c: Change) => boolean; every?: number; poll?: number } = {}): Answer<T> {
  const [answer, setAnswer] = useState<Answer<T>>({ path: null, data: null, state: "loading" }), relevant = useRef(concerns);
  useEffect(() => { relevant.current = concerns; });
  useEffect(() => {
    if (path === null) return;
    const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined, busy = false, again = false, last = 0;
    const later = (ms: number) => { timer ??= setTimeout(() => { timer = undefined; void load(); }, ms); };
    const soon = () => { if (busy) again = true; else later(Math.max(0, last + every - performance.now())); };
    const load = async () => {
      busy = true; last = performance.now(); let failed = false;
      try { const data = await get<T>(path, stop.signal); if (!stop.signal.aborted) setAnswer({ path, data, state: data === null ? "missing" : "ready" }); }
      catch { failed = true; if (!stop.signal.aborted) setAnswer((a) => ({ ...a, state: "failed" })); }
      busy = false;
      if (stop.signal.aborted) return;
      if (again) { again = false; soon(); } else if (failed) later(2_000); else if (poll) later(poll);
    };
    const heard = (c: Change) => { if (relevant.current(c)) { clearTimeout(timer); timer = undefined; soon(); } };
    listeners.add(heard); void load();
    return () => { listeners.delete(heard); stop.abort(); clearTimeout(timer); };
  }, [path, every, poll]);
  return path === null ? { path: null, data: null, state: "loading" } : answer;
}
export const about = (session: string | null) => (c: Change) => c.sessions === "all" || (session !== null && c.sessions.includes(session));

// 진행 중인 막대를 움직이는 시계. 수집기와 같은 PC라서 시각을 맞출 필요가 없다.
export function useNow(active: boolean, every = 500): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { if (!active) return; setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), every); return () => clearInterval(t); }, [active, every]);
  return now;
}
