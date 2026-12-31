// 이상 징후: 정해 둔 규칙에 걸린 것과, 오늘이 평소와 다른 점. 까닭은 저장하지 않으므로 살펴볼 곳만 알려 준다.
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack } from "@astryxdesign/core/HStack";
import { Icon } from "@astryxdesign/core/Icon";
import { Link } from "@astryxdesign/core/Link";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Table, pixel, proportional, type TableColumn } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/VStack";
import { useState } from "react";
import type { Alert, AlertPage, Trend } from "../../src/api.ts";
import { LIMITS, RULES, USUAL } from "../../src/detect.ts";
import { useAnswer, useNow } from "./client.ts";
import { CLIENTS, RULE_NAMES, count, finding, place, span, toolName, when } from "./format.ts";
import { GapNote, Note, Notes, Part, StatsPage, statsPath, styles } from "./parts.tsx";
import { href, type StatsRoute } from "./route.ts";

const FIRST = 50, MOST = 500; // 처음 보여 주는 줄 수와 한 번에 받을 수 있는 최대

export function Alerts({ route }: { route: StatsRoute }) {
  const [limit, setLimit] = useState(FIRST), path = statsPath(route, { limit: String(limit) }), { data, path: got } = useAnswer<AlertPage>(path, { every: 2_000, poll: 60_000 }), isNarrow = useMediaQuery("(max-width: 860px)");
  const total = data ? Object.values(data.counts).reduce((a, n) => a + n, 0) : 0, now = useNow(data?.items.some((a) => a.ended_at === null) ?? false, 1_000);
  return (
    <StatsPage route={route} title="이상 징후" isNarrow={isNarrow}>
      {data && (
        <VStack gap={6} xstyle={got !== path && styles.dim}>
          <VStack gap={4}>
            {data.trends.length > 0 && <VStack gap={1.5}>{data.trends.map((t) => <Trending key={`${t.rule}/${"name" in t ? `${t.client}/${t.name}` : ""}`} trend={t} isMixed={!route.client} />)}</VStack>}
            {data.items.length ? <>
              <Found items={data.items} now={Math.max(now, data.now)} isNarrow={isNarrow} />
              {total > data.items.length && <Button label={`${count(total)}건 중 ${count(data.items.length)}건. 더 보기`} variant="ghost" size="sm" width="100%" isDisabled={limit >= MOST} {...(limit >= MOST && { tooltip: "기간을 줄여서 보세요." })} onClick={() => setLimit(MOST)} />}
            </> : <EmptyState title="걸린 것이 없습니다" description="이 기간의 기록에는 아래 기준에 맞는 턴이 없습니다." />}
          </VStack>
          <Part title="찾는 기준"><Criteria counts={data.counts} trends={data.trends} isNarrow={isNarrow} /></Part>
          <Notes>
            <Note>원문을 저장하지 않으므로 까닭은 알 수 없습니다. 살펴볼 만한 곳을 골라 줄 뿐이고, 잘못됐다는 뜻은 아닙니다. 하위 에이전트마다 따로 셉니다.</Note>
            <GapNote gaps={data.gaps} />
          </Notes>
        </VStack>
      )}
    </StatsPage>
  );
}

function Trending({ trend: t, isMixed }: { trend: Trend; isMixed: boolean }) {
  return (
    <HStack gap={2} vAlign="center">
      <Icon icon="warning" size="sm" color="warning" />
      {t.rule === "token_surge" ? <Text hasTabularNumbers><Text weight="semibold">오늘 토큰 {count(t.tokens)}</Text>. 평소 하루({count(t.usual)})의 {(t.tokens / t.usual).toFixed(1)}배입니다.</Text>
        : <Text hasTabularNumbers><Text weight="semibold">{toolName(t.name)}</Text>{isMixed && ` (${CLIENTS[t.client]})`} 오늘 {count(t.calls)}회의 가운데값 {span(t.median_ms)}. 평소({span(t.usual_ms)})의 {(t.median_ms / t.usual_ms).toFixed(1)}배입니다.</Text>}
    </HStack>
  );
}

type Row = Alert & { id: string } & Record<string, unknown>;
function Found({ items, now, isNarrow }: { items: Alert[]; now: number; isNarrow: boolean }) {
  const rows = items.map((a): Row => ({ ...a, id: `${a.session}/${a.turn}/${a.rule}/${a.name}/${a.command}` })).sort((a, b) => Number(b.ended_at === null) - Number(a.ended_at === null)); // 지금 이어지는 것이 먼저다
  const at = (a: Row) => a.ended_at === null ? <HStack gap={1.5} vAlign="center" hAlign="end"><StatusDot variant="accent" label="" aria-hidden isPulsing /><Text textWrap="nowrap">이어지는 중</Text></HStack> : <Text hasTabularNumbers color="secondary" textWrap="nowrap">{when(a.at, now)}</Text>;
  const columns: (TableColumn<Row> | false)[] = [
    { key: "what", header: "무엇이", width: proportional(3, { minWidth: 148 }), renderCell: (a) => { const { title, what, how } = finding(a, now); return (
      <VStack>
        <Link href={href({ view: "sessions", session: a.session, turn: a.turn, call: a.call })} weight="medium" maxLines={1}>{title}</Link>
        <Text type="supporting" hasTabularNumbers maxLines={2}>{[[what, isNarrow && how].filter(Boolean).join(" "), isNarrow && place(a)].filter(Boolean).join(" · ") || "턴 전체"}</Text>
      </VStack>); } },
    !isNarrow && { key: "how", header: "얼마나", width: pixel(144), renderCell: (a) => <Text hasTabularNumbers>{finding(a, now).how || "-"}</Text> },
    !isNarrow && { key: "where", header: "어디서", width: proportional(2, { minWidth: 168 }), renderCell: (a) => <VStack><Text hasTabularNumbers maxLines={1}>{place(a)}</Text><Text type="supporting">{CLIENTS[a.client]}</Text></VStack> },
    { key: "when", header: "언제", align: "end", width: pixel(isNarrow ? 116 : 152), renderCell: at },
  ];
  return <Table<Row> data={rows} columns={columns.filter((c) => c !== false)} idKey="id" density="compact" hasHover aria-label="규칙에 걸린 것" />;
}

const MEANING: Record<(typeof RULES)[number], string> = {
  failing: `MCP 서버는 ${LIMITS.server_failures}번, 그 밖의 도구는 ${LIMITS.failures}번 이상 연달아 실패했습니다.`,
  repeating: `같은 도구를 같은 입력으로 ${LIMITS.repeats}번 이상 이어서 불렀습니다. 둘이나 셋을 번갈아 되풀이한 것도 봅니다.`,
  turn_failed: "사용량 제한이나 서버 오류처럼, 도구가 아니라 턴 자체가 오류로 끝났습니다.",
  waiting: `승인이나 답을 ${span(LIMITS.waiting)} 넘게 기다렸습니다.`,
  silent: `실행 중인 것이 없는데 ${span(LIMITS.silent)} 넘게 신호가 없었습니다. PC가 절전 상태였을 수도 있습니다.`,
  long_call: `도구 하나가 ${span(LIMITS.long_call)} 넘게 끝나지 않았습니다. 백그라운드 명령은 뺍니다.`,
  long_turn: `턴 하나가 ${span(LIMITS.long_turn)} 넘게 이어졌습니다.`,
};
function Criteria({ counts, trends, isNarrow }: { counts: AlertPage["counts"]; trends: Trend[]; isNarrow: boolean }) {
  const of = (rule: Trend["rule"]) => trends.filter((t) => t.rule === rule).length, rows = [
    ...RULES.map((rule) => ({ id: rule as string, name: RULE_NAMES[rule], text: MEANING[rule], n: counts[rule] ?? 0 })),
    { id: "slower", name: "느려진 도구", text: `오늘 ${USUAL.slower.today}번 이상 쓴 도구의 가운데값이 앞선 ${USUAL.days - 1}일의 ${USUAL.slower.times}배를 넘었습니다. 셸 명령은 견주지 않습니다.`, n: of("slower") },
    { id: "token_surge", name: "토큰 급증", text: `오늘 쓴 토큰이 평소 하루의 ${USUAL.surge.times}배를 넘었습니다. 앞선 ${USUAL.days - 1}일에 일한 날이 ${USUAL.surge.days}일은 있어야 견줍니다.`, n: of("token_surge") },
  ];
  const columns: (TableColumn<(typeof rows)[number]> | false)[] = [
    { key: "name", header: "이름", width: isNarrow ? proportional(1, { minWidth: 148 }) : pixel(152), renderCell: (r) => <VStack gap={0.5}><Text weight="medium">{r.name}</Text>{isNarrow && <Text type="supporting">{r.text}</Text>}</VStack> },
    !isNarrow && { key: "text", header: "기준", width: proportional(1, { minWidth: 240 }), renderCell: (r) => <Text color="secondary">{r.text}</Text> },
    { key: "n", header: "걸린 수", align: "end", width: pixel(88), renderCell: (r) => <Text hasTabularNumbers color={r.n ? "primary" : "secondary"}>{count(r.n)}</Text> },
  ];
  return <Table data={rows} columns={columns.filter((c) => c !== false)} idKey="id" density="compact" aria-label="찾는 기준" />;
}
