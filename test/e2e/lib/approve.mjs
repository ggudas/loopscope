// 시험용으로 만든 CODEX_HOME에서만 쓴다. 사용자가 /hooks에서 하는 승인을 대신해, 승인 뒤의 동작을 시험한다.
import { spawn } from "node:child_process"; import { homedir } from "node:os"; import { createInterface } from "node:readline"; import { join, resolve } from "node:path";
export function approve(codex, codexHome, cwd) {
  if (!codexHome || resolve(codexHome).toLowerCase() === join(homedir(), ".codex").toLowerCase()) throw new Error("시험용 CODEX_HOME에서만 쓸 수 있습니다");
  const child = spawn(codex, ["app-server"], { cwd, env: { ...process.env, CODEX_HOME: codexHome }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true }), waits = new Map(); let id = 0;
  const call = (method, params) => new Promise((ok, no) => { waits.set(++id, (m) => m.error ? no(new Error(JSON.stringify(m.error))) : ok(m.result)); child.stdin.write(JSON.stringify({ id, method, params }) + "\n"); });
  createInterface({ input: child.stdout }).on("line", (l) => { try { const m = JSON.parse(l); waits.get(m.id)?.(m); } catch { /* 알림 */ } });
  const list = async () => (await call("hooks/list", { cwds: [cwd] })).data.flatMap((d) => d.hooks ?? []);
  return (async () => {
    await call("initialize", { clientInfo: { name: "loopscope_test", title: "LoopScope test", version: "0.0.1" }, capabilities: { experimentalApi: true } }); child.stdin.write('{"method":"initialized"}\n');
    await call("config/batchWrite", { edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert", value: Object.fromEntries((await list()).map((h) => [h.key, { trusted_hash: h.currentHash }])) }], reloadUserConfig: true });
    const states = (await list()).map((h) => h.trustStatus); const ended = new Promise((ok) => child.on("exit", ok)); child.stdin.end(); child.kill(); await ended; return states;
  })();
}
if (import.meta.main) console.log((await approve(...process.argv.slice(2))).join(" "));
