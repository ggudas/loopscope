// 바깥 틀: 위쪽 메뉴, 연결이 끊겼을 때의 알림, 지금 고른 화면
import { AppShell } from "@astryxdesign/core/AppShell";
import { Banner } from "@astryxdesign/core/Banner";
import { Center } from "@astryxdesign/core/Center";
import { Code } from "@astryxdesign/core/Code";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack } from "@astryxdesign/core/HStack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TopNav, TopNavHeading, TopNavItem } from "@astryxdesign/core/TopNav";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Alerts } from "./alerts.tsx";
import { enter, useAccess, useLink, useLiveLink, type Access } from "./client.ts";
import { clockSeconds } from "./format.ts";
import { Logo } from "./marks.tsx";
import { href, parse, useHash, type Route, type StatsRoute } from "./route.ts";
import { Sessions } from "./sessions.tsx";
import { Status } from "./status.tsx";
import { Tools } from "./tools.tsx";
import { Usage } from "./usage.tsx";

// demo: 공개 데모의 안내. 수집기에 이어져 있지 않으므로 실시간 표시는 하지 않는다.
export function App({ demo }: { demo?: ReactNode }) {
  const access = useAccess(), hash = useHash(), route = useMemo(() => parse(hash), [hash]);
  useEffect(() => { void enter(); }, [hash]);
  useLiveLink(access === "in");
  return access === "in" ? <Shell route={route} demo={demo} /> : <Gate access={access} />;
}

function Shell({ route, demo }: { route: Route; demo: ReactNode }) {
  const link = useLink(), isNarrow = useMediaQuery("(max-width: 480px)"), sessions = useRef<Route>({ view: "sessions", session: null, turn: "latest", call: null }), stats = useRef<Omit<StatsRoute, "view">>({ days: 7, client: null });
  // 다른 화면에 다녀와도 보던 세션으로 돌아온다. 고른 기간과 제품은 통계 화면끼리 이어 간다.
  useEffect(() => { if (route.view === "sessions") sessions.current = route; else if (route.view !== "status") stats.current = { days: route.days, client: route.client }; }, [route]);
  const { days, client } = route.view === "sessions" || route.view === "status" ? stats.current : route, stat = (view: StatsRoute["view"], label: string) => <TopNavItem label={label} href={href({ view, days, client })} isSelected={route.view === view} />;
  const live = !demo && <HStack gap={2} vAlign="center"><StatusDot variant={link.state === "live" ? "success" : link.state === "lost" ? "warning" : "neutral"} label="" aria-hidden /><Text type="supporting" textWrap="nowrap">{link.state === "live" ? "실시간" : link.state === "lost" ? "수집 중단" : "연결 중"}</Text></HStack>;
  return (
    <AppShell height="fill" variant="surface" mobileNav={false}
      banner={demo || link.state === "lost" && <Banner container="section" status="warning" title={link.at ? `수집 중단. ${clockSeconds(link.at)}에 마지막으로 확인했습니다.` : "수집기가 꺼져 있습니다."} description={<Text type="inherit">그동안의 기록은 비어 있을 수 있습니다. 터미널에서 <Code>loopscope start</Code>를 실행하면 이 화면은 저절로 다시 이어집니다.</Text>} />}
      topNav={
        <TopNav label="화면 고르기" heading={<HStack gap={3} vAlign="center"><TopNavHeading logo={<Logo />} heading="LoopScope" />{isNarrow && live}</HStack>}
          startContent={<>
            <TopNavItem label="세션" href={href(route.view === "sessions" ? route : sessions.current)} isSelected={route.view === "sessions"} />
            {stat("tools", "도구 통계")}{stat("usage", "사용량")}{stat("alerts", "이상 징후")}
            <TopNavItem label="연결 상태" href="#/status" isSelected={route.view === "status"} />
          </>}
          endContent={isNarrow ? undefined : live} />
      }>
      {route.view === "sessions" ? <Sessions route={route} /> : route.view === "tools" ? <Tools route={route} /> : route.view === "usage" ? <Usage route={route} /> : route.view === "alerts" ? <Alerts route={route} /> : <Status />}
    </AppShell>
  );
}

const REASON: Record<Exclude<Access, "in">, string> = {
  out: "기록은 이 PC에서 직접 연 화면에서만 볼 수 있습니다.",
  used: "이 주소는 이미 썼거나 2분이 지났습니다.",
  refused: "저장해 둔 열쇠가 더는 맞지 않습니다.",
};
function Gate({ access }: { access: Exclude<Access, "in"> }): ReactNode {
  return (
    <AppShell height="fill" variant="surface" mobileNav={false} topNav={<TopNav label="LoopScope" heading={<TopNavHeading logo={<Logo />} heading="LoopScope" />} />}>
      <Center height="100%"><EmptyState headingLevel={1} title="터미널에서 열어 주세요" description={REASON[access]} actions={<Text>터미널에서 <Code>loopscope open</Code>을 실행하면 이 화면이 다시 열립니다.</Text>} /></Center>
    </AppShell>
  );
}
