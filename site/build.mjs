// 공개용 소개 페이지와 데모를 site/dist에 만든다. 정적 호스팅에 그대로 올려도 되고, 서버 없이 index.html을 두 번 눌러 열어도 된다.
// 사용법: npm run site
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { bake } from "./bake.mjs";

const here = import.meta.dirname, out = join(here, "dist"), info = JSON.parse(readFileSync(join(here, "../package.json"), "utf8"));
rmSync(out, { recursive: true, force: true }); mkdirSync(out);
const [{ data, example }] = await Promise.all([bake().then(async (b) => { await b.stop(); return b; }), (async () => { for (const mode of ["page", "demo", "text"]) await build({ configFile: join(here, "vite.config.ts"), mode, logLevel: "warn" }); })()]);

const { draw } = await import(pathToFileURL(join(out, "text/text.js")).href), repository = typeof info.repository === "string" ? info.repository : info.repository?.url;
const body = draw({ version: info.version, published: !info.private, repository: repository ? repository.replace(/^git\+/, "").replace(/\.git$/, "") : null, example });
const html = (title, name, head, content) => `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${title}</title>
<meta name="description" content="${info.description}">
<link rel="icon" type="image/svg+xml" href="icon.svg">
<link rel="stylesheet" href="${name}.css">
${head}</head>
<body>${content}</body>
</html>
`;
writeFileSync(join(out, "index.html"), html("LoopScope · AI 코딩 세션 모니터", "page", "<style>html{font-size:112.5%}</style>\n", body)); // 읽는 글이라 앱 화면보다 조금 크게 한다
// 모듈이 아닌 스크립트를 쓴다. 모듈은 파일을 바로 열었을 때 브라우저가 막는다.
writeFileSync(join(out, "demo.html"), html("LoopScope 데모", "demo", `<script defer src="data.js"></script>\n<script defer src="demo.js"></script>\n`, `<div id="root"></div><noscript>이 데모는 자바스크립트가 켜져 있어야 보입니다. <a href="index.html">소개로 돌아가기</a></noscript>`));
const quoted = JSON.stringify(data).replace(/[\\']/g, "\\$&").replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
writeFileSync(join(out, "data.js"), `window.LOOPSCOPE_DEMO='${quoted}';\n`);
for (const [from, to] of [["../web/src/icon.svg", "icon.svg"], ["images/timeline.png", "timeline.png"], ["images/timeline-mobile.png", "timeline-mobile.png"]]) copyFileSync(join(here, from), join(out, to));
renameSync(join(out, "licenses.md"), join(out, "licenses.txt")); // 브라우저가 내려받지 않고 바로 보여 준다
rmSync(join(out, "text"), { recursive: true }); rmSync(join(out, "page.js")); // 소개 페이지는 모양과 글만 쓴다
console.log(join(out, "index.html"));
