// 세션별 수집용 서버 안에서 하는 일: 키 확인 → 허용한 프로젝트인지 확인 → 필터. 원문은 이 프로세스 밖으로 나가지 않는다.
import { readFileSync, statSync } from "node:fs"; import { dirname, join, relative, resolve } from "node:path";
import { createFilter } from "./filter.mjs";

const norm = (p) => resolve(p).toLowerCase(); // Windows 경로는 대소문자를 구분하지 않는다
// 워크트리의 .git은 폴더가 아니라 "gitdir: <본 저장소>/.git/worktrees/<이름>"이 적힌 파일이다. git을 실행하지 않고 이 파일만 읽는다. 서브모듈은 바깥 저장소의 일부로 본다.
const repository = (dir) => { try { const f = join(dir, ".git"); if (statSync(f).isDirectory()) return {}; const main = /^gitdir: (.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/\r\n]+\s*$/.exec(readFileSync(f, "utf8"))?.[1]; return main ? { main: resolve(dir, main) } : null; } catch { return null; } };

// 세션을 시작한 폴더에서 위로 올라가며 처음 만나는 등록 폴더를 찾는다. 등록하지 않은 저장소의 뿌리를 만나면 멈추므로,
// 여러 저장소를 담은 상위 폴더를 등록해도 그 안의 다른 저장소가 딸려 오지 않는다. 워크트리는 본 저장소의 같은 위치로 본다.
export function findProject(start, projects) {
  if (typeof start !== "string" || !start) return null;
  const roots = new Map(projects.map((p) => [norm(p.root), p.alias]));
  const up = (from, follow) => { for (let d = resolve(from); ; d = dirname(d)) {
    if (roots.has(norm(d))) return roots.get(norm(d));
    const repo = repository(d); if (repo) return repo.main && follow ? up(join(repo.main, relative(d, resolve(from))), false) : null;
    if (dirname(d) === d) return null;
  } };
  return up(start, true);
}

// 훅 설정의 입력 틀. 원본 훅과 같은 필드 이름을 쓰되 필요한 것만 적는다.
const ref = (path) => "${" + path + "}", take = (key, names) => ({ key, ...Object.fromEntries(["hook_event_name", "session_id", "cwd", ...names].map((n) => [n, ref(n)])) });
// Claude: 없는 필드는 빈 값이 된다. prompt와 error에는 원문이 있지만 이 서버까지만 온다(백그라운드 완료 알림과 종료 코드를 꺼내는 데 필요).
export function claudeInputs(key) {
  const who = ["prompt_id", "agent_id", "agent_type"], call = [...who, "tool_use_id", "tool_name"], t = (...n) => take(key, [...who, ...n]);
  return { SessionStart: t("source"), UserPromptSubmit: t("prompt"), PreToolUse: take(key, call), PostToolUse: { ...take(key, [...call, "duration_ms"]), tool_response: { backgroundTaskId: ref("tool_response.backgroundTaskId") } }, PostToolUseFailure: take(key, [...call, "duration_ms", "is_interrupt", "error"]), PermissionRequest: t("tool_name"), SubagentStart: t(), SubagentStop: t(), PreCompact: t("trigger"), PostCompact: t("trigger"), Stop: t(), StopFailure: t("error"), Interrupt: t() };
}
// Codex: 이벤트에 없는 필드를 하나라도 적으면 그 훅이 실패하므로 이벤트마다 존재하는 것만 적는다. 원문 필드는 하나도 없다.
export function codexInputs(key) {
  const t = (...n) => take(key, ["turn_id", ...n]), model = ["model", "request_id", "attempt_number", "kind"];
  return { SessionStart: take(key, ["source"]), UserPromptSubmit: t(), PreToolUse: t("tool_use_id", "tool_name"), PostToolUse: t("tool_use_id", "tool_name"), PermissionRequest: t("tool_name"), PreModelRequest: t(...model), PostModelRequest: t(...model, "status", "token_usage"), SubagentStart: t("agent_id", "agent_type"), SubagentStop: t("agent_id", "agent_type"), PreCompact: t("trigger"), PostCompact: t("trigger"), Stop: t(), Interrupt: t() };
}
// timeout은 수집용 서버가 고장 났을 때 원래 작업이 기다리는 최대 시간이다. 기록보다 작업이 먼저이므로 짧게 두고, 서버가 뜨기를 기다려야 하는 첫 훅만 조금 길게 준다.
export const mcpHooks = (server, inputs, first = 2, rest = 1) => Object.fromEntries(Object.entries(inputs).map(([event, input]) => [event, [{ hooks: [{ type: "mcp_tool", server, tool: "ingest", timeout: /^(SessionStart|UserPromptSubmit)$/.test(event) ? first : rest, input }] }]]));

// policy: { key, secret(16진수), projects: [{ root, alias }] }. startDir: Claude가 서버에 알려 주는 시작 폴더(CLAUDE_PROJECT_DIR). Codex는 훅의 cwd를 쓴다.
export function createIntake(client, policy, startDir) {
  const filters = new Map(), sessions = new Map(); // 원본 세션 → 필터 또는 null(허용 안 함). 시작한 폴더로 한 번만 정하고, 이후 폴더를 옮겨도 바꾸지 않는다.
  const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== "" && !(typeof v === "string" && v.startsWith("${"))).map(([k, v]) => [k, v && typeof v === "object" && !Array.isArray(v) ? clean(v) : v]));
  return {
    accept(args, at = Date.now()) {
      if (args?.key !== policy.key) return { kind: "rejected" }; // 모델이 직접 부른 경우. 내용은 보지 않는다.
      const p = clean(args); if (!p.session_id) return null;
      if (!sessions.has(p.session_id)) { const alias = findProject(startDir || p.cwd, policy.projects); if (alias && !filters.has(alias)) filters.set(alias, createFilter({ secret: Buffer.from(policy.secret, "hex"), project: alias })); sessions.set(p.session_id, alias ? filters.get(alias) : null); }
      const f = sessions.get(p.session_id); if (!f) return null; const e = f.hook(client, at, p); return e && !e.tool?.startsWith("mcp__loopscope") ? e : null; // LoopScope 자신의 도구는 세지 않는다
    },
  };
}
