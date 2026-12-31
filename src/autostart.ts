// Windows에 로그인할 때 수집기를 켠다. 사용자가 고를 때만 등록하고, 현재 사용자에게만 적용한다.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BASE = process.env.LOOPSCOPE_RUN_BASE ?? "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion", KEY = `${BASE}\\Run`, NAME = "LoopScope", LIMIT = 260; // Run 키가 받는 명령의 최대 길이
const reg = (...args: string[]) => spawnSync("reg.exe", args, { encoding: "utf8", windowsHide: true });
export const isSupported = process.platform === "win32";
// 앱 안에서 도는 셸의 레지스트리 쓰기는 그 앱에만 보이고, Codex가 띄운 프로세스는 Codex와 함께 끝난다.
export const insideAgent = (env = process.env): "claude" | "codex" | null => env.CLAUDECODE ? "claude" : Object.keys(env).some((k) => /^CODEX_(?!HOME$)/.test(k)) ? "codex" : null;

// conhost --headless: 로그인할 때 검은 창이 뜨지 않게 한다
export const autostartCommand = (home: string) => `conhost.exe --headless "${process.execPath}" "${fileURLToPath(new URL("./cli.js", import.meta.url))}" start --home "${home}"`;
const isListed = () => isSupported && reg("query", KEY, "/v", NAME).status === 0;
// Windows 설정의 시작프로그램에서 끄면 등록은 그대로 남고 여기에 홀수로 시작하는 값이 생긴다. 사용자가 끈 것이므로 되돌리지 않고 알리기만 한다.
const isBlocked = () => /REG_BINARY\s+.[13579BDF]/i.test(reg("query", `${BASE}\\Explorer\\StartupApproved\\Run`, "/v", NAME).stdout);
export const autostartState = (): "on" | "blocked" | "off" => !isListed() ? "off" : isBlocked() ? "blocked" : "on";
// 등록한 뒤에 Node.js나 LoopScope의 위치가 바뀌었는가. 값을 읽어 오면 한글 경로가 깨질 수 있어 reg가 견주게 한다.
const holds = (data: string, ...flags: string[]) => reg("query", KEY, "/f", data, "/d", ...flags).status === 0;
export const isAutostartOld = (home: string) => isSupported && holds(` start --home "${home}"`) && !holds(autostartCommand(home), "/e");

export function setAutostart(on: boolean, home: string) {
  if (!isSupported) throw new Error("로그인할 때 자동 실행은 Windows에서만 지원합니다.");
  if (!on) { if (isListed() && reg("delete", KEY, "/v", NAME, "/f").status !== 0) throw new Error("자동 실행 등록을 지우지 못했습니다."); return; }
  const command = autostartCommand(home);
  if (command.length > LIMIT) throw new Error(`명령이 ${LIMIT}자를 넘어 등록할 수 없습니다. LoopScope를 더 짧은 경로로 옮기세요.`);
  if (reg("add", KEY, "/v", NAME, "/t", "REG_SZ", "/d", command, "/f").status !== 0 || !isListed()) throw new Error("자동 실행을 등록하지 못했습니다.");
}
