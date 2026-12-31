// 메인 스레드가 완전히 멈췄을 때 감시 스레드가 프로세스를 끝내는지, 정상일 때는 그대로 두는지 본다. 사용법: node check-watchdog.mjs
import { Worker, isMainThread, workerData } from "node:worker_threads"; import { spawn } from "node:child_process"; import { fileURLToPath } from "node:url";
const self = fileURLToPath(import.meta.url);
if (!isMainThread) { // 감시 스레드: 맥박이 1초 동안 그대로면 프로세스를 끝낸다
  const beat = new Int32Array(workerData); let last = -1, same = 0;
  setInterval(() => { const now = Atomics.load(beat, 0); same = now === last ? same + 1 : 0; last = now; if (same >= 4) process.kill(process.pid, "SIGKILL"); }, 250);
} else if (process.argv[2] === "child") {
  const shared = new SharedArrayBuffer(4), beat = new Int32Array(shared); new Worker(self, { workerData: shared }).unref(); setInterval(() => Atomics.add(beat, 0, 1), 200);
  setTimeout(() => { if (process.argv[3] !== "freeze") return setTimeout(() => process.exit(0), 2000); process.stdout.write("freeze"); for (;;); }, 1000);
} else {
  const rows = await Promise.all(["freeze", "healthy"].map((mode) => new Promise((ok) => {
    const c = spawn(process.execPath, [self, "child", mode], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true }); let at = 0, forced = false; c.stdout.on("data", () => (at = Date.now())); const guard = setTimeout(() => { forced = true; c.kill(); }, 8000);
    c.on("exit", (code) => { clearTimeout(guard); ok(mode === "freeze" ? { 상태: "멈춤", 결과: forced ? "스스로 끝나지 않음" : `${((Date.now() - at) / 1000).toFixed(1)}초 뒤 스스로 종료`, 통과: !forced } : { 상태: "정상", 결과: code === 0 ? "끝까지 살아 있음" : "잘못 종료됨", 통과: code === 0 }); });
  }))); console.table(rows); process.exit(rows.every((r) => r.통과) ? 0 : 1);
}
