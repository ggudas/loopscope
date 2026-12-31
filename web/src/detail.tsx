// 고른 기록 하나: 언제부터 언제까지였는지, 결과를 무엇으로 알았는지, 무엇은 저장하지 않았는지
import { Code } from "@astryxdesign/core/Code";
import { Heading } from "@astryxdesign/core/Heading";
import { HStack } from "@astryxdesign/core/HStack";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { StackItem } from "@astryxdesign/core/Stack";
import { Table, pixel, proportional } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { VStack } from "@astryxdesign/core/VStack";
import type { ReactNode } from "react";
import type { Call, StepItem } from "../../src/api.ts";
import { callLength, waited } from "../../src/measure.ts";
import { approval, callName, clockSeconds, command, count, dollars, errorType, evidence, mark, outcome, purpose, span } from "./format.ts";
import { toneOf } from "./marks.tsx";
import { styles } from "./parts.tsx";

const COLOR = { model: "purple", success: "teal", error: "red", neutral: "gray", hollow: "gray" } as const;

export function Detail({ call: c, origin, now, onClose }: { call: Call; origin: number; now: number; onClose: () => void }) {
  const running = c.outcome === "running", end = c.ended_at ?? (running ? now : null), ms = callLength(c, now), wait = waited(c), tool = c.type === "tool";
  const facts: [string, ReactNode][] = [];
  const add = (label: string, value: ReactNode, show: unknown = value) => { if (show !== null && show !== undefined && show !== false && show !== "") facts.push([label, value]); };

  add("구간", c.started_at === null && end === null ? "확인하지 못함" : <>{c.started_at === null ? "시작 미확인" : mark(c.started_at - origin)} ~ {running ? "지금" : end === null ? "끝 미확인" : mark(end - origin)}</>);
  add("시각", [c.started_at, c.ended_at].filter((v) => v !== null).map(clockSeconds).join(" ~ "));
  add("걸린 시간", ms === null ? null : c.background ? `${span(ms)} (백그라운드)` : span(ms));
  add("시간의 출처", c.time_source === "otel" ? "제품이 잰 실행 시간" : c.time_source === "hook" ? (tool ? "시작과 종료 신호가 온 시각. 승인을 기다린 시간이 섞였을 수 있음" : "시작과 종료 신호가 온 시각") : null);
  add("오류", errorType(c.error_type), c.error_type);
  add("종료 코드", c.exit_code); add("상태 코드", c.status_code);
  add("결과의 근거", running ? null : <>{c.outcome === "background" ? "백그라운드로 띄웠다는 신호. 끝났다는 알림은 아직 없음" : evidence(c.evidence)}{c.conflict && ". 다른 신호는 결과가 반대로 왔음"}</>);
  add("명령 종류", c.command && command(c.command));
  add("같은 입력", c.repeat !== null && c.repeat > 1 ? `이 세션에서 ${c.repeat}번째` : null);
  add("승인", approval(c)); add("승인을 기다린 시간", wait && span(wait[1] - wait[0]));
  add("실행한 곳", c.agent ? "하위 에이전트" : null);
  if (!tool) {
    add("용도", purpose(c.purpose)); add("첫 응답까지", c.ttft_ms === null ? null : span(c.ttft_ms)); add("시도", c.attempt !== null && c.attempt > 1 ? `${c.attempt}번째` : null);
    add("입력 토큰", c.input_tokens === null ? null : count(c.input_tokens)); add("캐시에서 읽음", c.cache_read_tokens === null ? null : count(c.cache_read_tokens)); add("캐시에 씀", c.cache_write_tokens ? count(c.cache_write_tokens) : null);
    add("출력 토큰", c.output_tokens === null ? null : c.reasoning_tokens ? `${count(c.output_tokens)} (추론 ${count(c.reasoning_tokens)})` : count(c.output_tokens)); add("추정 비용", c.cost_usd_micros === null ? null : dollars(c.cost_usd_micros));
    if (!running && c.outcome === "success" && c.input_tokens === null) add("토큰", "받지 못함");
  }
  return (
    <VStack gap={4}>
      <HStack gap={2} vAlign="start">
        <StackItem size="fill"><VStack gap={1} hAlign="start"><Heading level={2} maxLines={2}>{callName(c)}</Heading>{c.name && c.name !== callName(c) && <Code color="secondary">{c.name}</Code>}</VStack></StackItem>
        <IconButton label="닫기" tooltip="닫기 (Esc)" variant="ghost" size="sm" icon={<Icon icon="close" />} onClick={onClose} />
      </HStack>
      <HStack gap={2} vAlign="center"><Token label={outcome(c.outcome)} color={COLOR[toneOf(c)]} />{ms !== null && <Text type="large" hasTabularNumbers>{span(ms)}</Text>}</HStack>
      <MetadataList label={{ position: "start", width: 116 }}>{facts.map(([label, value]) => <MetadataListItem key={label} label={label}><Text hasTabularNumbers>{value}</Text></MetadataListItem>)}</MetadataList>
      {c.steps && <Steps list={c.steps} more={c.more_steps ?? 0} />}
      <Text type="supporting" as="p">{!tool ? "프롬프트와 답변은 저장하지 않습니다." : c.outcome === "error" ? "오류 원문과 입력 내용은 저장하지 않아서, 실패한 까닭은 여기서 알 수 없습니다." : "명령어, 입력 내용, 결과는 저장하지 않습니다."}</Text>
    </VStack>
  );
}

// 이 호출을 받은 서버 안에서 있었던 일. 안쪽 단계는 바깥 단계 바로 아래에 들여 쓴다.
function Steps({ list, more }: { list: StepItem[]; more: number }) {
  const inside = Map.groupBy(list, (s) => list.some((x) => x.id === s.under) ? s.under : null), rows: (StepItem & { depth: number } & Record<string, unknown>)[] = [];
  const add = (under: string | null, depth: number) => { for (const s of inside.get(under) ?? []) { rows.push({ ...s, depth }); add(s.id, depth + 1); } };
  add(null, 0);
  return (
    <VStack gap={2} as="section">
      <Heading level={3}>내부 단계</Heading>
      <Table data={rows} idKey="id" density="compact" aria-label="내부 단계" columns={[
        { key: "name", header: "단계", width: proportional(1, { minWidth: 120 }), renderCell: (s) => <VStack><Text maxLines={1} weight={s.depth ? "normal" : "medium"}>{"\u2003".repeat(Math.min(s.depth, 4))}{s.name}</Text>{s.outcome === "error" && <Text type="supporting" color="inherit" xstyle={styles.failed} maxLines={1}>{"\u2003".repeat(Math.min(s.depth, 4))}실패{s.error_type && ` · ${s.error_type}`}</Text>}</VStack> },
        { key: "duration_ms", header: "걸린 시간", align: "end", width: pixel(104), renderCell: (s) => <Text hasTabularNumbers>{span(s.duration_ms)}</Text> },
      ]} />
      {more > 0 && <Text type="supporting">단계가 많아서 실패한 것과 오래 걸린 것만 보여 줍니다. 그 밖에 {count(more)}개가 더 있었습니다.</Text>}
    </VStack>
  );
}
