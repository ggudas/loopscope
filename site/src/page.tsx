// 소개 페이지. 미리 그려 둔 글과 그림뿐이라 브라우저에서 도는 코드가 없다. 수치는 docs/validation.md에 적은 것만 쓴다.
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "../../web/src/theme/loopscope.css";
import { Button } from "@astryxdesign/core/Button";
import { Code } from "@astryxdesign/core/Code";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { HStack } from "@astryxdesign/core/HStack";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import { Text } from "@astryxdesign/core/Text";
import { borderVars, colorVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import { VStack } from "@astryxdesign/core/VStack";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { Logo } from "../../web/src/marks.tsx";

export interface Facts { version: string; published: boolean; repository: string | null; example: string } // example: 그림에 나온 세션

const WIDE = "@media (min-width: 900px)";
const styles = stylex.create({
  page: { backgroundColor: colorVars["--color-background-body"], wordBreak: "keep-all", overflowWrap: "anywhere" }, // 한글이 낱말 중간에서 끊기지 않게 한다
  shot: { display: "block", width: "100%", height: "auto", borderWidth: borderVars["--border-width"], borderStyle: "solid", borderColor: colorVars["--color-border"], borderRadius: radiusVars["--radius-container"] },
  split: { display: "grid", gridTemplateColumns: { default: "minmax(0, 1fr)", [WIDE]: "minmax(0, 1fr) minmax(0, 2.6fr)" }, columnGap: spacingVars["--spacing-10"], rowGap: spacingVars["--spacing-4"], scrollMarginTop: spacingVars["--spacing-6"] },
  halves: { display: "grid", gridTemplateColumns: { default: "minmax(0, 1fr)", [WIDE]: "minmax(0, 1fr) minmax(0, 1fr)" }, columnGap: spacingVars["--spacing-10"], rowGap: spacingVars["--spacing-6"] },
});

const P = ({ children, isQuiet = false }: { children: ReactNode; isQuiet?: boolean }) => <Text as="p" type={isQuiet ? "supporting" : "body"}>{children}</Text>;
// 왼쪽에 제목, 오른쪽에 내용. 좁은 화면에서는 위아래로 놓는다.
const Part = ({ id, title, children }: { id?: string; title: string; children: ReactNode }) => <><Divider /><VStack as="section" {...(id && { id })} xstyle={styles.split}><Text as="h2" size="2xl" weight="semibold" textWrap="balance">{title}</Text><VStack gap={6}>{children}</VStack></VStack></>;
const Rows = ({ children }: { children: ReactNode }) => <List hasDividers edge="flush">{children}</List>;
const Row = ({ title, text, link }: { title: string; text: ReactNode; link?: ReactNode }) => <ListItem label={<Text weight="semibold">{title}</Text>} description={<Text color="secondary">{text}</Text>} endContent={link} />;
const Points = ({ title, items }: { title: string; items: readonly string[] }) => <VStack gap={2}><Heading level={3}>{title}</Heading><List listStyle="disc" density="compact">{items.map((t) => <ListItem key={t} label={<Text>{t}</Text>} />)}</List></VStack>;

const VIEWS = [
  ["시간축", (example: string) => `sessions/${example}`, "요청 하나에 답이 끝날 때까지를 한 턴으로 보고, 그 안의 모델 요청과 도구 호출이 언제 시작해 언제 끝났는지 보여 줍니다. 실패한 호출과 같은 입력으로 다시 부른 호출은 따로 표시합니다."],
  ["도구 통계", () => "tools", "도구마다 몇 번 부르고 얼마나 실패했는지, 보통 얼마나 걸리는지 견줍니다."],
  ["사용량", () => "usage", "날짜, 모델, 프로젝트별 토큰과 토큰을 많이 쓴 턴을 봅니다."],
  ["이상 징후", () => "alerts", "연달아 실패하거나, 같은 호출을 되풀이하거나, 승인을 오래 기다린 턴을 모아 봅니다."],
] as const;
const MORE = [
  ["쓰던 AI에게 묻기", <>대화창에서 “방금 작업이 왜 오래 걸렸어?”라고 물으면, 읽기만 하는 MCP 서버로 같은 기록을 찾아 답합니다. 그 대화를 연 폴더의 기록만 읽습니다.</>],
  ["직접 만든 MCP 서버 들여다보기", <>서버 코드의 검색이나 DB 조회를 <Code>trace()</Code>로 감싸면, 도구 호출 하나의 시간이 안에서 어떻게 나뉘는지 시간축에 함께 나옵니다.</>],
  ["휴대폰으로 알림 받기", <>EchoLoop을 쓰고 있다면 이상 징후, 오래 걸린 작업의 끝, 하루 요약 가운데 고른 것만 텔레그램으로 받습니다. 처음에는 꺼져 있습니다.</>],
] as const;
const KEPT = ["세션과 턴이 시작하고 끝난 때와 결과", "도구의 이름, 걸린 시간, 성공과 실패, 오류의 종류", "모델 이름과 토큰의 수", "명령의 종류(테스트, 빌드, Git 등)와 같은 입력을 되풀이했는지"];
const DROPPED = ["내가 쓴 글과 AI의 답변", "명령어와 실행 결과, 도구에 넘긴 값", "파일의 내용과 위치", "계정, API 키, 원래의 세션 ID"];
const SOLVED = [
  ["서로 다른 두 제품의 신호", "훅과 OpenTelemetry를 함께 받아 세션, 턴, 호출 하나로 맞춥니다. 알 수 없는 값은 짐작하지 않고 미확인으로 남깁니다.", "터미널과 데스크톱 앱의 실행 파일 네 개에서 시험 항목 22개씩, 모두 88개를 통과했습니다."],
  ["겹치고, 뒤바뀌고, 빠지는 신호", "호출마다 붙은 ID로 짝을 맞추고, 같은 신호를 다시 받아도 결과가 달라지지 않게 했습니다.", "1만 건을 뒤섞어 다시 보내도 결과가 같았고, 수집기를 다섯 번 강제로 꺼도 훅 신호 4,200건이 모두 한 번씩 저장됐습니다."],
  ["작업을 늦추지 않는 기록", "도구를 쓸 때마다 프로그램을 새로 띄우는 대신, 세션마다 하나를 켜 두고 부릅니다.", "도구 한 번에 더해진 시간은 가운데값으로 6~11ms, PC가 바쁠 때도 17ms 이하였습니다. 매번 새로 띄우면 0.6~1.2초였습니다."],
  ["어디에도 남지 않는 원문", "원문은 세션과 함께 켜졌다 꺼지는 프로그램 안에서만 읽고 바로 버립니다. 그 밖으로는 정해 둔 항목만 나갑니다.", "표식을 심은 작업을 돌리고 저장 파일, 화면, AI가 받는 답을 모두 뒤졌을 때 하나도 나오지 않았습니다."],
] as const;

export function Page({ version, published, repository, example }: Facts) {
  const steps: readonly (readonly [string, string, ReactNode?])[] = [
    published ? ["설치합니다.", "npm install -g loopscope"]
      : [repository ? "소스를 받아 설치합니다." : "소스 폴더에서 설치합니다.", `${repository ? `git clone ${repository}.git\ncd ${repository.split("/").at(-1)}\n` : ""}npm install\nnpm run build\nnpm link`, "아직 npm에는 올리지 않았습니다."],
    ["먼저 구경합니다.", "loopscope demo", "가상 기록으로 화면을 엽니다. Codex와 Claude Code에는 아직 연결하지 않습니다."],
    ["기록할 폴더를 정하고 연결합니다.", "loopscope init D:\\work\\my-project\nloopscope connect\nloopscope start", "바꿀 설정을 먼저 보여 주고 물어본 뒤에 고칩니다. Codex에서는 새 훅을 한 번 승인해야 합니다."],
    ["화면을 엽니다.", "loopscope open", "정한 폴더에서 새로 연 대화부터 기록됩니다."],
  ];
  return (
    <Layout height="auto" contentWidth={1120} content={
      <LayoutContent role="main" padding={6} xstyle={styles.page}>
        <VStack gap={10}>
          <VStack gap={6} hAlign="center">
            <HStack gap={2} vAlign="center"><Logo /><Text type="large">LoopScope</Text></HStack>
            <VStack gap={3} hAlign="center">
              <Heading level={1} type="display-2" weight="semibold" justify="center" textWrap="balance">AI 코딩이 어디서 오래 걸렸는지 보여 줍니다</Heading>
              <Text as="p" size="lg" color="secondary" justify="center" textWrap="balance">Codex와 Claude Code가 쓴 도구와 걸린 시간, 오류, 토큰을 내 PC에만 기록합니다. 대화 내용과 명령어는 저장하지 않습니다.</Text>
            </VStack>
            <HStack gap={3}><Button label="데모 열어 보기" variant="primary" size="lg" href="demo.html" /><Button label="설치하기" size="lg" href="#install" /></HStack>
          </VStack>
          <VStack gap={2} as="figure">
            <picture>
              <source media="(max-width: 600px)" srcSet="timeline-mobile.png" width={780} height={1480} />
              <img src="timeline.png" width={2240} height={1200} alt="LoopScope의 시간축 화면. 12.4초가 걸린 턴에서 docs.search가 두 번 실패하고 세 번째에 성공했다." {...stylex.props(styles.shot)} />
            </picture>
            <Text as="p" type="supporting">가상 기록을 넣고 찍은 실제 화면입니다. 12.4초 가운데 8.4초를 문서 검색의 두 번 실패에 썼습니다.</Text>
          </VStack>

          <Part title="화면에서 볼 수 있는 것">
            <Rows>{VIEWS.map(([title, to, text]) => <Row key={title} title={title} text={text} link={<Link href={`demo.html#/${to(example)}`} label={`${title} 데모 보기`}>데모 보기</Link>} />)}</Rows>
          </Part>
          <Part title="화면 밖에서 할 수 있는 것">
            <Rows>{MORE.map(([title, text]) => <Row key={title} title={title} text={text} />)}</Rows>
          </Part>
          <Part title="저장하는 것과 저장하지 않는 것">
            <VStack xstyle={styles.halves}><Points title="저장합니다" items={KEPT} /><Points title="저장하지 않습니다" items={DROPPED} /></VStack>
            <P>허용한 폴더에서 한 작업만 기록하고, 14일이 지나면 지웁니다. 날짜별 합계는 13개월 동안 남습니다. 폴더의 위치는 설정 파일에만 적습니다.</P>
            <P>모든 기록은 이 PC에 있고 다른 PC에서는 열 수 없습니다. 다만 AI에게 물어보면 답에 쓴 요약이 그 대화의 모델에 전달되고, 휴대폰 알림을 켜면 알림의 글이 텔레그램을 거칩니다.</P>
          </Part>
          <Part title="만들면서 푼 문제">
            {SOLVED.map(([title, how, result]) => <VStack gap={1} key={title}><Heading level={3}>{title}</Heading><P>{how}</P><P><Text weight="semibold">{result}</Text></P></VStack>)}
            <P isQuiet>Windows 11 PC 한 대에서 잰 값입니다. 실제 제품의 실행 파일 네 개에 연결하고, 모델만 정해 둔 답을 돌려주는 모의 서버로 바꿨습니다. 실제 작업이 얼마나 길어지는지와, 이 화면이 원인을 찾는 시간을 얼마나 줄이는지는 아직 재지 않았습니다.</P>
          </Part>
          <Part id="install" title="설치">
            <P>Windows와 {!published && "Git, "}Node.js 24.2 이상이 필요합니다. macOS와 Linux에서는 시험하지 않았습니다.</P>
            {steps.map(([title, code, more], i) => <VStack gap={2} key={title}><Heading level={3}>{`${i + 1}. ${title}`}</Heading><CodeBlock code={code} language="plaintext" hasLanguageLabel={false} hasCopyButton={false} isWrapped width="100%" />{more && <P isQuiet>{more}</P>}</VStack>)}
          </Part>

          <Divider />
          <HStack as="footer" gap={4} wrap="wrap">
            <Text type="supporting">LoopScope {version} · Apache-2.0</Text>
            {repository && <Link type="supporting" href={repository}>소스와 문서</Link>}
            <Link type="supporting" href="licenses.txt">함께 쓴 라이브러리</Link>
          </HStack>
        </VStack>
      </LayoutContent>} />
  );
}
