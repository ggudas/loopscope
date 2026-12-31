// 소개 페이지를 글로 그린다. site/build.mjs가 Node.js에서 부른다.
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import korean from "@astryxdesign/core/locales/ko-KR.generated.js";
import { Theme } from "@astryxdesign/core/theme";
import { renderToStaticMarkup } from "react-dom/server";
import { loopscopeTheme } from "../../web/src/theme/loopscope.js";
import { Page, type Facts } from "./page.tsx";

export const draw = (facts: Facts) => renderToStaticMarkup(<Theme theme={loopscopeTheme} mode="light"><InternationalizationProvider locale="ko-KR" messages={{ "ko-KR": korean }}><Page {...facts} /></InternationalizationProvider></Theme>);
