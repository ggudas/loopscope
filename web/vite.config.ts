import { readFileSync } from "node:fs";
import { join } from "node:path";
import stylex from "@stylexjs/unplugin";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { SLIDE_RULES_ID, slideRulesCss } from "../node_modules/@astryxdesign/core/dist/Layer/layerSlideRules.js";

// Astryx는 뜨는 상자(메뉴, 말풍선)의 위치 규칙을 <style>로 끼워 넣는데, 수집기의 보안 규칙이 이를 막는다.
// 같은 규칙을 파일로 만들어 그 ID를 단 링크로 미리 넣어 두면 끼워 넣지 않는다. 보안 규칙을 느슨하게 하지 않아도 된다.
const layerRules = (): Plugin => ({
  name: "loopscope:layer-rules", apply: "build",
  buildStart() { this.emitFile({ type: "asset", name: "layers.css", source: slideRulesCss() }); },
  transformIndexHtml: { order: "post", handler: (_html, { bundle = {} }) => {
    const file = Object.values(bundle).find((f) => f.type === "asset" && f.names.includes("layers.css"));
    if (!file) throw new Error("layers.css를 만들지 못했습니다.");
    return [{ tag: "link", attrs: { id: SLIDE_RULES_ID, rel: "stylesheet", href: `/${file.fileName}` }, injectTo: "head" }];
  } },
});

// 화면에 묶은 라이브러리 가운데 패키지에 라이선스 글이 없는 것. 저작권 줄은 각 저장소의 LICENSE에서 옮겼다.
const ASTRYX = "Copyright (c) 2026 Meta Platforms, Inc.", OWNERS: Record<string, string> = { "@astryxdesign/core": ASTRYX, "@astryxdesign/theme-neutral": ASTRYX, "@stylexjs/stylex": "Copyright (c) Meta Platforms, Inc. and affiliates." };
export const NOTICES = "licenses.md", licenseTexts = (): Plugin => ({
  name: "loopscope:license-texts", apply: "build", enforce: "post",
  generateBundle: { order: "post", handler(_options, bundle) {
    const file = bundle[NOTICES]; if (file?.type !== "asset") throw new Error(`${NOTICES}를 만들지 못했습니다.`);
    const mit = readFileSync(join(import.meta.dirname, "../node_modules/react/LICENSE"), "utf8"), terms = mit.slice(mit.indexOf("Permission is hereby granted")).trim(), [head, ...parts] = String(file.source).split(/^(?=## )/m);
    file.source = head + parts.map((part) => {
      const [title = "", ...text] = part.split("\n"); if (text.join("").trim()) return part;
      const owner = OWNERS[/^## (\S+) - .*\(MIT\)$/.exec(title)?.[1] ?? ""]; if (!owner) throw new Error(`라이선스 글이 없는 라이브러리입니다: ${title}`);
      return `${title}\n\nMIT License\n\n${owner}\n\n${terms}\n\n`;
    }).join("");
  } },
});

// 결과는 수집기 옆의 dist/web에 둔다. 수집기는 index.html과 assets만 내보낸다. licenses.md는 화면에 함께 묶은 라이브러리의 라이선스다.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [stylex.vite({ useCSSLayers: true }), react(), layerRules(), licenseTexts()],
  build: { outDir: "../dist/web", emptyOutDir: true, assetsInlineLimit: 0, license: { fileName: NOTICES }, modulePreload: { polyfill: false }, chunkSizeWarningLimit: 1500 },
});
