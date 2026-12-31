// 셸 명령을 정해진 종류로만 바꾼다. 명령어 자체는 돌려주지 않는다.
// 여러 명령을 이어 썼으면 아래 순서에서 앞선 종류로 본다. 예: `cd x && npm test | tail`은 test.
import { COMMANDS, type Command } from "./events.ts";

const SHELL_TOOLS = /^(Bash|PowerShell|shell|shell_command|exec_command|local_shell|unified_exec)$/;

const PROGRAMS: [Command, RegExp][] = [
  ["test", /^(vitest|jest|mocha|ava|tap|pytest|tox|nosetests|rspec|phpunit|ctest|playwright|cypress|gotestsum|nextest|invoke-pester)$/],
  ["build", /^(tsc|webpack|rollup|esbuild|msbuild|electron-builder|make|nmake|cmake|ninja|gcc|g\+\+|clang|clang\+\+|cl|javac|rustc|swiftc)$/],
  ["lint", /^(eslint|prettier|biome|oxlint|stylelint|ruff|flake8|pylint|black|isort|mypy|pyright|rubocop|golangci-lint|gofmt|rustfmt|shellcheck|markdownlint)$/],
  ["git", /^(git|gh|glab)$/],
  ["install", /^(pip|pip3|pipx|poetry|conda|brew|apt|apt-get|winget|choco|scoop|gem|bundle|composer|install-module)$/],
  ["run", /^(node|deno|bun|python|python3|py|ruby|php|perl|java|docker|docker-compose|podman|kubectl|terraform|start-process|psql|sqlite3|mysql|tsx|ts-node|nodemon|pm2|uvicorn|gunicorn|flask|streamlit|electron|claude|codex)$/],
  ["edit", /^(mkdir|md|new-item|ni|touch|rm|del|erase|rmdir|rd|remove-item|ri|mv|move|move-item|mi|cp|copy|copy-item|cpi|robocopy|rsync|set-content|sc|add-content|ac|out-file|tee|tee-object|chmod|patch|apply_patch|ln)$/],
  ["search", /^(rg|grep|egrep|fgrep|findstr|select-string|sls|find|fd|where|where-object|which|get-command|gcm|ag|ack)$/],
  ["read", /^(cat|type|get-content|gc|head|tail|less|more|ls|dir|gci|get-childitem|tree|stat|get-item|gi|test-path|wc|measure-object|file|jq|sed|awk|cut|sort|sort-object|uniq|diff|compare-object|pwd|get-location|gl|select-object|format-table|format-list|convertfrom-json|strings|xxd)$/],
  ["network", /^(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|ssh|scp|ping|test-netconnection|nslookup|netstat)$/],
];
// 하위 명령으로 갈리는 도구. 두 번째 낱말부터 옵션이 아닌 낱말을 본다.
const TASKS: [Command, RegExp][] = [
  ["test", /^(test|tests|t|e2e|spec|nextest)([:_-].*)?$|[:_-](test|e2e|spec)$/],
  ["build", /^(build|compile|bundle|publish|pack|package|assemble|check-types|typecheck|type-check|tsc)([:_-].*)?$|[:_-](build|compile)$/],
  ["lint", /^(lint|format|fmt|check|clippy|vet|prettier|eslint)([:_-].*)?$|[:_-](lint|format|fmt)$/],
  ["install", /^(install|i|ci|add|remove|uninstall|update|upgrade|restore|get|mod|dedupe|link|audit|outdated|sync)$/],
  ["run", /^(run|start|dev|serve|watch|preview|exec|script)([:_-].*)?$/],
];
const TASK_TOOLS = /^(npm|pnpm|yarn|bun|deno|cargo|go|dotnet|gradle|gradlew|mvn|mvnw|make|just|task|turbo|nx|rake|uv|hatch|flutter|dart|swift|mix|sbt|zig|vite|next|astro|nuxt|remix|ng|vue-cli-service|expo)$/;
const RUNNERS = /^(npx|pnpx|bunx|uvx|dlx|sudo|env|command|builtin|exec|time|timeout|nohup|nice|xargs|cross-env|dotenv|call|&|\.|winpty|do|then|else|if|while|!|\{|\()$/;
const SHELLS = /^(bash|sh|zsh|cmd|powershell|pwsh)$/;
const SILENT = /^(cd|chdir|set-location|sl|pushd|popd|echo|printf|write-output|write-host|export|set|sleep|start-sleep|true|false|exit|wait|test|\[|\[\[|for|foreach|done|fi|esac|source|clear|cls|date|get-date|whoami|function|return|try|catch|param|local|trap|shift|read|unset|alias|history|kill|stop-process|get-process|ps|taskkill|tasklist)$/;

// 따옴표 안은 그대로 두고 &&, ||, ;, |, 줄바꿈에서 자른다.
function split(command: string): string[][] {
  const parts: string[][] = [[]];
  let word = "", quote = "", started = false;
  const push = () => { if (started) parts.at(-1)!.push(word); word = ""; started = false; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) { if (c === quote) quote = ""; else word += c; continue; }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (c === "\n" || c === ";" || c === "|" || (c === "&" && command[i - 1] !== ">" && command[i + 1] !== ">")) {
      if (c === "&" && command[i + 1] !== "&" && parts.at(-1)!.length === 0 && !started) continue; // PowerShell의 호출 연산자 &
      push(); parts.push([]); if (command[i + 1] === c) i++; continue;
    }
    if (c === " " || c === "\t" || c === "\r") { push(); continue; }
    if (c === "#" && !started) { while (i + 1 < command.length && command[i + 1] !== "\n") i++; continue; }
    word += c; started = true;
  }
  push();
  return parts.filter((p) => p.length);
}

const program = (word: string) => word.replace(/^[({!]+/, "").split(/[\\/]/).at(-1)!.replace(/\.(exe|cmd|bat|ps1|sh)$/i, "").toLowerCase();
const isOption = (w: string) => /^[-/][A-Za-z-]/.test(w) && !/^\/[^/]+\//.test(w);

function classifyWords(words: string[], depth: number): Command | null {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^\$[\w:]+$/.test(words[i]!) || words[i] === "=" || RUNNERS.test(program(words[i]!)) || (i > 0 && (isOption(words[i]!) || /^\d+[smh]?$/.test(words[i]!))))) i++;
  if (i >= words.length) return null;
  const name = program(words[i]!), rest = words.slice(i + 1), plain = rest.filter((w) => !isOption(w));
  if (SHELLS.test(name)) { // bash -lc "…", powershell -Command "…"
    const at = rest.findIndex((w) => /^(-[a-z]*c|-command|\/[ck])$/i.test(w));
    return at >= 0 && depth < 3 ? classifyCommand(rest.slice(at + 1).join(" "), depth + 1) : "run";
  }
  if (SILENT.test(name)) return null;
  if ((name === "python" || name === "python3" || name === "py") && rest[0] === "-m" && rest[1]) return classifyWords(rest.slice(1), depth);
  if (name === "node" && (rest.includes("--test") || rest.includes("--test-only"))) return "test";
  if (TASK_TOOLS.test(name)) {
    const words2 = plain[0] === "run" || plain[0] === "exec" || plain[0] === "tool" ? [...plain.slice(1, 2), plain[0]] : plain.slice(0, 3);
    for (const w of words2) {
      for (const [kind, re] of TASKS) if (re.test(w.toLowerCase())) return kind;
      for (const [kind, re] of PROGRAMS) if (re.test(program(w))) return kind;
    }
    return name === "make" ? "build" : "run";
  }
  for (const [kind, re] of PROGRAMS) if (re.test(name)) return kind;
  if (/\.(js|mjs|cjs|ts|mts|py|rb|sh|ps1|bat|cmd)$/i.test(words[i]!)) return "run"; // 스크립트를 바로 실행
  return "other";
}

function classifyCommand(command: string, depth = 0): Command {
  const found = split(command.slice(0, 20_000)).map((words) => classifyWords(words, depth)).filter((k) => k !== null);
  return COMMANDS.find((k) => found.includes(k)) ?? "other"; // COMMANDS의 순서가 곧 우선순위다
}

// 도구 입력에서 명령의 종류를 정한다. 셸이 아닌 도구에는 종류가 없다.
export function commandKind(tool: unknown, input: unknown): Command | null {
  if (typeof tool !== "string" || !SHELL_TOOLS.test(tool)) return null;
  const raw = typeof input === "object" && input !== null ? (input as Record<string, unknown>).command ?? (input as Record<string, unknown>).cmd : input;
  const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.filter((x) => typeof x === "string").map((x) => /\s/.test(x) ? `"${x.replaceAll('"', "'")}"` : x).join(" ") : "";
  return text.trim() ? classifyCommand(text) : "other";
}
export const isShell = (tool: unknown) => typeof tool === "string" && SHELL_TOOLS.test(tool);
