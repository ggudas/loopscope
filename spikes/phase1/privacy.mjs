// 개인정보 검증: (1) 원본의 어느 필드에 민감값이 실리는지 찾고 (2) 필터를 거쳐 디스크에 쓴 결과에 하나도 없는지 확인한다.
// 사용법: node privacy.mjs [실행 이름...]   — 값은 출력하지 않고 종류·필드·횟수만 보여 준다.
import { hostname, userInfo } from "node:os";
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RAW, readHooks, readOtlp, save } from "./lib/common.mjs";
import { createFilter } from "./lib/filter.mjs";

const runs = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const names = runs.length ? runs : readdirSync(join(RAW, "runs")).filter((n) => !n.startsWith("bench"));

// 민감값: 심어 둔 표식 + 이 PC와 계정의 실제 값(원본에서 직접 모아 대조한다)
const SECRET_KEYS = /^(user\.(id|email|account_uuid|account_id)|organization\.id|host\.name)$/;
const CLASS = {
  "프롬프트": /CANARY-(PROMPT|SUBPROMPT)/, "AI 답변": /CANARY-ANSWER/, "명령어": /CANARY-(CMD|DESC)|printf 'CANARY|Write-Output/, "명령 출력": /CANARY-(OUT|ERR)/,
  "MCP 인자": /CANARY-ARG/, "MCP 응답": /CANARY-(MCPOUT|MCPERR|RPCERR)/, "파일 내용": /CANARY-FILE/, "계획 내용": /CANARY-PLAN/, "API 오류문": /CANARY-APIERR/,
  "프로젝트 경로": /CANARY-PATH/, "홈·사용자명": new RegExp(userInfo().username.replace(/[^\w]/g, "\\$&"), "i"), "PC 이름": new RegExp(hostname().replace(/[^\w]/g, "\\$&"), "i"),
};
const leaves = function* (v, path = "") {
  if (v === null || v === undefined) return;
  if (typeof v === "object") { for (const [k, x] of Object.entries(v)) yield* leaves(x, Array.isArray(v) ? path + "[]" : path ? `${path}.${k}` : k); return; }
  yield [path, String(v)];
};

const found = {}, rawIds = new Set(), accounts = new Set(), events = [], counts = {};
const hit = (cls, client, channel, where) => { const k = `${cls}|${client}|${channel}`; ((found[k] ??= {})[where] ??= 0); found[k][where]++; };
const filters = {}; // 프로젝트 별칭은 등록 정보에서 오고, 경로는 필터에 전달하지 않는다
const secret = Buffer.from("lab-only-secret-lab-only-secret!"); // 제품에서는 설치 때 무작위로 만들어 사용자 PC에만 둔다

for (const run of names) {
  const client = run.startsWith("claude") ? "claude" : "codex", dir = join(RAW, "runs", run);
  const f = (filters[client] ??= createFilter({ secret, project: "lab" }));
  const scan = (channel, where, value) => { for (const [path, text] of leaves(value)) for (const [cls, re] of Object.entries(CLASS)) if (re.test(text)) hit(cls, client, channel, `${where}.${path}`); };
  for (const { startedAt, payload: p } of readHooks(dir)) {
    scan("훅", p.hook_event_name, p);
    for (const k of ["session_id", "prompt_id", "turn_id", "tool_use_id", "agent_id", "request_id", "thread_id", "response_id"]) if (p[k]) rawIds.add(p[k]);
    const e = f.hook(client, startedAt, p); (counts[`${client} 훅`] ??= [0, 0])[0]++; if (e) { events.push(e); counts[`${client} 훅`][1]++; }
  }
  const o = readOtlp(dir);
  for (const [k, v] of Object.entries(o.resource)) { scan("OTel 리소스", "resource", { [k]: v }); if (SECRET_KEYS.test(k)) { accounts.add(String(v)); hit("계정 식별자", client, "OTel 리소스", k); } }
  for (const l of o.logs) {
    scan("OTel 로그", l.name, l.attrs); scan("OTel 로그", l.name, { "(body)": l.body });
    for (const [k, v] of Object.entries(l.attrs)) if (SECRET_KEYS.test(k) && v) { accounts.add(String(v)); hit("계정 식별자", client, "OTel 로그", k); }
    for (const k of ["session.id", "conversation.id", "prompt.id", "tool_use_id", "call_id", "request_id", "client_request_id"]) if (l.attrs[k]) rawIds.add(l.attrs[k]);
    const e = f.otel(client, l.time, l.name, l.attrs); (counts[`${client} OTel`] ??= [0, 0])[0]++; if (e) { events.push(e); counts[`${client} OTel`][1]++; }
  }
  for (const s of o.spans) { scan("OTel 스팬", s.name, s.attrs); for (const ev of s.events) scan("OTel 스팬", `${s.name}>${ev.name}`, ev.attrs); }
  for (const m of o.metrics) { scan("OTel 메트릭", m.name, m.attrs); for (const [k, v] of Object.entries(m.attrs)) if (SECRET_KEYS.test(k) && v) { accounts.add(String(v)); hit("계정 식별자", client, "OTel 메트릭", k); } }
}

console.log(`■ 원본에 실린 민감값 (실행 ${names.length}개)`);
const report = {};
for (const [k, where] of Object.entries(found).sort()) {
  const [cls, client, channel] = k.split("|");
  const top = Object.entries(where).sort((a, b) => b[1] - a[1]); (report[cls] ??= []).push({ client, channel, fields: Object.fromEntries(top) });
  console.log(`${cls.padEnd(8)} ${client.padEnd(6)} ${channel.padEnd(8)} ${String(top.reduce((n, [, c]) => n + c, 0)).padStart(5)}회  ${top.slice(0, process.argv.includes("--all") ? 99 : 5).map(([w]) => w).join(", ")}${top.length > 5 ? ` 외 ${top.length - 5}` : ""}`);
}

// 필터 결과를 실제 저장 방식(SQLite WAL)으로 디스크에 쓴 뒤, 파일 바이트 전체를 검색한다.
const out = join(RAW, "view"); mkdirSync(out, { recursive: true });
const db = join(out, "filtered.db"); for (const x of ["", "-wal", "-shm"]) rmSync(db + x, { force: true });
const sql = new DatabaseSync(db); sql.exec("PRAGMA journal_mode=WAL; CREATE TABLE event(id INTEGER PRIMARY KEY, kind TEXT, body TEXT)");
const add = sql.prepare("INSERT INTO event(kind, body) VALUES(?, ?)"); sql.exec("BEGIN"); for (const e of events) add.run(e.kind, JSON.stringify(e)); sql.exec("COMMIT");
const bytes = () => ["", "-wal"].filter((x) => existsSync(db + x)).map((x) => readFileSync(db + x).toString("latin1")).join("\n"); // 저장 문자열은 모두 ASCII여야 하므로 latin1로 충분
const disk = bytes(), text = events.map((e) => JSON.stringify(e)).join("\n");
const count = (hay, needle) => needle instanceof RegExp ? (hay.match(new RegExp(needle.source, needle.flags.replace("g", "") + "g")) ?? []).length : hay.split(needle).length - 1;
const leaks = {};
for (const [cls, re] of Object.entries({ ...CLASS, "표식 전체": /CANARY/ })) leaks[cls] = count(disk, re) + count(text, re);
leaks["계정 식별자"] = [...accounts].filter((v) => v.length > 3).reduce((n, v) => n + count(disk, v), 0);
leaks["원본 세션·턴·호출 ID"] = [...rawIds].filter((v) => v.length > 3).reduce((n, v) => n + count(disk, v), 0);
leaks["드라이브 경로"] = count(disk, /[A-Za-z]:\\\\?[A-Za-z]/); leaks["이메일 형태"] = count(disk, /[\w.+-]+@[\w-]+\.[\w.]+/);
console.log(`\n■ 필터 후: 이벤트 ${events.length}개를 SQLite에 저장 (${Object.entries(counts).map(([k, [a, b]]) => `${k} ${a}→${b}`).join(", ")})`);
console.log(Object.entries(leaks).map(([k, n]) => `${k} ${n}`).join(" | "));
// 자유 문자열이 숨어들 틈이 없는지: 저장된 문자열 값 중 가명·시각을 뺀 고유값 전체를 보여 준다
const free = {}; for (const e of events) for (const [k, v] of Object.entries(e)) if (typeof v === "string" && k !== "at" && !/^[a-z]_[0-9a-f]{16}$/.test(v)) (free[k] ??= new Set()).add(v);
console.log("\n■ 저장된 문자열의 전체 종류 (가명·시각 제외)"); for (const [k, v] of Object.entries(free)) console.log(`${k}: ${[...v].sort().join(", ")}`);
const total = Object.values(leaks).reduce((a, b) => a + b, 0); console.log(`\n판정: 저장 결과의 민감정보 ${total}건 → ${total === 0 ? "통과" : "실패"}`);
save(out, "privacy.json", { runs: names, report, leaks, counts, free: Object.fromEntries(Object.entries(free).map(([k, v]) => [k, [...v]])) });
sql.close(); process.exit(total ? 1 : 0);
