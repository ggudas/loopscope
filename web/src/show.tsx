// 화면을 띄운다. 수집기가 내보내는 화면과 공개 데모가 함께 쓴다.
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import korean from "@astryxdesign/core/locales/ko-KR.generated.js";
import { Theme } from "@astryxdesign/core/theme";
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { loopscopeTheme } from "./theme/loopscope.js";

// 숫자 열은 큰 값부터 정렬하므로 다음 방향을 미리 말하지 않는다. 지금 방향은 표가 따로 알려 준다.
const overrides = { "ko-KR": { "@astryx.table.sort.ascending": "이 열로 정렬", "@astryx.table.sort.descending": "이 열로 정렬" } };

export const show = (demo?: ReactNode) => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Theme theme={loopscopeTheme} mode="light">
      <InternationalizationProvider locale="ko-KR" messages={{ "ko-KR": korean }} overrides={overrides}><App demo={demo} /></InternationalizationProvider>
    </Theme>
  </StrictMode>,
);
