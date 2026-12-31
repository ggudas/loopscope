// 공개 데모. 수집기가 내보내는 것과 같은 화면을 띄운다.
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "../../web/src/theme/loopscope.css";
import { today } from "./stand-in.ts"; // 화면보다 먼저
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { show } from "../../web/src/show.tsx";

show(<Banner container="section" status="info" title="가상 기록으로 만든 데모입니다."
  description={`프로젝트와 숫자는 모두 지어낸 것이고, 날짜는 ${today.getFullYear()}년 ${today.getMonth() + 1}월 ${today.getDate()}일 기준입니다.`}
  endContent={<Button label="소개 보기" size="sm" href="index.html" />} />);
