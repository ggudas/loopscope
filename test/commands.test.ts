import { describe, expect, test } from "vitest";
import { commandKind } from "../src/commands.ts";

const cases: Record<string, string[]> = {
  test: ["npm test", "npm run test:unit -- --watch=false", "npx vitest run", "cd app && npm test 2>&1 | tail -20", "pnpm -r test", "yarn test", "python -m pytest -q", "py -m pytest", "cargo test", "go test ./...", "dotnet test", "node --test", "CI=1 npm test", "cross-env NODE_ENV=test jest", "timeout 60 npx playwright test", "make test", "./gradlew test", "$env:CI = 1; npm test", "bash -lc \"npm test\"", "powershell -NoProfile -Command 'npm test'", "npm run e2e", "uv run pytest"],
  build: ["npm run build", "npx tsc -p .", "tsc --noEmit", "cargo build --release", "go build", "make", "cmake --build .", "dotnet build", "pnpm --filter web build", "npm run build && node dist/index.js", "npm run typecheck", "vite build", "npx next build"],
  lint: ["npx eslint .", "npm run lint", "prettier --check .", "ruff check", "cargo clippy", "cargo fmt", "npm run format"],
  git: ["git status", "git -C D:/x log --oneline | head", "cd x; git diff", "gh pr view 1", "git commit -m \"npm test 통과\""],
  install: ["npm install", "npm i -D vitest", "npm ci", "pip install requests", "pnpm add zod", "winget install Git.Git", "uv sync", "npm install test-lib"],
  run: ["node server.js", "npm start", "npm run dev", "python main.py", "docker compose up -d", "./run.sh", "& 'C:\\Program Files\\nodejs\\node.exe' app.js", "npx tsx script.ts", "vite", "npx next dev", "cargo run"],
  edit: ["mkdir -p src", "rm -rf dist", "New-Item a.txt", "mv a b", "Set-Content a.txt 'x'"],
  search: ["rg foo src", "grep -rn foo .", "Get-ChildItem | Select-String foo", "find . -name '*.ts'", "cat a.txt | grep b"],
  read: ["cat package.json", "Get-Content a.txt", "ls -la", "head -5 a.txt", "sed -n 1,20p a.txt", "wc -l a.txt"],
  network: ["curl https://example.com", "Invoke-WebRequest https://example.com"],
  other: ["echo hi", "cd /tmp", "someunknowntool --flag", "", "# 주석만", "sleep 5"],
};
describe("명령 종류", () => {
  for (const [kind, list] of Object.entries(cases)) for (const command of list) test(`${kind}: ${command || "(빈 명령)"}`, () => expect(commandKind("Bash", { command })).toBe(kind));
  test("Codex의 cmd와 배열도 읽는다", () => { expect(commandKind("exec_command", { cmd: "npm test" })).toBe("test"); expect(commandKind("shell", { command: ["bash", "-lc", "git status"] })).toBe("git"); });
  test("셸이 아닌 도구에는 종류가 없다", () => { expect(commandKind("Read", { file_path: "npm test" })).toBeNull(); expect(commandKind("mcp__x__Bash", { command: "npm test" })).toBeNull(); });
  test("이상한 입력에도 정해진 값만 돌려준다", () => { for (const v of [null, undefined, 1, [], {}, { command: 5 }, { command: { a: 1 } }, "\"'`$(", "((((", "a".repeat(100_000)]) expect(["other", "run", null]).toContain(commandKind("Bash", v)); });
});
