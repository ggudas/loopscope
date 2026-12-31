// 종단 시험 공통: 실행 파일 위치, 깨끗한 환경변수, 작은 서버 도우미
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// CLI 출력 원본에는 경로가 들어 있으므로 프로젝트 밖(임시 폴더)에 둔다.
export const RAW = resolve(process.env.LOOPSCOPE_E2E ?? join(tmpdir(), "loopscope-e2e"));
export const BIN = {
  "claude-cli": process.env.CLAUDE_CLI ?? join(dirname(process.execPath), "node_modules/@anthropic-ai/claude-code/bin/claude.exe"),
  "claude-desktop": process.env.CLAUDE_DESKTOP,
  "codex-cli": process.env.CODEX_CLI ?? join(process.env.LOCALAPPDATA ?? "", "Programs/OpenAI/Codex/bin/codex.exe"),
  "codex-desktop": process.env.CODEX_DESKTOP,
};
export function chosen(argv, fallback = Object.keys(BIN).filter((b) => BIN[b] && existsSync(BIN[b]))) {
  const list = argv.filter((a) => !a.startsWith("--"));
  for (const b of list) if (!BIN[b]) { console.error(`실행 파일 경로가 없습니다: ${b}`); process.exit(2); }
  return list.length ? list : fallback;
}
// 지금 세션(Claude 데스크톱 등)과 사용자 설정에서 온 값을 모두 뺀다.
export const cleanEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|OTEL|CODEX|OPENAI|TRACE|LOOPSCOPE|CCR_|MCP_)/i.test(k))), ...extra });
// 새 CODEX_HOME에서는 Codex가 띄운 git이 출력을 물려받아 close가 수십 초 늦게 온다. 프로세스 종료를 기준으로 하고 남은 출력만 잠깐 기다린다.
export const ended = (child) => new Promise((ok) => { child.once("close", ok); child.once("exit", (code) => setTimeout(ok, 700, code)); });
export const readBody = (req) => new Promise((ok, fail) => { const chunks = []; req.on("data", (c) => chunks.push(c)).on("end", () => ok(Buffer.concat(chunks))).on("error", fail); });
export const listen = (server, port = 0) => new Promise((ok) => server.listen(port, "127.0.0.1", () => ok(server.address().port)));
export const readJsonl = (file) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
export const ANSWER = 120_000; // 제품이 일을 마치기를 기다리는 한도. PC가 바쁘면 Claude Code가 명령 하나를 띄우는 데 30초 가까이 걸린다
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (test, ms = 8_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await test(); if (v) return v; } return null; };
