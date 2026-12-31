// 사용량: 언제, 어느 모델과 프로젝트에, 어떤 턴에 토큰을 얼마나 썼나
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Link } from "@astryxdesign/core/Link";
import { MetadataList } from "@astryxdesign/core/MetadataList";
import { Table, pixel, proportional, type TableColumn } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/VStack";
import { useState } from "react";
import type { UsageStats, UsageSum } from "../../src/api.ts";
import { tokens } from "../../src/measure.ts";
import { useAnswer } from "./client.ts";
import { CLIENTS, clock, count, dollars, percent, place, short, versus, weekday, when } from "./format.ts";
import { Columns } from "./marks.tsx";
import { Fact, GapNote, Note, Notes, Part, StatsPage, statsPath, styles } from "./parts.tsx";
import { href, type StatsRoute } from "./route.ts";

export function Usage({ route }: { route: StatsRoute }) {
  const path = statsPath(route), { data, path: got } = useAnswer<UsageStats>(path, { every: 2_000 }), isNarrow = useMediaQuery("(max-width: 860px)"), isTight = useMediaQuery("(max-width: 1080px)");
  return (
    <StatsPage route={route} title="사용량" isNarrow={isNarrow}>
      {data && (data.total.requests ? (
        <VStack gap={6} xstyle={got !== path && styles.dim}>
          <VStack gap={5}><Total data={data} /><ByTime data={data} /></VStack>
          <Part title="모델별"><Models data={data} isNarrow={isNarrow} isTight={isTight} /></Part>
          {data.projects.length > 1 && <Part title="프로젝트별"><Projects data={data} isNarrow={isNarrow} /></Part>}
          {data.heaviest.length > 0 && <Part title="토큰을 많이 쓴 턴"><Heaviest data={data} isNarrow={isNarrow} /></Part>}
          <Explained data={data} />
        </VStack>
      ) : <EmptyState title="이 기간에 모델을 쓴 기록이 없습니다" description="기간을 늘리거나 다른 제품을 골라 보세요." />)}
    </StatsPage>
  );
}

const sum = (u: UsageSum) => tokens(u)?.total ?? null, cached = (u: UsageSum) => { const t = tokens(u); return t && t.total > 0 && t.cached > 0 ? `캐시 ${percent(t.cached, t.total)}` : null; };
const priced = (u: UsageSum) => u.cost_usd_micros === null ? "-" : dollars(u.cost_usd_micros), written = (v: number | null) => v === null ? "-" : count(v);

const compared = ({ before }: UsageStats) => before && versus(before.now, before.total);
function Total({ data }: { data: UsageStats }) {
  const { total, asked, days, models } = data, used = sum(total), change = compared(data);
  return (
    <MetadataList orientation="horizontal">
      <Fact label="토큰" main={used === null ? "받지 못함" : count(used)} more={[total.measured < total.completed && used !== null && "일부만", cached(total)].filter(Boolean).join(" · ")} />
      {change && <Fact label={days === 1 ? "어제 이맘때 대비" : `앞선 ${days}일 대비`} main={change} />}
      {data.limit != null && used !== null && <Fact label="하루 한도" main={percent(used, data.limit)} more={`${short(data.limit)} 중`} />}
      <Fact label="내 요청" main={`${count(asked)}회`} />
      <Fact label="모델 요청" main={`${count(total.requests)}회`} />
      {total.cost_usd_micros !== null && <Fact label="추정 비용" main={dollars(total.cost_usd_micros)} more={models.some((m) => m.client === "codex") && "Claude Code만"} />}
    </MetadataList>
  );
}

// 합계는 바로 위에 있으므로, 막대를 고르지 않았을 때는 무엇을 그렸는지만 적는다.
function ByTime({ data: { buckets, days } }: { data: UsageStats }) {
  const [at, setAt] = useState<number | null>(null), b = at === null ? undefined : buckets[at], used = b && sum(b), label = days === 1 ? "시간별 토큰" : "날짜별 토큰";
  return (
    <VStack gap={2}>
      <Text hasTabularNumbers aria-live="polite">{!b ? label : <>{days === 1 ? `${clock(b.from)}~${clock(b.to - 60_000)}` : weekday(b.from)}: <Text weight="semibold" hasTabularNumbers>{typeof used === "number" ? `토큰 ${count(used)}` : b.requests ? "토큰을 받지 못함" : "쓰지 않음"}</Text>{b.requests > 0 && [cached(b), `모델 요청 ${count(b.requests)}회`, b.cost_usd_micros !== null && dollars(b.cost_usd_micros)].filter(Boolean).map((v) => ` · ${v}`).join("")}</>}</Text>
      <Columns buckets={buckets.map((x) => ({ from: x.from, value: sum(x) ?? 0 }))} days={days} at={at} onAt={setAt} tone="model" write={short} label={label} />
    </VStack>
  );
}

type Row<T> = T & Record<string, unknown>;
const number = (v: string) => <Text hasTabularNumbers color={v === "-" ? "secondary" : "primary"}>{v}</Text>;
const total = <T extends UsageSum>(isNarrow: boolean): TableColumn<Row<T>> => ({ key: "tokens", header: "토큰", align: "end", width: pixel(isNarrow ? 116 : 128), renderCell: (r) => number(written(sum(r))) });
const cost = <T extends UsageSum>(isNarrow: boolean): TableColumn<Row<T>> => ({ key: "cost", header: "추정 비용", align: "end", width: pixel(isNarrow ? 92 : 104), renderCell: (r) => number(priced(r)) });
const requests = <T extends UsageSum>(): TableColumn<Row<T>> => ({ key: "requests", header: "모델 요청", align: "end", width: pixel(96), renderCell: (r) => number(count(r.requests)) });

function Models({ data, isNarrow, isTight }: { data: UsageStats; isNarrow: boolean; isTight: boolean }) {
  type M = Row<UsageStats["models"][number]>;
  const part = (key: "input_tokens" | "cache_read_tokens" | "cache_write_tokens" | "output_tokens", header: string): TableColumn<M> => ({ key, header, align: "end", width: pixel(116), renderCell: (m) => number(written(m[key])) });
  const columns: (TableColumn<M> | false)[] = [
    { key: "name", header: "모델", width: proportional(1, { minWidth: 128 }), renderCell: (m) => <VStack><Text weight="medium" maxLines={1}>{m.name ?? "이름을 모르는 모델"}</Text>{isNarrow && <Text type="supporting">{CLIENTS[m.client]}</Text>}</VStack> },
    !isNarrow && { key: "client", header: "제품", width: pixel(112), renderCell: (m) => <Text color="secondary">{CLIENTS[m.client]}</Text> },
    !isNarrow && requests(),
    !isTight && part("input_tokens", "입력"), !isTight && part("cache_read_tokens", "캐시 읽음"), !isTight && part("cache_write_tokens", "캐시 씀"), !isNarrow && part("output_tokens", "출력"),
    total(isNarrow), cost(isNarrow),
  ];
  return <Table<M> data={data.models as M[]} columns={columns.filter((c) => c !== false)} idKey={(m) => `${m.client}/${m.name ?? ""}`} density="compact" aria-label="모델별 사용량" />;
}

function Projects({ data, isNarrow }: { data: UsageStats; isNarrow: boolean }) {
  type P = Row<UsageStats["projects"][number]>;
  const columns: (TableColumn<P> | false)[] = [
    { key: "alias", header: "프로젝트", width: proportional(1, { minWidth: 112 }), renderCell: (p) => <Text weight="medium" maxLines={1}>{p.alias}</Text> },
    !isNarrow && { key: "asked", header: "내 요청", align: "end", width: pixel(88), renderCell: (p) => number(count(p.asked)) },
    !isNarrow && requests(), total(isNarrow), cost(isNarrow),
  ];
  return <Table<P> data={data.projects as P[]} columns={columns.filter((c) => c !== false)} idKey="id" density="compact" aria-label="프로젝트별 사용량" />;
}

function Heaviest({ data, isNarrow }: { data: UsageStats; isNarrow: boolean }) {
  type T = Row<UsageStats["heaviest"][number]>;
  const columns: (TableColumn<T> | false)[] = [
    { key: "turn", header: "턴", width: proportional(1, { minWidth: 144 }), renderCell: (t) => <VStack><Link href={href({ view: "sessions", session: t.session, turn: t.turn, call: null })} weight="medium" maxLines={1}>{place(t)}</Link>{isNarrow && <Text type="supporting" hasTabularNumbers>{when(t.started_at, data.now)}</Text>}</VStack> },
    !isNarrow && { key: "client", header: "제품", width: pixel(112), renderCell: (t) => <Text color="secondary">{CLIENTS[t.client]}</Text> },
    !isNarrow && { key: "started_at", header: "시작", width: pixel(152), renderCell: (t) => <Text hasTabularNumbers color="secondary">{when(t.started_at, data.now)}</Text> },
    !isNarrow && requests(), total(isNarrow), cost(isNarrow),
  ];
  return <Table<T> data={data.heaviest as T[]} columns={columns.filter((c) => c !== false)} idKey={(t) => `${t.session}/${t.turn}`} density="compact" hasHover aria-label="토큰을 많이 쓴 턴" />;
}

function Explained({ data }: { data: UsageStats }) {
  const { total: u, before, projects, days, gaps } = data, missing = u.completed - u.measured, then = days === 1 ? "어제" : `앞선 ${days}일`;
  return (
    <Notes>
      <Note>토큰은 입력, 캐시에서 읽은 것, 캐시에 쓴 것, 출력을 더한 값입니다. 대화를 이어 갈 때마다 앞의 내용을 캐시에서 다시 읽으므로 캐시가 대부분을 차지합니다.</Note>
      {u.cost_usd_micros !== null && <Note>추정 비용은 Claude Code가 요청마다 알려 준 값의 합입니다. 구독 요금제의 청구액이 아닙니다. Codex는 비용을 알려 주지 않아 비워 둡니다.</Note>}
      {missing > 0 && <Note>끝난 모델 요청 {count(u.completed)}건 중 {count(missing)}건은 토큰을 받지 못해, 토큰은 일부만 더한 값입니다.</Note>}
      {!compared(data) ? <Note>{then}의 기록이 없어 견주지 않았습니다.</Note> : before!.projects.length < projects.length && <Note>{then} 대비 값에는 그때 이미 기록하고 있던 프로젝트 {before!.projects.length}개만 넣었습니다.</Note>}
      <GapNote gaps={gaps} />
    </Notes>
  );
}
