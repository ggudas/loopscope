// 도구 통계: 어떤 도구를 얼마나 썼고, 얼마나 실패했고, 가장 오래 걸린 호출은 무엇이었나
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack } from "@astryxdesign/core/HStack";
import { Link } from "@astryxdesign/core/Link";
import { Table, pixel, proportional, useTableSortable, useTableSortableState, type TableColumn } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/VStack";
import { useState } from "react";
import type { StepRow, ToolRow, ToolStats } from "../../src/api.ts";
import { failureRate } from "../../src/measure.ts";
import { useAnswer } from "./client.ts";
import { CLIENTS, clock, count, percent, span, toolName, weekday } from "./format.ts";
import { Columns, Hatch, Swatch } from "./marks.tsx";
import { GapNote, Note, Notes, Part, StatsPage, statsPath, styles } from "./parts.tsx";
import { href, type StatsRoute } from "./route.ts";

export function Tools({ route }: { route: StatsRoute }) {
  const path = statsPath(route), { data, path: got } = useAnswer<ToolStats>(path, { every: 2_000 }), isNarrow = useMediaQuery("(max-width: 860px)"), isWide = useMediaQuery("(min-width: 1200px)");
  const calls = data?.rows.reduce((a, r) => a + r.calls, 0) ?? 0, errors = data?.rows.reduce((a, r) => a + r.error, 0) ?? 0, folded = data?.rows.some((r) => r.folded > 0);
  return (
    <StatsPage route={route} title="도구 통계" isNarrow={isNarrow}>
      <Hatch />
      {data && (calls || data.steps.length ? (
        <VStack gap={5} xstyle={got !== path && styles.dim}>
          <Trend data={data} calls={calls} errors={errors} />
          <ByTool rows={data.rows} isNarrow={isNarrow} isWide={isWide} isMixed={!route.client} />
          <Notes>
            <Note>실패율은 실제로 실행된 호출 가운데 실패한 비율입니다. 거절되거나 중단된 호출과 결과를 모르는 호출은 뺍니다. 시간에는 백그라운드로 돌린 명령을 넣지 않습니다.</Note>
            {isWide && data.rows.some((r) => r.p95_ms !== null) && <Note>P95는 100번 중 95번이 이 시간 안에 끝났다는 뜻입니다. 시간을 아는 호출이 20번보다 적은 도구는 비워 둡니다.</Note>}
            {folded && <Note>보존 기간이 지난 날은 횟수와 실패만 남아 있어서, 시간은 그 뒤의 기록으로만 계산했습니다.</Note>}
            <GapNote gaps={data.gaps} />
          </Notes>
          {data.steps.length > 0 && <Part title="직접 만든 도구의 내부 단계"><Steps rows={data.steps} missed={data.steps_missed} isNarrow={isNarrow} /></Part>}
        </VStack>
      ) : <EmptyState title="이 기간에 쓴 도구가 없습니다" description="기간을 늘리거나 다른 제품을 골라 보세요." />)}
    </StatsPage>
  );
}

function Trend({ data: { buckets, days }, calls, errors }: { data: ToolStats; calls: number; errors: number }) {
  const [at, setAt] = useState<number | null>(null), b = at === null ? undefined : buckets[at];
  return (
    <VStack gap={2}>
      <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
        <Text hasTabularNumbers aria-live="polite">{b ? (days === 1 ? `${clock(b.from)}~${clock(b.to - 60_000)}` : weekday(b.from)) : days === 1 ? "오늘" : `최근 ${days}일`}: <Text weight="semibold" hasTabularNumbers>호출 {count(b ? b.calls : calls)}회</Text>, 실패 {count(b ? b.errors : errors)}회</Text>
        <HStack gap={3} vAlign="center"><HStack gap={1.5} vAlign="center"><Swatch tone="error" /><Text type="supporting">실패</Text></HStack><HStack gap={1.5} vAlign="center"><Swatch tone="success" /><Text type="supporting">그 밖의 호출</Text></HStack></HStack>
      </HStack>
      <Columns buckets={buckets.map((x) => ({ from: x.from, value: x.calls, failed: x.errors }))} days={days} at={at} onAt={setAt} label={days === 1 ? "시간별 도구 호출" : "날짜별 도구 호출"} />
    </VStack>
  );
}

const number = (v: string, isBad = false) => <Text hasTabularNumbers color={isBad ? "inherit" : "primary"} xstyle={isBad && styles.failed}>{v}</Text>;
const slowest = (name: string, longest: ToolRow["longest"]) => !longest ? number("-") : longest.turn === null ? number(span(longest.ms))
  : <Link hasUnderline href={href({ view: "sessions", session: longest.session, turn: longest.turn, call: longest.call })} label={`${name}에서 가장 오래 걸린 호출 ${span(longest.ms)} 보기`}>{span(longest.ms)}</Link>;

type Row = { id: string; name: string; client: string; calls: number; errors: number; rate: number; median: number; p95: number; longest: number; total: number; row: ToolRow };
const NONE = -1; // 값을 모르는 줄은 정렬할 때 가장 작은 값으로 본다
function ByTool({ rows, isNarrow, isWide, isMixed }: { rows: ToolRow[]; isNarrow: boolean; isWide: boolean; isMixed: boolean }) { // isMixed: 두 제품이 섞여 있어 이름만으로는 구별되지 않음
  const data = rows.map((r): Row => ({ id: `${r.client}/${r.name}`, name: toolName(r.name), client: CLIENTS[r.client], calls: r.calls, errors: r.error, rate: failureRate(r) ?? NONE, median: r.median_ms ?? NONE, p95: r.p95_ms ?? NONE, longest: r.longest?.ms ?? NONE, total: r.total_ms ?? NONE, row: r }));
  const { sortedData, sortConfig } = useTableSortableState<Row>({ data, defaultSort: [{ sortKey: "calls", direction: "descending" }] });
  const sort = useTableSortable<Row>({ ...sortConfig, allowUnsortedState: false, onSortChange: (next) => { // 숫자 열은 처음 누를 때 큰 값부터 보여 준다
    const [to] = next, isNew = to && to.sortKey !== sortConfig.sort[0]?.sortKey && to.sortKey !== "name" && to.sortKey !== "client";
    sortConfig.onSortChange(isNew ? [{ ...to, direction: "descending" }] : next);
  } });
  const time = (ms: number) => number(ms === NONE ? "-" : span(ms));
  const all: (TableColumn<Row> | false)[] = [
    { key: "name", header: "도구", sortable: true, width: proportional(2, { minWidth: 104 }), renderCell: (r) => <VStack><Text weight="medium" maxLines={1}>{r.name}</Text>{isNarrow && isMixed && <Text type="supporting">{r.client}</Text>}</VStack> },
    !isNarrow && { key: "client", header: "제품", sortable: true, width: pixel(128), renderCell: (r) => <Text color="secondary">{r.client}</Text> },
    { key: "calls", header: "호출", sortable: true, align: "end", width: pixel(isNarrow ? 78 : 88), renderCell: (r) => number(count(r.calls)) },
    { key: "errors", header: "실패", sortable: true, align: "end", width: pixel(isNarrow ? 78 : 88), renderCell: (r) => number(count(r.errors), r.errors > 0) },
    !isNarrow && { key: "rate", header: "실패율", sortable: true, align: "end", width: pixel(96), renderCell: (r) => number(r.rate === NONE ? "-" : percent(r.rate, 1)) },
    !isNarrow && { key: "median", header: "가운데값", sortable: true, align: "end", width: pixel(112), renderCell: (r) => time(r.median) },
    isWide && { key: "p95", header: "P95", sortable: true, align: "end", width: pixel(88), renderCell: (r) => time(r.p95) },
    { key: "longest", header: isNarrow ? "최장" : "가장 긴 호출", sortable: true, align: "end", width: pixel(isNarrow ? 92 : 136), renderCell: ({ name, row }) => slowest(name, row.longest) },
    !isNarrow && { key: "total", header: "시간 합계", sortable: true, align: "end", width: pixel(120), renderCell: (r) => time(r.total) },
  ];
  return <Table<Row> data={sortedData} columns={all.filter((c) => c !== false)} idKey="id" density="compact" hasHover plugins={{ sort }} aria-label="도구별 통계" />;
}

// 직접 만든 서버가 알려 준 단계. 시간이 어디서 갔는지 보도록 합계가 큰 순서로 둔다.
const SHOWN = 50;
function Steps({ rows, missed, isNarrow }: { rows: StepRow[]; missed: number; isNarrow: boolean }) {
  type S = StepRow & Record<string, unknown>;
  const of = (s: S) => s.tool === null ? "어느 호출인지 모름" : `${toolName(s.tool)}${s.client && !isNarrow ? ` · ${CLIENTS[s.client]}` : ""}`;
  const columns: (TableColumn<S> | false)[] = [
    { key: "name", header: "단계", width: proportional(2, { minWidth: 112 }), renderCell: (s) => <VStack><Text weight="medium" maxLines={1}>{s.name}</Text>{isNarrow && <Text type="supporting" maxLines={1}>{of(s)}</Text>}</VStack> },
    !isNarrow && { key: "tool", header: "부른 도구", width: proportional(2, { minWidth: 144 }), renderCell: (s) => <Text color="secondary" maxLines={1}>{of(s)}</Text> },
    { key: "calls", header: "횟수", align: "end", width: pixel(isNarrow ? 64 : 80), renderCell: (s) => number(count(s.calls)) },
    { key: "errors", header: "실패", align: "end", width: pixel(isNarrow ? 64 : 80), renderCell: (s) => number(count(s.errors), s.errors > 0) },
    !isNarrow && { key: "median_ms", header: "가운데값", align: "end", width: pixel(104), renderCell: (s) => number(span(s.median_ms)) },
    { key: "longest", header: isNarrow ? "최장" : "가장 긴 것", align: "end", width: pixel(isNarrow ? 88 : 112), renderCell: (s) => slowest(s.name, s.longest) },
    !isNarrow && { key: "total_ms", header: "시간 합계", align: "end", width: pixel(112), renderCell: (s) => number(span(s.total_ms)) },
  ];
  return (
    <VStack gap={2}>
      <Table<S> data={rows.slice(0, SHOWN) as S[]} columns={columns.filter((c) => c !== false)} idKey={(s) => `${s.client ?? ""}/${s.tool ?? ""}/${s.name}`} density="compact" aria-label="직접 만든 도구의 단계" />
      <Note>계측을 넣은 MCP 서버가 알려 준 단계입니다. 바깥 단계의 시간에는 그 안에서 실행한 단계의 시간이 들어 있습니다.</Note>
      {rows.length > SHOWN && <Note>합계가 큰 {SHOWN}가지만 보여 줍니다. 그 밖에 {count(rows.length - SHOWN)}가지가 더 있습니다.</Note>}
      {missed > 0 && <Note>한 호출에서 너무 많이 생긴 단계 {count(missed)}개는 저장하지 않아 횟수에서 빠졌습니다.</Note>}
    </VStack>
  );
}
