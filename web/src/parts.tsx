// 여러 화면이 함께 쓰는 틀: 구역, 숫자 하나, 기간과 제품을 고르는 통계 화면
import { Heading } from "@astryxdesign/core/Heading";
import { HStack } from "@astryxdesign/core/HStack";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { MetadataListItem } from "@astryxdesign/core/MetadataList";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Text } from "@astryxdesign/core/Text";
import { colorVars } from "@astryxdesign/core/theme/tokens.stylex";
import { VStack } from "@astryxdesign/core/VStack";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import type { Gap } from "../../src/api.ts";
import type { Client } from "../../src/events.ts";
import { DAYS, go, type StatsRoute } from "./route.ts";

export const styles = stylex.create({ failed: { color: colorVars["--color-text-error"] }, dim: { opacity: 0.55 } });
export const PERIODS: Record<(typeof DAYS)[number], string> = { 1: "오늘", 7: "7일", 14: "14일", 90: "90일" };

export const Part = ({ title, children }: { title: string; children: ReactNode }) => <VStack gap={3} as="section"><Heading level={2}>{title}</Heading>{children}</VStack>;
export const Notes = ({ children }: { children: ReactNode }) => <VStack gap={1}>{children}</VStack>;
export const Note = ({ children }: { children: ReactNode }) => <Text type="supporting" as="p">{children}</Text>;
export const GapNote = ({ gaps }: { gaps: readonly Gap[] }) => gaps.length > 0 && <Note>이 기간에 수집기가 꺼져 있던 구간이 {gaps.length === 20 ? "20번 이상" : `${gaps.length}번`} 있어서 실제보다 적을 수 있습니다.</Note>;

// 큰 숫자 하나와 작은 설명. MetadataList 안에 놓는다.
export const Fact = ({ label, main, more, isBad = false }: { label: string; main: string; more?: string | false | null | undefined; isBad?: boolean }) => (
  <MetadataListItem label={label}><HStack gap={1.5} vAlign="end"><Text type="large" hasTabularNumbers color={isBad ? "inherit" : "primary"} xstyle={isBad && styles.failed}>{main}</Text>{more && <Text type="supporting" hasTabularNumbers textWrap="nowrap">{more}</Text>}</HStack></MetadataListItem>
);

export function StatsPage({ route, title, isNarrow, children }: { route: StatsRoute; title: string; isNarrow: boolean; children: ReactNode }) {
  return (
    <Layout contentWidth={1120} content={
      <LayoutContent padding={isNarrow ? 3 : 5}>
        <title>{`${title} · LoopScope`}</title>
        <VStack gap={5}>
          <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
            <Heading level={1}>{title}</Heading>
            <HStack gap={3} vAlign="center" wrap="wrap">
              <SegmentedControl label="기간" size="sm" value={String(route.days)} onChange={(v) => go({ ...route, days: Number(v) }, true)}>{DAYS.map((d) => <SegmentedControlItem key={d} value={String(d)} label={PERIODS[d]} />)}</SegmentedControl>
              <SegmentedControl label="제품" size="sm" value={route.client ?? "all"} onChange={(v) => go({ ...route, client: v === "all" ? null : v as Client }, true)}><SegmentedControlItem value="all" label="전체" /><SegmentedControlItem value="codex" label="Codex" /><SegmentedControlItem value="claude" label="Claude Code" /></SegmentedControl>
            </HStack>
          </HStack>
          {children}
        </VStack>
      </LayoutContent>} />
  );
}
export const statsPath = ({ view, days, client }: StatsRoute, more: Record<string, string> = {}) => `/v1/${view}?${new URLSearchParams({ days: String(days), ...(client && { client }), ...more })}`;
