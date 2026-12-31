// npm에 올릴 패키지를 깨끗한 폴더에 설치해서 써 본다. 먼저 npm run build로 만든다. 사용법: node test/e2e/package.mjs
// 이미 받아 둔 의존 패키지를 먼저 쓰고, 없을 때만 npm에서 받는다.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RAW, cleanEnv, until } from "./lib/common.mjs";
import { freePort, report, verdict } from "./lib/lab.mjs";

const root = join(RAW, "package"), at = (...p) => join(root, ...p), windows = process.platform === "win32", meta = JSON.parse(readFileSync("package.json", "utf8"));
rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); for (const d of ["prefix", "work", "temp", "claude", "codex", "server"]) mkdirSync(at(d), { recursive: true });
const env = cleanEnv({ LOOPSCOPE_HOME: at("home"), CLAUDE_CONFIG_DIR: at("claude"), CODEX_HOME: at("codex"), LOOPSCOPE_RUN_BASE: "HKCU\\Software\\LoopScope-none", LOOPSCOPE_ECHOLOOP: at("없음.mjs"), TEMP: at("temp"), TMP: at("temp"), TMPDIR: at("temp") });
const start = (line, cwd = at("work"), more = {}) => { const c = spawn(line, { cwd, env: { ...env, ...more }, shell: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }), r = { out: "", child: c }; for (const s of [c.stdout, c.stderr]) s.setEncoding("utf8").on("data", (d) => { r.out += d; }); r.ended = new Promise((ok) => c.on("close", (code) => ok({ code, out: r.out.trim() }))); return r; };
const run = (line, cwd, more) => { const r = start(line, cwd, more); r.child.stdin.end(); return r.ended; }, must = async (line, cwd, more) => { const r = await run(line, cwd, more); if (r.code !== 0) throw new Error(`${line} → ${r.code}\n${r.out.slice(-1500)}`); return r.out; };
const { check, note, print } = report(`npm 패키지 ${meta.name} ${meta.version}`), box = at("prefix", windows ? "" : "lib", "node_modules", meta.name), cli = (...args) => run(`"${at("prefix", windows ? "loopscope.cmd" : "bin/loopscope")}" ${args.join(" ")}`);

try {
  const [{ filename, size, unpackedSize, files }] = JSON.parse(await must(`npm pack --ignore-scripts --json --pack-destination "${root}"`, resolve("."), { TEMP: process.env.TEMP, TMP: process.env.TMP })), begun = Date.now();
  await Promise.all([must(`npm install --global --prefix "${at("prefix")}" --prefer-offline --no-audit --no-fund "${at(filename)}"`), (async () => { writeFileSync(at("server", "package.json"), '{"name":"my-server","private":true,"type":"module"}'); await must(`npm install --prefer-offline --no-audit --no-fund "${at(filename)}"`, at("server")); })()]);
  note(`파일 ${files.length}개, ${(size / 1e6).toFixed(2)}MB (푼 크기 ${(unpackedSize / 1e6).toFixed(1)}MB), 설치 ${((Date.now() - begun) / 1000).toFixed(1)}초`); check("시험과 소스가 들어가지 않음", !["src", "test", "web", "docs", "spikes", "node_modules/vite"].some((d) => existsSync(join(box, d))));

  // ── 설치한 명령으로 켜고, 화면을 받고, 끈다 ──
  const version = await cli("--version"), port = await freePort(), init = await cli("init", ".", "--port", port), on = await cli("start"), open = await cli("open", "--url"), url = /http:\S+#c=[\w-]+/.exec(open.out)?.[0] ?? "", base = url.split("#")[0];
  check("설치한 명령이 돌고 버전이 맞음", version.out === meta.version && init.code === 0 && on.code === 0, version.out);
  const page = await fetch(base), html = await page.text(), assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]), got = await Promise.all(assets.map(async (a) => (await fetch(new URL(a, base))).status)); check("화면 파일을 모두 내보냄", page.status === 200 && assets.length >= 3 && got.every((s) => s === 200), `${assets.length}개`);
  const status = await cli("status"), off = await cli("stop"); check("상태를 보여 주고 꺼짐", status.out.includes("켜짐") && status.out.includes("work") && off.out.includes("껐습니다"));
  const demo = start(`"${at("prefix", windows ? "loopscope.cmd" : "bin/loopscope")}" demo --url --port ${await freePort()}`); const link = await until(() => /http:\S+#c=[\w-]+/.exec(demo.out)?.[0], 20_000); demo.child.stdin.write("q\n"); const done = await demo.ended; check("견본을 띄우고 흔적 없이 끝남", !!link && done.code === 0 && readdirSync(at("temp")).filter((f) => f.startsWith("loopscope")).length === 0, done.out.split("\n").at(-1));

  // ── 직접 만든 서버에서 계측 SDK를 가져다 쓴다 ── 기록하지 않는 폴더라 일만 한다
  writeFileSync(at("server", "esm.mjs"), 'import { trace } from "loopscope"; console.log(await trace("request", async () => trace("inner", () => 42)));'); writeFileSync(at("server", "cjs.cjs"), 'const { trace } = require("loopscope"); try { trace("request", () => { throw new RangeError("x"); }); } catch (e) { console.log(e.name); }');
  const [esm, cjs] = await Promise.all([run("node esm.mjs", at("server")), run("node cjs.cjs", at("server"))]); check("import와 require로 불러옴", esm.out === "42" && cjs.out === "RangeError", `${esm.out} / ${cjs.out}`);
  // 형식은 받는 쪽의 설정에 따라 달리 읽힌다
  writeFileSync(at("server", "use.ts"), 'import { trace } from "loopscope";\nexport const a: number = trace("a", () => 1), b: Promise<string> = trace("b", async () => "x", { _meta: {} });\n// @ts-expect-error 이름은 문자열이다\ntrace(1, () => 1);\n');
  const tsc = resolve("node_modules/typescript/bin/tsc"), kinds = await Promise.all([["nodenext", "nodenext"], ["esnext", "bundler"]].map(([m, r]) => run(`node "${tsc}" --noEmit --strict --target es2022 --types "" --module ${m} --moduleResolution ${r} use.ts`, at("server")))); check("형식이 맞게 읽힘", kinds.every((k) => k.code === 0), kinds.map((k) => k.out).filter(Boolean).join(" / ").slice(0, 300));
  const inner = await run(`node -e "import('loopscope/dist/store.js').catch((e) => console.log(e.code))"`, at("server")); check("안쪽 파일은 밖에서 가져다 쓰지 못함", inner.out === "ERR_PACKAGE_PATH_NOT_EXPORTED", inner.out);
} catch (e) { check("시험을 끝까지 진행", false, e.stack); }
await cli("stop").catch(() => {}); verdict(print());
