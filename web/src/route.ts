// 주소의 # 뒤에 지금 보는 것을 적는다. 새로 고치거나 닫았다 열어도 같은 기록이 나온다. 가명 ID만 들어간다.
import { useSyncExternalStore } from "react";
import type { Client } from "../../src/events.ts";

const STATS = ["tools", "usage", "alerts"] as const; // 기간과 제품을 고르는 화면
export type StatsRoute = { view: (typeof STATS)[number]; days: number; client: Client | null };
export type Route =
  | { view: "sessions"; session: string | null; turn: string; call: string | null } // turn이 latest면 새 턴을 따라간다
  | StatsRoute
  | { view: "status" };
export const DAYS = [1, 7, 14, 90] as const;

const product = (v: string | null): Client | null => v === "codex" || v === "claude" ? v : null;
export function parse(hash: string): Route {
  const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?"), [view, a, b, c] = path.split("/"), q = new URLSearchParams(query), stats = STATS.find((v) => v === view);
  if (stats) { const days = Number(q.get("days")); return { view: stats, days: DAYS.find((d) => d === days) ?? 7, client: product(q.get("client")) }; }
  if (view === "status") return { view };
  const session = /^s_[0-9a-f]{16}$/.test(a ?? "") ? a! : null;
  return { view: "sessions", session, turn: session && /^t_[0-9a-f]{16}$/.test(b ?? "") ? b! : "latest", call: session && /^[cre]_[0-9a-f]{16,24}(:\d{0,6})?$/.test(c ?? "") ? c! : null };
}
export function href(r: Route): string {
  if (r.view === "status") return "#/status";
  if (r.view !== "sessions") { const q = new URLSearchParams(); if (r.days !== 7) q.set("days", String(r.days)); if (r.client) q.set("client", r.client); return `#/${r.view}${q.size ? `?${q}` : ""}`; }
  if (!r.session) return "#/sessions";
  return `#/sessions/${r.session}${r.call ? `/${r.turn}/${r.call}` : r.turn === "latest" ? "" : `/${r.turn}`}`;
}

const subscribe = (f: () => void) => { window.addEventListener("hashchange", f); return () => window.removeEventListener("hashchange", f); };
export const useHash = () => useSyncExternalStore(subscribe, () => window.location.hash);
export function go(r: Route, replace = false) {
  const to = href(r);
  if (to === window.location.hash) return;
  if (!replace) { window.location.hash = to; return; }
  window.history.replaceState(null, "", to); window.dispatchEvent(new HashChangeEvent("hashchange"));
}
