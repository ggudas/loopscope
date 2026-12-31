// 보내기 전에 파일에 먼저 적는 보관함. 수집기가 저장했다고 답하면 지운다.
// 보내는 도중 어느 쪽이 강제로 종료돼도 파일이 남고, 수집기가 나중에 읽어 간다. 이벤트 ID가 같아서 두 번 저장되지는 않는다.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";

export const SEGMENT_BYTES = 256 * 1024;
export const OUTBOX_BYTES = 10 * 1024 * 1024;
export const RETRY_MS = 300; // 첫 재연결. 수집기가 끊긴 연결을 세션 종료로 보기까지 기다리는 시간(CLOSE_MS)보다 충분히 짧아야 한다
export const LOST_FILE = "lost.ndjson"; // 한도를 넘어 버린 건수
export const SEGMENT = /^(?:steps-)?([0-9a-f]{16})-\d+\.ndjson$/; // steps-: 계측 SDK가 남긴 내부 단계

export interface Hello { client: string; sessions: string[] }
// prefix: 이 말로 시작하는 파일만 한도에 넣어 센다. isIdle: 보내는 중이어도 프로세스가 끝나는 것을 붙잡지 않는다
interface Options { dir: string; port: () => number; key: () => string; hello: () => Hello; prefix?: string; isIdle?: boolean; segmentBytes?: number; totalBytes?: number; retryMs?: number }

export class Outbox {
  readonly id = randomBytes(8).toString("hex");
  #o: Options;
  #agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  #lines: string[] = []; // 아직 저장이 확인되지 않은 줄. 현재 조각 파일의 내용과 같다
  #bytes = 0;
  #part = 0;
  #sending = false;
  #connected = false;
  #closed = false;
  #triedAt = 0;
  #delay: number;
  #timer: NodeJS.Timeout | undefined; // 다시 연결하기로 예약해 둔 동안에만 값이 있다
  #idle: (() => void)[] = [];

  constructor(options: Options) { this.#o = options; this.#delay = options.retryMs ?? RETRY_MS; }
  get #file() { return join(this.#o.dir, `${this.#o.prefix ?? ""}${this.id}-${this.#part}.ndjson`); }

  // 세션이 열려 있다는 것을 수집기가 알 수 있도록 연결을 먼저 만들어 둔다.
  connect() { this.#send(true); }

  add(rows: readonly object[]) {
    if (!rows.length) return;
    const lines = rows.map((r) => JSON.stringify(r)), text = lines.join("\n") + "\n";
    if (this.#bytes > (this.#o.segmentBytes ?? SEGMENT_BYTES)) this.#rotate();
    try { appendFileSync(this.#file, text, { mode: 0o600 }); }
    catch { try { mkdirSync(this.#o.dir, { recursive: true, mode: 0o700 }); appendFileSync(this.#file, text, { mode: 0o600 }); } catch { /* 디스크에 못 쓰면 메모리로만 보낸다 */ } }
    this.#bytes += Buffer.byteLength(text);
    this.#lines.push(...lines);
    if (this.#connected || Date.now() - this.#triedAt > 1000) this.#send();
  }

  // 수집기가 오래 꺼져 있으면 조각을 닫는다. 닫은 조각은 수집기가 읽어 가고, 여기서는 메모리를 비운다.
  #rotate() {
    this.#part++; this.#bytes = 0; this.#lines = [];
    const parts = readdirSync(this.#o.dir).filter((f) => SEGMENT.test(f) && f.startsWith("steps-") === (this.#o.prefix === "steps-")).flatMap((f) => { try { const s = statSync(join(this.#o.dir, f)); return [{ f, size: s.size, at: s.mtimeMs }]; } catch { return []; } }).sort((a, b) => a.at - b.at);
    let total = parts.reduce((n, p) => n + p.size, 0), lost = 0;
    for (const p of parts) {
      if (total <= (this.#o.totalBytes ?? OUTBOX_BYTES)) break;
      try { const n = readFileSync(join(this.#o.dir, p.f), "utf8").split("\n").filter(Boolean).length; rmSync(join(this.#o.dir, p.f)); lost += n; total -= p.size; } catch { /* 다른 세션이 먼저 지웠다 */ }
    }
    if (lost) try { appendFileSync(join(this.#o.dir, LOST_FILE), JSON.stringify({ at: Date.now(), lost }) + "\n", { mode: 0o600 }); } catch { /* 다음에 다시 센다 */ }
  }

  #send(hello = false) {
    if (this.#sending || (!this.#lines.length && !hello)) return;
    clearTimeout(this.#timer); this.#timer = undefined;
    this.#sending = true; this.#triedAt = Date.now();
    const part = this.#part, count = Math.min(this.#lines.length, 500), body = `{"intake":"${this.id}",${JSON.stringify(this.#o.hello()).slice(1, -1)},"events":[${this.#lines.slice(0, count).join(",")}]}`;
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true; this.#sending = false; this.#connected = ok;
      if (ok) {
        this.#delay = this.#o.retryMs ?? RETRY_MS;
        if (part === this.#part) { this.#lines.splice(0, count); if (!this.#lines.length) { this.#bytes = 0; try { rmSync(this.#file, { force: true }); } catch { /* 남아도 ID로 걸러진다 */ } } }
        if (this.#lines.length) return void this.#send();
      } else this.#retry();
      if (!this.#lines.length || !ok) for (const f of this.#idle.splice(0)) f();
    };
    const req = http.request({ host: "127.0.0.1", port: this.#o.port(), path: "/ingest", method: "POST", agent: this.#agent, timeout: 3000, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-loopscope-key": this.#o.key() } }, (res) => {
      // 수집기가 꺼진 사이에 다른 프로그램이 같은 포트를 쓸 수 있다. 수집기의 답일 때만 저장된 것으로 보고 보관 파일을 비운다.
      let answer = ""; res.setEncoding("utf8").on("data", (d: string) => { if (answer.length < 200) answer += d; });
      res.on("end", () => done(res.statusCode === 200 && /^\{"stored":\d+,/.test(answer))); res.on("error", () => done(false));
    });
    req.on("socket", (socket) => { if (socket.connecting) socket.once("close", () => { this.#connected = false; this.#retry(); }); }); // 수집기가 꺼지면 다시 연결해 세션이 열려 있다고 알린다
    if (this.#o.isIdle) req.on("socket", (socket) => { socket.unref(); });
    req.on("error", () => done(false)); req.on("timeout", () => req.destroy());
    req.end(body);
  }
  #retry() {
    if (this.#closed || this.#timer) return; // 실패 한 번에 오류와 끊김이 함께 온다
    this.#timer = setTimeout(() => { this.#timer = undefined; this.#send(true); }, this.#delay); this.#timer.unref();
    this.#delay = Math.min(this.#delay * 2, 15_000);
  }

  // 끝날 때 남은 것을 한 번 더 보내 본다. 못 보내면 파일이 남는다.
  async close(ms = 1000) {
    clearTimeout(this.#timer);
    if (this.#lines.length || this.#sending) {
      const wait = new Promise<void>((ok) => { this.#idle.push(ok); setTimeout(ok, ms); });
      this.#send(); await wait;
    }
    this.#closed = true; clearTimeout(this.#timer); this.#agent.destroy();
  }
}
