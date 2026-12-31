// npm에 올릴 때 들어가는 것. 옛 빌드가 남긴 파일, 시험, 이 PC에만 있는 것이 섞이지 않는지 본다. 먼저 npm run build로 만든다.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { VERSION } from "../src/config.ts";

const read = (file: string) => readFileSync(file, "utf8"), meta = JSON.parse(read("package.json"));

test("패키지에는 실행할 파일과 화면, 설명과 라이선스만 들어간다", { timeout: 60_000 }, () => {
  const r = spawnSync("npm pack --dry-run --json --ignore-scripts", { shell: true, encoding: "utf8", windowsHide: true }), files = (JSON.parse(r.stdout) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path), web = files.filter((f) => f.startsWith("dist/web/")), code = files.filter((f) => /^dist\/(install\/)?[\w-]+\.js$/.test(f));
  expect(code.filter((f) => !existsSync(f.replace(/^dist/, "src").replace(/js$/, "ts")))).toEqual([]); // 소스를 지운 뒤에도 남아 있던 빌드
  expect(files.filter((f) => !web.includes(f) && !code.includes(f)).sort()).toEqual(["LICENSE", "README.md", "dist/trace.d.ts", "package.json"]);
  expect(web.filter((f) => !/^dist\/web\/assets\/[\w.-]+\.(js|css|svg)$/.test(f)).sort()).toEqual(["dist/web/index.html", "dist/web/licenses.md"]);
  for (const f of [meta.bin.loopscope, meta.exports["."].default, meta.exports["."].types, "dist/intake.js", "dist/mcp.js", "dist/collector.js", "dist/demo.js"]) expect(files, f).toContain(f.replace(/^\.\//, ""));
});
test("버전이 한 가지다", () => { const lock = JSON.parse(read("package-lock.json")); expect([VERSION, lock.version, lock.packages[""].version]).toEqual([meta.version, meta.version, meta.version]); expect(read("dist/config.js")).toContain(`VERSION = "${meta.version}"`); });
test("화면에 묶은 라이브러리의 라이선스를 함께 싣는다", () => { const parts = read("dist/web/licenses.md").split(/^## /m).slice(1); expect(parts.map((p) => p.split(" ")[0])).toEqual(expect.arrayContaining(["react", "react-dom", "@astryxdesign/core", "@stylexjs/stylex"])); for (const p of parts) expect(p, p.split("\n")[0]).toMatch(/Copyright \([cC]\) [^]*(Permission is hereby granted|Permission to use)/); });
test("타입 선언은 다른 파일 없이도 읽힌다", () => { const text = read("dist/trace.d.ts"); expect(text).toContain("export declare function trace"); expect(text).not.toMatch(/\bimport\b|\bfrom\s+["']/); });
