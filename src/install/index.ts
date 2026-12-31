// 두 제품에 연결하고 연결을 지운다. 바꿀 내용을 모두 계산한 뒤에 고치고, 도중에 실패하면 되돌린다.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { QUERY_SERVER, SERVER, type Config } from "../config.ts";
import type { Client } from "../events.ts";
import { editSettings, findClaude, inspectClaude, isOurEnv, otelConflicts, register, registered, registryFile, settingsFile, stripSettings, unregister } from "./claude.ts";
import { approvalKeys, approvalsIn, codexHome, configFile, editConfigToml, editHooksJson, hooksFile, inspectCodex, stripConfigToml, stripHooksJson } from "./codex.ts";
import { apply, countHooks, original, parseJson, readState, readText, restore, writeState, type Edited, type Installed, type Servers } from "./files.ts";

export const LABEL: Record<Client, string> = { claude: "Claude Code", codex: "Codex" };
const script = (name: string) => fileURLToPath(new URL(`../${name}.js`, import.meta.url)), intake = script("intake"), node = process.execPath;
const servers = (client: Client, home: string, query: boolean): Servers => ({ [SERVER]: [intake, client, home], ...(query && { [QUERY_SERVER]: [script("mcp"), client, home] }) });

export interface Plan { client: Client; lines: string[]; run: () => void }
const isPresent = (client: Client) => client === "claude" ? existsSync(dirname(settingsFile())) || existsSync(registryFile()) : existsSync(codexHome());
export const presentClients = (): Client[] => (["claude", "codex"] as const).filter(isPresent);
export const inspect = (client: Client, config: Config, home: string) => (client === "claude" ? inspectClaude : inspectCodex)(config, servers(client, home, readState(home)[client]?.query === true));

// 파일들을 차례로 고친다. 하나라도 실패하면 앞에서 고친 것을 원래대로 돌린다.
function applyAll(items: { path: string; before: string | null; edited: Edited; kept?: string[]; same: (a: string, b: string) => boolean }[]): Installed[] {
  const undo: (() => void)[] = [];
  try {
    return items.map(({ path, before, edited, kept, same }) => {
      const now = readText(path), keep = now !== null && same(now, edited.text); // 이미 같은 내용이면 다시 쓰지 않는다
      undo.push(() => { if (keep) return; restore(path, before); if (now !== null && now !== before) apply(path, before, { text: now, added: [] }); });
      return { ...apply(path, before, keep ? { ...edited, text: now } : edited), ...(kept && { kept }) };
    });
  } catch (e) { for (const f of undo.reverse()) try { f(); } catch { /* 나머지도 되돌린다 */ } throw e; }
}
const sameJson = (a: string, b: string) => isDeepStrictEqual(JSON.parse(a.replace(/^\uFEFF/, "")), JSON.parse(b.replace(/^\uFEFF/, "")));
const sameToml = (a: string, b: string) => isDeepStrictEqual(parse(a), parse(b));
const others = (text: string | null, path: string) => { const n = countHooks(parseJson(text, path), SERVER).others; return n ? ` (기존 훅 ${n}개는 그대로)` : ""; };

// query: 에이전트가 기록을 읽는 조회용 서버도 넣을지
export function planConnect(client: Client, config: Config, home: string, query: boolean): Plan {
  const was = readState(home)[client]?.files ?? [], old = (path: string) => was.find((f) => f.path === path), wanted = servers(client, home, query), named = query ? "수집용 서버와 조회용 서버" : "수집용 서버";
  const done = (files: Installed[]) => writeState(home, client, { files, node, intake, installed_at: Date.now(), query });
  for (const [file] of Object.values(wanted)) if (!existsSync(file!)) throw new Error(`${file}가 없습니다. npm run build를 먼저 실행하세요.`);

  if (client === "claude") {
    const path = settingsFile(), before = original(path, old(path), stripSettings), edited = editSettings(before, config);
    const shell = isOurEnv(process.env) ? [] : otelConflicts(process.env);
    if (shell.length) throw new Error(`환경 변수로 텔레메트리를 이미 다른 곳으로 보내고 있어 멈췄습니다 (${shell.join(", ")})`);
    if (!findClaude()) throw new Error("claude 명령을 찾지 못했습니다. 명령이 있는 터미널에서 다시 실행하거나 LOOPSCOPE_CLAUDE에 실행 파일 경로를 지정하세요.");
    return {
      client, lines: [`${path}: 훅 13개, 권한 규칙 1개, OTel 환경 변수 추가${others(before, path)}`, `${registryFile()}: claude mcp add로 ${named} 등록${!query && registered(QUERY_SERVER) ? ", 조회용 서버 등록 삭제" : ""}`],
      run() {
        const fresh = Object.keys(wanted).filter((name) => !registered(name));
        try {
          for (const [name, args] of Object.entries(wanted)) register(name, node, args);
          if (!query) unregister(QUERY_SERVER);
          done(applyAll([{ path, before, edited, same: sameJson }]));
        } catch (e) { for (const name of fresh) try { unregister(name); } catch { /* 처음의 실패를 알린다 */ } throw e; }
      },
    };
  }
  const hooks = hooksFile(), toml = configFile(), hooksBefore = original(hooks, old(hooks), stripHooksJson), tomlBefore = original(toml, old(toml), stripConfigToml);
  const hooksEdited = editHooksJson(hooksBefore, config), tomlEdited = editConfigToml(tomlBefore, config, node, wanted);
  const kept = old(toml)?.kept ?? approvalsIn(tomlBefore, approvalKeys(hooksEdited.text));
  return {
    client, lines: [`${toml}: ${named}, OTel 로그 내보내기 추가`, `${hooks}: 훅 13개 추가${others(hooksBefore, hooks)}`],
    run: () => done(applyAll([{ path: toml, before: tomlBefore, edited: tomlEdited, kept, same: sameToml }, { path: hooks, before: hooksBefore, edited: hooksEdited, same: sameJson }])),
  };
}

export function planDisconnect(client: Client, home: string): Plan | null {
  const was = readState(home)[client]?.files ?? [], old = (path: string) => was.find((f) => f.path === path);
  const changed = (path: string, before: string | null) => old(path) !== undefined || readText(path) !== before;

  if (client === "claude") {
    const path = settingsFile(), before = original(path, old(path), stripSettings);
    const names = [SERVER, QUERY_SERVER].filter(registered);
    if (!changed(path, before) && !names.length) return null;
    return { client, lines: [`${path}: LoopScope가 넣은 항목 삭제`, `${registryFile()}: claude mcp remove로 서버 등록 삭제`], run() { restore(path, before); names.forEach(unregister); writeState(home, client, null); } };
  }
  const hooks = hooksFile(), toml = configFile(), keys = approvalKeys(readText(hooks)).filter((k) => !old(toml)?.kept?.includes(k));
  const hooksBefore = original(hooks, old(hooks), stripHooksJson), left = original(toml, old(toml), stripConfigToml), tomlBefore = left === null ? null : stripConfigToml(left, [], keys);
  if (!changed(hooks, hooksBefore) && !changed(toml, tomlBefore)) return null;
  return { client, lines: [`${hooks}: LoopScope 훅 삭제`, `${toml}: LoopScope가 넣은 표와 훅 승인 기록 삭제`], run() { restore(hooks, hooksBefore); restore(toml, tomlBefore); writeState(home, client, null); } };
}
