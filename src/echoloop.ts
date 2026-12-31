// EchoLoop(휴대폰으로 알림을 보내는 별도 MCP 서버)에 문장 하나를 맡긴다. 메시지마다 그 서버를 따로 띄워 notify만 부르고 끝낸다.
// 이미 떠 있는 EchoLoop과 답장을 기다리는 세션, EchoLoop의 설정과 토큰은 건드리지 않는다. EchoLoop이 남기는 글에는 채팅 ID가 있어 저장하지도 보여 주지도 않는다.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { VERSION } from "./config.ts";

// sent: 보냈다고 답함  failed: 보내지 못했다고 답함  unknown: 맡겼지만 답이 없어 보냈는지 모름  missing: EchoLoop이 없음
export type Delivery = "sent" | "failed" | "unknown" | "missing";

const entryIn = (root: string): string | null => {
  try {
    const dir = join(root, "echoloop-mcp"), { bin } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { bin?: Record<string, string> }, file = join(dir, bin!["echoloop-mcp"]!);
    return existsSync(file) ? file : null;
  } catch { return null; }
};
// EchoLoop을 전역으로 설치한 곳. known은 알림을 켤 때 찾아 둔 파일이다. LOOPSCOPE_ECHOLOOP에 서버 파일을 적으면 그것만 쓴다.
export function findEchoLoop(known?: string, { askNpm = false } = {}): string | null {
  const own = process.env.LOOPSCOPE_ECHOLOOP; if (own !== undefined) return existsSync(own) ? own : null;
  if (known && existsSync(known)) return known;
  const node = dirname(process.execPath), roots = [join(node, "node_modules"), join(node, "../lib/node_modules"), ...(process.env.APPDATA ? [join(process.env.APPDATA, "npm/node_modules")] : [])];
  for (const root of roots) { const file = entryIn(root); if (file) return file; }
  if (!askNpm) return null;
  const root = spawnSync("npm root -g", { shell: true, encoding: "utf8", timeout: 15_000, windowsHide: true }).stdout?.trim();
  return root ? entryIn(root) : null;
}

export function deliver(entry: string | null, message: string, { cwd, waitMs = 45_000 }: { cwd: string; waitMs?: number }): Promise<Delivery> {
  if (!entry) return Promise.resolve("missing");
  return new Promise((ok) => {
    const child = spawn(process.execPath, [entry], { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let isAsked = false, isOver = false;
    const write = (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    const end = (result: Delivery) => {
      if (isOver) return; isOver = true; clearTimeout(limit); ok(result);
      child.stdin.end(); setTimeout(() => child.kill(), 2_000).unref(); // 입력을 닫으면 스스로 끝난다
    };
    const giveUp = () => end(isAsked ? "unknown" : "failed"), limit = setTimeout(giveUp, waitMs);
    child.once("error", giveUp); child.once("exit", giveUp); child.stdin.on("error", () => { /* 먼저 끝났다. exit에서 처리한다 */ });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let m: { id?: unknown; error?: unknown; result?: { isError?: boolean; content?: unknown } }; try { m = JSON.parse(line); } catch { return; }
      if (m.id === 1) { if (m.error) return end("failed"); write({ method: "notifications/initialized" }); isAsked = true; write({ id: 2, method: "tools/call", params: { name: "notify", arguments: { message } } }); }
      // 전송하다 시간이 지난 것은 이미 갔을 수도 있다
      else if (m.id === 2) end(!m.error && !m.result?.isError ? "sent" : /abort|timed? ?out/i.test(JSON.stringify(m.result?.content ?? "")) ? "unknown" : "failed");
    });
    write({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "loopscope", version: VERSION } } });
  });
}
