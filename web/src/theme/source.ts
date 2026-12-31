// 화면의 색과 글꼴. 여기를 고친 뒤 npm run build를 하면 옆의 loopscope.css와 loopscope.js가 다시 만들어진다. 만들어진 파일은 고치지 않는다.
import { defineTheme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral";

export const colorModes = ["light"];

const ink = "#172844", quiet = "#53637E", line = "#DFE6EF", wash = "#F4F7FB", white = "#FFFFFF";
const violet = "#5256CD", violetInk = "#3F43AE", violetWash = "#EEF0FF";
const green = "#08796D", greenInk = "#07665C", greenWash = "#E2F4EF";
const red = "#B63B2E", redInk = "#9A2F24", redWash = "#FCECE9";
const amberInk = "#7C500B", amberWash = "#FDF3DD";
const hangul = '"Noto Sans KR", "Malgun Gothic", sans-serif'; // 글꼴 파일을 싣지 않고 PC에 있는 것을 쓴다

export const loopscopeTheme = defineTheme({
  name: "loopscope",
  extends: neutralTheme,
  typography: {
    body: { family: "Segoe UI", fallbacks: hangul },
    heading: { family: "Segoe UI", fallbacks: hangul },
    code: { family: "Consolas", fallbacks: `"Cascadia Mono", ${hangul}` },
  },
  tokens: {
    "--color-background-body": wash,
    "--color-background-surface": white,
    "--color-background-card": white,
    "--color-background-popover": white,
    "--color-background-muted": wash,
    "--color-background-inverted": ink,
    "--color-text-primary": ink,
    "--color-text-secondary": quiet,
    "--color-text-disabled": "#8A97AC",
    "--color-text-accent": violetInk,
    "--color-icon-primary": ink,
    "--color-icon-secondary": quiet,
    "--color-icon-disabled": "#8A97AC",
    "--color-icon-accent": violet,
    "--color-accent": violet,
    "--color-accent-muted": violetWash,
    "--color-on-accent": white,
    "--color-neutral": "#17284412",
    "--color-overlay-hover": "#1728440A",
    "--color-overlay-pressed": "#17284414",
    "--color-border": line,
    "--color-border-emphasized": "#C9D3E1",
    "--color-border-control": "#8492A9",
    "--color-track": line,
    "--color-skeleton": line,
    "--color-info": violet,
    "--color-info-muted": violetWash,
    "--color-on-info": white,
    "--color-on-info-muted": violetInk,
    "--color-text-info": violetInk,
    "--color-success": green,
    "--color-success-muted": greenWash,
    "--color-on-success": white,
    "--color-on-success-muted": greenInk,
    "--color-text-success": greenInk,
    "--color-icon-success": green,
    "--color-error": red,
    "--color-error-muted": redWash,
    "--color-on-error": white,
    "--color-on-error-muted": redInk,
    "--color-text-error": redInk,
    "--color-icon-error": red,
    "--color-warning": "#E3A93C",
    "--color-warning-muted": amberWash,
    "--color-on-warning": ink,
    "--color-on-warning-muted": amberInk,
    "--color-text-warning": amberInk,
    "--color-icon-warning": "#A06A12",
    // 시간축과 그래프의 막대. 색약에서도 셋이 구별되는지 검사한 값이다.
    "--color-data-categorical-indigo": violet, // 모델 요청
    "--color-data-categorical-teal": "#008069", // 도구 성공
    "--color-data-categorical-red": red, // 도구 실패
    "--color-data-neutral": "#8492A9", // 결과를 모르거나 실행되지 않은 것
    // 상태를 적은 꼬리표
    "--color-background-purple": violetWash, "--color-text-purple": violetInk, "--color-icon-purple": violet, "--color-border-purple": "#C9CCF5",
    "--color-background-teal": greenWash, "--color-text-teal": greenInk, "--color-icon-teal": green, "--color-border-teal": "#B5DED5",
    "--color-background-red": redWash, "--color-text-red": redInk, "--color-icon-red": red, "--color-border-red": "#F1C4BE",
    "--color-background-orange": amberWash, "--color-text-orange": amberInk, "--color-icon-orange": "#A06A12", "--color-border-orange": "#EED59C",
    "--color-background-gray": "#E9EEF5", "--color-text-gray": "#435270", "--color-icon-gray": quiet, "--color-border-gray": "#C9D3E1",
    // 화면마다 구역 제목이 많아서 페이지 제목과 더 뚜렷하게 차이를 둔다.
    "--text-heading-2-size": "var(--font-size-lg)",
    "--text-heading-2-leading": "1.4118",
  },
  components: {
    "top-nav-item": { selected: { color: "var(--color-text-accent)", backgroundColor: "var(--color-accent-muted)" } },
    "layout-panel": { base: { scrollbarWidth: "thin" } },
    "layout-content": { base: { scrollbarWidth: "thin" } },
  },
});
