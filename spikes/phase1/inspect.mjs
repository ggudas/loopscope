// 사용법: node inspect.mjs <실행 이름> [timeline|fields|otel|mcp|api]   — 값 대신 구조와 식별자 일치 여부를 보여 준다.
import { join } from "node:path";
import { RAW, readHooks, readJsonl, readOtlp } from "./lib/common.mjs";
const [name, view = "timeline"] = process.argv.slice(2);
const dir = join(RAW, "runs", name);
const hooks = readHooks(dir);
const t0 = hooks[0]?.startedAt ?? 0;
const short = (v) => typeof v === "string" && v.length > 14 ? v.slice(0, 6) + "…" + v.slice(-4) : v;

if (view === "timeline") for (const { startedAt, receivedAt, payload: p } of hooks) {
  const r = p.tool_response;
  console.log([String(Math.round(startedAt - t0)).padStart(6), `+${Math.round(receivedAt - startedAt)}`.padStart(4), p.hook_event_name.padEnd(19),
    [p.tool_name, p.tool_use_id && short(p.tool_use_id), p.agent_id && `agent=${short(p.agent_id)}`, p.agent_type && `type=${p.agent_type}`,
     p.duration_ms !== undefined && `dur=${p.duration_ms}`, p.is_interrupt !== undefined && `is_interrupt=${p.is_interrupt}`,
     r !== undefined && `resp=${typeof r === "object" ? (Array.isArray(r) ? "array" : "{" + Object.keys(r ?? {}).slice(0, 8) + "}") : typeof r}`,
     typeof p.error === "string" && `error=${JSON.stringify(p.error.slice(0, 60))}`, p.status && `status=${p.status}`, p.token_usage && `usage=${JSON.stringify(p.token_usage)}`,
     p.source && `source=${p.source}`, p.reason && `reason=${String(p.reason).slice(0, 60)}`, p.via && `via=${p.via}`, p.turn_id && `turn=${short(p.turn_id)}`, p.prompt_id && `prompt=${short(p.prompt_id)}`].filter(Boolean).join(" ")].join(" "));
}
if (view === "fields") {
  const seen = {};
  for (const { payload: p } of hooks) { const e = (seen[p.hook_event_name] ??= { n: 0, f: {} }); e.n++; for (const [k, v] of Object.entries(p)) (e.f[k] ??= new Set()).add(v === null ? "null" : Array.isArray(v) ? "array" : typeof v); }
  for (const [e, { n, f }] of Object.entries(seen)) console.log(`${e} ×${n}: ${Object.entries(f).map(([k, t]) => `${k}:${[...t].join("|")}`).join(", ")}`);
}
if (view === "otel") {
  const o = readOtlp(dir);
  console.log("resource:", Object.keys(o.resource).join(", "), "| undecoded:", o.undecoded);
  const g = {};
  for (const l of o.logs) { const e = (g[l.name] ??= { n: 0, k: new Set(), trace: 0 }); e.n++; if (l.traceId) e.trace++; Object.keys(l.attrs).forEach((k) => e.k.add(k)); }
  for (const [k, v] of Object.entries(g)) console.log(`log ${k} ×${v.n}${v.trace ? ` trace=${v.trace}` : ""}: ${[...v.k].join(", ")}`);
  const m = {}; for (const x of o.metrics) (m[x.name] ??= new Set()).add(Object.keys(x.attrs).join(","));
  for (const [k, v] of Object.entries(m)) console.log(`metric ${k}: ${[...v].slice(0, 2).join(" | ")}`);
  const s = {}; for (const x of o.spans) { const e = (s[x.name] ??= { n: 0, k: new Set() }); e.n++; Object.keys(x.attrs).forEach((k) => e.k.add(k)); }
  for (const [k, v] of Object.entries(s)) console.log(`span ${k} ×${v.n}: ${[...v.k].join(", ")}`);
}
if (view === "mcp") for (const r of readJsonl(join(dir, "mcp.jsonl"))) console.log(JSON.stringify({ ...r, args: undefined }));
if (view === "api") for (const r of readJsonl(join(dir, "api.jsonl"))) console.log(JSON.stringify({ ...r, tools: r.tools?.length }));
