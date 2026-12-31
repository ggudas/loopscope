// 공개 데모가 쓸 답을 받아 적는다. 가상 기록을 넣은 진짜 수집기를 임시 폴더에 띄우고, 화면이 묻는 것과 똑같이 묻는다. 이 PC의 설정과 기록은 읽지 않는다.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCollector } from "../src/collector.ts";
import { pickPort } from "../src/control.ts";
import { DEMO_AT, seed } from "../src/demo.ts";
import { VIEW_HEADER, viewKey } from "../src/web.ts";

const DAYS = [1, 7, 14, 90], CLIENTS = ["", "codex", "claude"], MOST = 200, CALLS = 500; // 화면에서 고를 수 있는 기간과 제품, 수집기가 한 번에 주는 세션과 호출의 수

export async function bake() {
  const home = mkdtempSync(join(tmpdir(), "loopscope-site-")), port = await pickPort(47_621), { config, sessions } = seed(home, { port, now: DEMO_AT }), collector = await startCollector({ home, now: () => DEMO_AT });
  const ask = async (path) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { [VIEW_HEADER]: viewKey(config.secret) } }); if (!r.ok) throw new Error(`${path} ${r.status}`); return r.json(); };
  const stop = async () => { await collector.stop(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); };
  try {
    const { items, next } = await ask(`/v1/sessions?limit=${MOST}`), details = {}, turns = {}, stats = {}; if (next) throw new Error(`세션이 ${MOST}개를 넘어 다 받지 못했습니다.`);
    for (const s of items) {
      const detail = details[s.id] = await ask(`/v1/sessions/${s.id}`);
      for (const t of detail.turns) {
        const path = `/v1/sessions/${s.id}/turns/${t.id}?limit=${CALLS}&offset=`, all = turns[`${s.id}/${t.id}`] = await ask(`${path}0`);
        while (all.calls.length < all.total) all.calls.push(...(await ask(path + all.calls.length)).calls);
      }
    }
    for (const view of ["tools", "usage", "alerts"]) for (const days of DAYS) for (const client of CLIENTS) stats[`${view}/${days}/${client}`] = await ask(`/v1/${view}?days=${days}${client && `&client=${client}`}`);
    const connection = await ask("/v1/connection"); connection.collector.started_at = Math.max(...connection.gaps.map((g) => g.ended_at)); // 기록을 받아 적으려고 켠 때가 아니라, 가상 기록에서 마지막으로 다시 켠 때
    return { data: { now: DEMO_AT, zone: -new Date(DEMO_AT).getTimezoneOffset(), sessions: items, details, connection, turns, stats }, example: sessions.example.key, ask, stop };
  } catch (e) { await stop(); throw e; }
}
