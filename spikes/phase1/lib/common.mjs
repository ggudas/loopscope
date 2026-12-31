// 실험 공통: 경로, 깨끗한 환경변수, 작은 서버 도우미.
// 실사용 설정(~/.claude, ~/.codex, EchoLoop 훅)을 상속하지 않는 것이 이 파일의 핵심 역할이다.
import http from "node:http";
import { mkdirSync, writeFileSync, appendFileSync, readdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

export const LIB = dirname(fileURLToPath(import.meta.url));
export const SPIKE = dirname(LIB);
// 원본 캡처에는 경로·이메일 등이 섞일 수 있어 프로젝트 밖(임시 폴더)에만 둔다.
export const RAW = resolve(process.env.LOOPSCOPE_RAW ?? join(tmpdir(), "loopscope-phase1"));

const APPDATA_NPM = dirname(process.execPath);
export const BIN = {
  "claude-cli": process.env.CLAUDE_CLI ?? join(APPDATA_NPM, "node_modules/@anthropic-ai/claude-code/bin/claude.exe"),
  "claude-desktop": process.env.CLAUDE_DESKTOP,
  "codex-cli": process.env.CODEX_CLI ?? join(process.env.LOCALAPPDATA ?? "", "Programs/OpenAI/Codex/bin/codex.exe"),
  "codex-desktop": process.env.CODEX_DESKTOP,
};

// 부모 세션(Claude 데스크톱)의 CLAUDE_*, ANTHROPIC_*, OTEL_*, CODEX_* 값을 모두 제거한다.
export function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDE|ANTHROPIC|OTEL|CODEX|OPENAI|TRACE|LOOPSCOPE|CCR_|MCP_)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

export function runDir(name) {
  const dir = join(RAW, "runs", name);
  mkdirSync(join(dir, "hooks"), { recursive: true });
  return dir;
}

// 새 CODEX_HOME마다 Codex가 플러그인 저장소를 내려받아 수십 MB가 쌓인다. 실험이 만든 homes 아래만 지운다.
export function tidy(home) {
  if (!resolve(home).startsWith(join(RAW, "homes"))) throw new Error("실험용 홈이 아님: " + home);
  try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 아직 쓰는 중이면 다음 실행에서 지운다 */ }
}

// 새 CODEX_HOME에서는 Codex가 띄운 git이 출력을 물려받아, Codex가 끝난 뒤에도 close가 수십 초 늦게 온다. 프로세스 종료를 기준으로 하고 남은 출력만 잠깐 기다린다.
export const ended = (child) => new Promise((ok) => {
  child.once("close", ok); child.once("exit", (code) => setTimeout(ok, 700, code));
});

export const readBody = (req) => new Promise((ok, fail) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => ok(Buffer.concat(chunks))).on("error", fail);
});

export const listen = (server, port = 0) => new Promise((ok) =>
  server.listen(port, "127.0.0.1", () => ok(server.address().port)));

export const jsonl = (file, value) => appendFileSync(file, JSON.stringify(value) + "\n");
export const readJsonl = (file) => existsSync(file)
  ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
export const readHooks = (dir) => readdirSync(join(dir, "hooks")).sort()
  .map((f) => JSON.parse(readFileSync(join(dir, "hooks", f), "utf8"))).sort((a, b) => a.startedAt - b.startedAt);

// OTLP/HTTP JSON 수신기. 받은 그대로 저장하고 빈 성공 응답을 보낸다.
export async function startOtlp(dir, port = 0) {
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const signal = req.url.replace(/^.*\/v1\//, "");
    let data;
    try { data = JSON.parse(body.toString("utf8")); } catch { data = { undecoded: true, bytes: body.length }; }
    jsonl(join(dir, "otlp.jsonl"), { at: Date.now(), signal, type: req.headers["content-type"], data });
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  return { port: await listen(server, port), close: () => server.close() };
}

const plain = (v) => v == null ? null
  : "stringValue" in v ? v.stringValue : "intValue" in v ? Number(v.intValue)
  : "doubleValue" in v ? v.doubleValue : "boolValue" in v ? v.boolValue
  : "arrayValue" in v ? (v.arrayValue.values ?? []).map(plain)
  : "kvlistValue" in v ? attrs(v.kvlistValue.values) : v;
export const attrs = (list = []) => Object.fromEntries(list.map(({ key, value }) => [key, plain(value)]));

// 로그 기록의 발생 시각(ms). Codex는 timeUnixNano를 문자열 "0"으로 보내므로 0은 "없음"으로 다룬다.
export const logTime = (l, a = {}) => [Number(l.timeUnixNano) / 1e6, Number(l.observedTimeUnixNano) / 1e6, Date.parse(a["event.timestamp"] ?? "")].find((t) => t > 0) ?? NaN;

// 저장한 OTLP 묶음을 이벤트·스팬·메트릭 목록으로 편다.
export function readOtlp(dir) {
  const out = { logs: [], spans: [], metrics: [], resource: {}, undecoded: 0 };
  for (const { signal, data } of readJsonl(join(dir, "otlp.jsonl"))) {
    if (data.undecoded) { out.undecoded++; continue; }
    for (const r of data.resourceLogs ?? []) {
      Object.assign(out.resource, attrs(r.resource?.attributes));
      for (const s of r.scopeLogs ?? []) for (const l of s.logRecords ?? []) {
        const a = attrs(l.attributes);
        out.logs.push({ name: a["event.name"] ?? l.eventName ?? plain(l.body), body: plain(l.body), time: logTime(l, a), traceId: l.traceId, spanId: l.spanId, attrs: a });
      }
    }
    for (const r of data.resourceSpans ?? []) {
      Object.assign(out.resource, attrs(r.resource?.attributes));
      for (const s of r.scopeSpans ?? []) for (const p of s.spans ?? [])
        out.spans.push({ name: p.name, traceId: p.traceId, spanId: p.spanId, parent: p.parentSpanId, start: Number(p.startTimeUnixNano) / 1e6, end: Number(p.endTimeUnixNano) / 1e6, status: p.status?.code, attrs: attrs(p.attributes), events: (p.events ?? []).map((e) => ({ name: e.name, attrs: attrs(e.attributes) })) });
    }
    for (const r of data.resourceMetrics ?? []) for (const s of r.scopeMetrics ?? []) for (const m of s.metrics ?? []) {
      const kind = ["sum", "gauge", "histogram", "exponentialHistogram"].find((k) => m[k]);
      for (const d of m[kind]?.dataPoints ?? []) out.metrics.push({ name: m.name, kind, value: d.asInt ?? d.asDouble ?? { count: d.count, sum: d.sum }, attrs: attrs(d.attributes) });
    }
  }
  return out;
}

export const save = (dir, name, value) =>
  writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value, null, 2));
