// 연결 상태: 지금 기록되고 있는지, 두 제품의 신호가 언제 마지막으로 왔는지
import { Code } from "@astryxdesign/core/Code";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack } from "@astryxdesign/core/HStack";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Table, pixel, proportional, type TableColumn } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/VStack";
import type { ReactNode } from "react";
import type { Connection, Gap } from "../../src/api.ts";
import { useAnswer, useLink } from "./client.ts";
import { CLIENTS, count, notifyWhen, span, when } from "./format.ts";
import { Part } from "./parts.tsx";

type Client = Connection["clients"][number];
type Project = Connection["projects"][number] & Record<string, unknown>;

export function Status() {
  const { data } = useAnswer<Connection>("/v1/connection", { every: 2_000, poll: 15_000 }), isNarrow = useMediaQuery("(max-width: 860px)"), link = useLink();
  return (
    <Layout contentWidth={1120} content={
      <LayoutContent padding={isNarrow ? 3 : 5}>
        <title>연결 상태 · LoopScope</title>
        <VStack gap={6}>
          <Heading level={1}>연결 상태</Heading>
          {data && <>
            <Part title="수집기">
              <HStack gap={2} vAlign="center">{link.state === "lost" ? <><StatusDot variant="warning" label="" aria-hidden /><Text weight="semibold">응답하지 않습니다</Text></> : <><StatusDot variant="success" label="" aria-hidden /><Text weight="semibold">켜져 있습니다</Text></>}</HStack>
              <MetadataList orientation="horizontal"><MetadataListItem label="켠 시각">{when(data.collector.started_at, data.now)}</MetadataListItem><MetadataListItem label="지금 열려 있는 세션">{count(data.collector.sessions_open)}개</MetadataListItem><MetadataListItem label="버전">{data.collector.version}</MetadataListItem></MetadataList>
            </Part>
            <Part title="제품"><Products clients={data.clients} now={data.now} isNarrow={isNarrow} /></Part>
            <Part title="기록하는 프로젝트"><Projects projects={data.projects as Project[]} now={data.now} isNarrow={isNarrow} /></Part>
            <Part title="휴대폰 알림"><Notify data={data.notify} now={data.now} /></Part>
            <Part title="수집기가 꺼져 있던 구간"><Gaps gaps={data.gaps} now={data.now} /></Part>
            <Text type="supporting" as="p">신호가 오지 않으면 터미널에서 <Code>loopscope doctor</Code>를 실행해 보세요. 어디가 끊겼는지 알려 줍니다.</Text>
          </>}
        </VStack>
      </LayoutContent>} />
  );
}

function Products({ clients, now, isNarrow }: { clients: Client[]; now: number; isNarrow: boolean }) {
  const at = (v: number | null) => <Text hasTabularNumbers color={v === null ? "secondary" : "primary"}>{v === null ? "아직 없음" : when(v, now)}</Text>;
  const columns: (TableColumn<Client & Record<string, unknown>> | false)[] = [
    { key: "client", header: "제품", width: proportional(1, { minWidth: 96 }), renderCell: (c) => <Text weight="medium">{CLIENTS[c.client]}</Text> },
    { key: "connected", header: "연결", width: proportional(1, { minWidth: 96 }), renderCell: (c) => <HStack gap={2} vAlign="center"><StatusDot variant={c.connected ? "success" : "neutral"} label="" aria-hidden /><Text>{c.connected ? "연결됨" : "연결 안 됨"}</Text></HStack> },
    { key: "hook_at", header: isNarrow ? "마지막 신호" : "마지막 도구 신호", width: proportional(1, { minWidth: 112 }), renderCell: (c) => at(c.hook_at) },
    !isNarrow && { key: "otel_at", header: "마지막 시간·토큰 신호", width: proportional(1, { minWidth: 112 }), renderCell: (c) => at(c.otel_at) },
    !isNarrow && { key: "latest", header: "마지막으로 끝난 턴", width: proportional(1.4, { minWidth: 160 }), renderCell: (c) => <Text color={c.latest ? "primary" : "secondary"}>{!c.latest ? "아직 없음" : c.latest.otel ? "시간과 토큰까지 받음" : "시간과 토큰을 받지 못함"}</Text> },
  ];
  // 신호가 오지 않는 까닭은 정해져 있으므로, 다음에 할 일을 바로 적는다.
  const todo = (c: Client): ReactNode => !c.connected ? <>{CLIENTS[c.client]}를 기록하려면 터미널에서 <Code>loopscope connect {c.client}</Code>를 실행하세요.</>
    : c.hook_at === null ? <>{CLIENTS[c.client]}는 연결했지만 아직 신호가 없습니다. 새 대화에서 도구를 한 번 실행해 주세요.</>
    : c.latest && !c.latest.otel ? <>{CLIENTS[c.client]}의 마지막 턴에서 시간과 토큰을 받지 못했습니다. 연결하기 전에 열어 둔 창이라면 다시 열어 주세요.</> : null;
  return <VStack gap={2}><Table data={clients as (Client & Record<string, unknown>)[]} columns={columns.filter((c) => c !== false)} idKey="client" density="compact" aria-label="제품별 신호" />{clients.map((c) => { const text = todo(c); return text && <Text key={c.client} type="supporting" as="p">{text}</Text>; })}</VStack>;
}

function Projects({ projects, now, isNarrow }: { projects: Project[]; now: number; isNarrow: boolean }) {
  const number = (v: number) => <Text hasTabularNumbers>{count(v)}</Text>;
  const columns: (TableColumn<Project> | false)[] = [
    { key: "alias", header: "프로젝트", width: proportional(2, { minWidth: 112 }), renderCell: (p) => <Text weight="medium" maxLines={1}>{p.alias}</Text> },
    { key: "recording", header: "상태", width: pixel(112), renderCell: (p) => <HStack gap={2} vAlign="center"><StatusDot variant={p.recording ? "success" : "neutral"} label="" aria-hidden /><Text>{p.recording ? "기록 중" : "멈춤"}</Text></HStack> },
    { key: "sessions", header: "오늘 세션", align: "end", width: pixel(isNarrow ? 92 : 96), renderCell: (p) => number(p.sessions) },
    !isNarrow && { key: "calls", header: "오늘 도구", align: "end", width: pixel(96), renderCell: (p) => number(p.calls) },
    !isNarrow && { key: "errors", header: "오늘 실패", align: "end", width: pixel(96), renderCell: (p) => number(p.errors) },
    !isNarrow && { key: "retention_days", header: "보존 기간", align: "end", width: pixel(104), renderCell: (p) => <Text hasTabularNumbers>{p.retention_days}일</Text> },
    !isNarrow && { key: "last_at", header: "마지막 기록", align: "end", width: pixel(152), renderCell: (p) => <Text hasTabularNumbers color={p.last_at === null ? "secondary" : "primary"}>{p.last_at === null ? "아직 없음" : when(p.last_at, now)}</Text> },
  ];
  return projects.length ? <Table<Project> data={projects} columns={columns.filter((c) => c !== false)} idKey="id" density="compact" aria-label="기록하는 프로젝트" /> : <Text color="secondary">허용한 프로젝트가 없습니다. 기록할 폴더의 터미널에서 <Code>loopscope on</Code>을 실행하세요.</Text>;
}

function Notify({ data, now }: { data: Connection["notify"]; now: number }) {
  if (!data?.on) return <Text color="secondary">꺼져 있습니다. EchoLoop을 쓰고 있다면 터미널에서 <Code>loopscope alert on</Code>을 실행해 켤 수 있습니다.</Text>;
  const { sent_at, failed_at } = data, isFailed = failed_at !== null && failed_at > (sent_at ?? 0);
  return (
    <>
      <HStack gap={2} vAlign="center"><StatusDot variant={isFailed ? "warning" : "success"} label="" aria-hidden /><Text weight="semibold">{isFailed ? "마지막 알림을 보내지 못했습니다" : "켜져 있습니다"}</Text></HStack>
      <MetadataList orientation="horizontal"><MetadataListItem label={isFailed ? "보내지 못한 시각" : "마지막으로 보낸 시각"}>{isFailed ? when(failed_at, now) : sent_at === null ? "아직 없음" : when(sent_at, now)}</MetadataListItem><MetadataListItem label="보내는 때">{notifyWhen(data).join(", ")}</MetadataListItem></MetadataList>
      {isFailed && <Text type="supporting" as="p">터미널에서 <Code>loopscope alert test</Code>를 실행하면 EchoLoop으로 보낼 수 있는지 확인합니다.</Text>}
    </>
  );
}

function Gaps({ gaps, now }: { gaps: Gap[]; now: number }) {
  if (!gaps.length) return <Text color="secondary">없습니다.</Text>;
  const rows = gaps.map((g, i) => ({ id: String(i), ...g })), columns: TableColumn<(typeof rows)[number]>[] = [
    { key: "started_at", header: "언제부터", width: proportional(1), renderCell: (g) => <Text hasTabularNumbers>{when(g.started_at, now)}</Text> },
    { key: "length", header: "꺼져 있던 시간", align: "end", width: pixel(128), renderCell: (g) => <Text hasTabularNumbers>{g.ended_at > g.started_at ? span(g.ended_at - g.started_at) : "-"}</Text> },
    { key: "dropped", header: "잃은 기록", align: "end", width: pixel(128), renderCell: (g) => <Text hasTabularNumbers>{count(g.dropped)}건</Text> },
  ];
  return <VStack gap={2}><Table data={rows} columns={columns} idKey="id" density="compact" aria-label="수집기가 꺼져 있던 구간" /><Text type="supporting" as="p">꺼져 있던 동안의 도구 기록은 다시 켰을 때 채워지지만, 시간과 토큰은 채워지지 않습니다.</Text></VStack>;
}
