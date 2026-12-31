// 소개 페이지와 데모를 묶는다. site/build.mjs가 page, demo, text로 세 번 부른다. text는 소개 페이지의 글을 미리 그리는 데 쓴다.
import stylex from "@stylexjs/unplugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { licenseTexts, NOTICES } from "../web/vite.config.ts";

// 모듈이 아닌 스크립트 하나로 묶는다. 그래야 서버 없이 파일을 바로 열어도 돈다. import.meta는 그런 스크립트에서 비어 있어도 된다.
export default defineConfig(({ mode }) => ({
  root: import.meta.dirname, base: "./",
  plugins: [stylex.vite({ useCSSLayers: true }), react(), ...(mode === "demo" ? [licenseTexts()] : [])],
  build: mode === "text" ? { ssr: "src/text.tsx", outDir: "dist/text", emptyOutDir: true } : {
    outDir: "dist", emptyOutDir: false, cssCodeSplit: false, chunkSizeWarningLimit: 2000, ...(mode === "demo" && { license: { fileName: NOTICES } }),
    rolldownOptions: { input: `src/${mode}.tsx`, checks: { emptyImportMeta: false }, output: { format: "iife" as const, codeSplitting: false, entryFileNames: `${mode}.js`, assetFileNames: `${mode}[extname]` } },
  },
}));
