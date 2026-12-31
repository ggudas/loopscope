// 세션 화면: 왼쪽에서 세션을 고르고, 가운데에서 턴 하나를 시간축으로 읽는다. 기록 하나를 고르면 오른쪽에 근거가 나온다.
import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { useListFocus, useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack } from "@astryxdesign/core/HStack";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Layout, LayoutContent, LayoutPanel } from "@astryxdesign/core/Layout";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList } from "@astryxdesign/core/MetadataList";
import { ResizeHandle, useResizable } from "@astryxdesign/core/Resizable";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { colorVars } from "@astryxdesign/core/theme/tokens.stylex";
import { Token } from "@astryxdesign/core/Token";
import { VStack } from "@astryxdesign/core/VStack";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Call, SessionDetail, SessionItem, SessionPage, Show, TurnDetail, TurnHead, UsageSum } from "../../src/api.ts";
import type { Client } from "../../src/events.ts";
import { tokens, turnLength, waited } from "../../src/measure.ts";
import { percent, windowAxis } from "./axis.ts";
import { about, useAnswer, useNow, type Answer } from "./client.ts";
import { Detail } from "./detail.tsx";
import { CLIENTS, brief, command, count, dollars, finding, outcome, span, surface, toolName, trigger, turnLabel, turnOutcome, turnStart, when } from "./format.ts";
import { Hatch, Strip, Swatch } from "./marks.tsx";
import { Fact, Note, Notes } from "./parts.tsx";
import { go, href, parse, type Route } from "./route.ts";
import { Timeline } from "./timeline.tsx";

type At = Extract<Route, { view: "sessions" }>;
const PAGE = 100, MOST = 150, STEP = 40; // 한 번에 보는 호출 수, 따라갈 때 쌓아 두는 최대 수, 세션 목록을 늘리는 단위

const styles = stylex.create({
  failed: { color: colorVars["--color-text-error"] },
  dim: { opacity: 0.55 },
  fill: { minWidth: 0 },
  nowrap: { whiteSpace: "nowrap" },
});

// ── 세션 목록 ──
interface Filter { search: string; client: Client | "all"; limit: number }
let remembered: Filter = { search: "", client: "all", limit: STEP }; // 다른 화면에 다녀와도 찾던 조건을 지킨다

export function Sessions({ route }: { route: At }) {
  const [filter, setFilter] = useState(remembered), [isListOpen, setListOpen] = useState(false);
  useEffect(() => { remembered = filter; }, [filter]);
  const isNarrow = useMediaQuery("(max-width: 860px)"), isRoomy = useMediaQuery("(min-width: 1240px)"), panel = useResizable({ defaultSize: 304, minSize: 248, maxSize: 460 });
  const q = new URLSearchParams({ limit: String(filter.limit) }); if (filter.search.trim()) q.set("q", filter.search.trim()); if (filter.client !== "all") q.set("client", filter.client);
  const sessions = useAnswer<SessionPage>(`/v1/sessions?${q}`), items = sessions.data?.items, newest = (items?.find((s) => s.latest) ?? items?.[0])?.id, isFiltered = filter.search.trim() !== "" || filter.client !== "all";
  useEffect(() => { const at = parse(window.location.hash); if (!route.session && newest && !isFiltered && at.view === "sessions" && !at.session) go({ ...route, session: newest }, true); }, [route, newest, isFiltered]);
  const list = <SessionList answer={sessions} filter={filter} onFilter={setFilter} chosen={route.session} />;

  if (items && !items.length && !isFiltered && !route.session) return <Layout content={<LayoutContent><EmptyState headingLevel={1} title="아직 기록이 없습니다" description="Codex나 Claude Code에서 새 대화를 열고 도구를 한 번 실행해 주세요. 끝나면 여기에 바로 나타납니다." actions={<Button label="연결 상태 보기" href="#/status" />} /></LayoutContent>} />;
  return (
    <>
      <Hatch />
      <Layout
        start={isNarrow ? undefined : <><LayoutPanel resizable={panel} padding={4} role="navigation" label="세션 목록">{list}</LayoutPanel><ResizeHandle resizable={panel} hasDivider isAlwaysVisible={false} label="세션 목록의 폭" /></>}
        content={<TurnView route={route} isNarrow={isNarrow} isRoomy={isRoomy} opener={isNarrow ? <Button label="세션 고르기" variant="secondary" icon={<Icon icon="menu" />} onClick={() => setListOpen(true)} /> : null} />}
      />
      {isNarrow && <BottomSheet isOpen={isListOpen} onOpenChange={setListOpen} label="세션 고르기" height="tall"><VStack onClick={(e) => { if ((e.target as Element).closest("a[href]")) setListOpen(false); }}>{list}</VStack></BottomSheet>}
    </>
  );
}

function SessionList({ answer, filter, onFilter, chosen }: { answer: Answer<SessionPage>; filter: Filter; onFilter: (f: Filter) => void; chosen: string | null }) {
  const items = answer.data?.items ?? [], now = answer.data?.now ?? 0, isRunning = items.some((s) => s.latest?.outcome === "running"), clock = useNow(isRunning, 1000);
  const focus = useListFocus({ itemSelector: "a[href]", wrap: false, hasRovingTabIndex: true }); // 세션이 많아도 Tab 한 번에 지나가고, 안에서는 화살표 키로 옮긴다
  return (
    <VStack gap={3}>
        <Heading level={2}>최근 세션</Heading>
        <TextInput label="세션 찾기" isLabelHidden type="search" placeholder="프로젝트 또는 세션 번호" startIcon="search" hasClear width="100%" value={filter.search} onChange={(search) => onFilter({ ...filter, search, limit: STEP })} />
        <SegmentedControl label="제품" size="sm" value={filter.client} onChange={(client) => onFilter({ ...filter, client: client as Filter["client"], limit: STEP })}>
          <SegmentedControlItem value="all" label="전체" /><SegmentedControlItem value="codex" label="Codex" /><SegmentedControlItem value="claude" label="Claude Code" />
        </SegmentedControl>
      {answer.data && !items.length && <EmptyState isCompact title="맞는 세션이 없습니다" description="프로젝트 별칭이나 S-42 같은 번호로 찾을 수 있습니다." />}
      <VStack ref={focus.listRef} onKeyDown={focus.handleKeyDown} onFocus={focus.handleFocus}><List density="compact" edge="outset">{items.map((s) => <SessionRow key={s.id} session={s} now={s.latest?.outcome === "running" ? clock : now} isChosen={s.id === chosen} />)}</List></VStack>
      {answer.data?.next && <Button label="더 보기" variant="ghost" size="sm" width="100%" isDisabled={filter.limit >= 200} {...(filter.limit >= 200 && { tooltip: "더 오래된 세션은 번호로 찾아 주세요." })} onClick={() => onFilter({ ...filter, limit: Math.min(200, filter.limit + STEP) })} />}
    </VStack>
  );
}

// 둘째 줄은 눌렀을 때 열리는 마지막 턴의 이야기다. 실패가 앞선 턴에만 있으면 그렇게 적는다.
function SessionRow({ session: s, now, isChosen }: { session: SessionItem; now: number; isChosen: boolean }) {
  const t = s.latest, running = t?.outcome === "running", bad = (v: string) => <Text type="supporting" color="inherit" weight="medium" textWrap="nowrap" xstyle={styles.failed}>{v}</Text>;
  const state = running ? <HStack gap={1.5} vAlign="center"><StatusDot variant="accent" label="" aria-hidden isPulsing /><Text type="supporting" color="primary">진행 중</Text></HStack>
    : t?.outcome === "error" ? bad(turnOutcome(t.outcome))
    : t && t.tool_errors > 0 ? bad(`실패 ${count(t.tool_errors)}회`)
    : t && t.outcome !== "completed" ? <Text type="supporting" textWrap="nowrap">{turnOutcome(t.outcome)}</Text>
    : s.tool_errors > 0 ? <Text type="supporting" textWrap="nowrap">이전 실패 {count(s.tool_errors)}회</Text> : null;
  return (
    <ListItem href={href({ view: "sessions", session: s.id, turn: "latest", call: null })} isSelected={isChosen}
      label={<HStack gap={2} hAlign="between" vAlign="center"><HStack gap={1.5} vAlign="center" xstyle={styles.fill}><Text weight="semibold" maxLines={1}>{s.alias}</Text><Text type="supporting" hasTabularNumbers textWrap="nowrap">S-{s.number}</Text></HStack><Text type="supporting" hasTabularNumbers textWrap="nowrap">{brief(s.last_at, now)}</Text></HStack>}
      description={<HStack gap={2} hAlign="between" vAlign="center"><Text type="supporting" hasTabularNumbers maxLines={1}>{CLIENTS[s.client]}{t && ` · 턴 ${t.number} · ${span(turnLength(t, now))}`}</Text>{state}</HStack>} />
  );
}

// ── 턴 하나 ──
// 창: 호출이 많은 턴에서 지금 불러온 부분. tail이면 새 호출을 따라간다. 진행 중인 턴에서는 앞줄이 하나씩 사라지지 않도록 처음 위치를 고정하고, 너무 길어지면 한꺼번에 줄인다.
interface Frame { key: string; tail: boolean; from: number | null; around: string | null }

function useTurn(route: At, show: Show) {
  const key = `${route.session}/${route.turn}/${show}`, [saved, setSaved] = useState<Frame>({ key: "", tail: true, from: null, around: null });
  const frame = saved.key === key ? saved : { key, tail: true, from: null, around: null }, q = new URLSearchParams();
  if (show !== "all") q.set("show", show);
  if (frame.around) { q.set("around", frame.around); q.set("limit", String(PAGE)); } else if (frame.from !== null) { q.set("offset", String(frame.from)); q.set("limit", String(frame.tail ? 2 * MOST : PAGE)); } else q.set("limit", String(PAGE));
  const path = route.session && `/v1/sessions/${route.session}/turns/${route.turn}?${q}`;
  const answer = useAnswer<TurnDetail>(path, { concerns: about(route.session) }), data = answer.data, isCurrent = answer.path === path;
  useEffect(() => {
    if (!data || !isCurrent) return;
    if (route.call && frame.around !== route.call && !data.calls.some((c) => c.id === route.call)) setSaved({ key, tail: false, from: null, around: route.call }); // 고른 호출이 있는 곳으로 간다
    else if (frame.tail && (frame.from === null ? data.turn.outcome === "running" : data.total - frame.from > MOST)) setSaved({ key, tail: true, from: Math.max(0, data.total - PAGE), around: null });
  }, [data, isCurrent, route.call, key, frame.tail, frame.from, frame.around]);
  const move = (offset: number) => setSaved(data && offset + PAGE >= data.total ? { key, tail: true, from: null, around: null } : { key, tail: false, from: Math.max(0, offset), around: null });
  return { answer, move };
}

function TurnView({ route, isNarrow, isRoomy, opener }: { route: At; isNarrow: boolean; isRoomy: boolean; opener: React.ReactNode }) {
  const [show, setShow] = useState<Show>("all"), { answer, move } = useTurn(route, show), data = answer.data;
  const detail = useAnswer<SessionDetail>(route.session && `/v1/sessions/${route.session}`, { concerns: about(route.session) }), turns = detail.data?.session.id === route.session ? detail.data?.turns ?? [] : [];
  const running = data?.turn.outcome === "running" || data?.calls.some((c) => c.outcome === "running") === true, tick = useNow(running), now = running ? Math.max(tick, data?.now ?? 0) : data?.now ?? 0;
  const content = useRef<HTMLDivElement>(null), call = data?.calls.find((c) => c.id === route.call) ?? null;

  const hrefOf = useCallback((id: string) => href({ ...route, call: id }), [route]), choose = useCallback((id: string | null) => go({ ...route, call: id }, true), [route]);
  // 초점을 받은 줄은 골라진다. 화면이 늦게 그려지는 사이에 다른 호출을 골랐으면 앞의 줄로 초점을 옮기지 않는다.
  const reveal = (id: string) => requestAnimationFrame(() => { const at = parse(window.location.hash); if (at.view !== "sessions" || (at.call !== null && at.call !== id)) return; const el = content.current?.querySelector<HTMLElement>(`a[data-call="${CSS.escape(id)}"]`); el?.focus({ preventScroll: true }); el?.closest("tr")?.scrollIntoView({ block: "nearest" }); });
  const close = () => { const id = route.call; choose(null); if (id) reveal(id); };
  const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented && route.call && isRoomy) close(); };

  // 다른 곳에서 고른 호출로 왔을 때는 그 줄이 보이게 한다. 같은 호출이면 새 기록이 와도 다시 움직이지 않는다.
  const shown = useRef<string | null>(null);
  useEffect(() => { if (!call) { if (!route.call) shown.current = null; return; } if (shown.current === call.id) return; shown.current = call.id; content.current?.querySelector(`a[data-call="${CSS.escape(call.id)}"]`)?.closest("tr")?.scrollIntoView({ block: "nearest" }); }, [call, route.call]);
  useKeepPlace(content, data);

  if (answer.state === "missing" || (route.session && detail.state === "missing")) return <LayoutContent><EmptyState headingLevel={1} title="이 기록은 볼 수 없습니다" description="보존 기간이 지나 지워졌거나, 아직 턴이 없는 세션입니다." actions={<HStack gap={2}>{opener}<Button label="최근 세션 보기" variant="secondary" href="#/sessions" /></HStack>} /></LayoutContent>;
  if (!data) return <LayoutContent>{opener}</LayoutContent>;

  const latest = turns.findLast((t) => t.agent === null), stale = answer.path !== null && data.session.id !== route.session;
  const body = <Detail call={call!} origin={data.turn.started_at} now={now} onClose={close} />;
  const turn = (t: TurnHead) => go({ ...route, turn: t.id === latest?.id ? "latest" : t.id, call: null });
  return (
    <Layout
      content={
        <LayoutContent padding={isNarrow ? 3 : 5} ref={content}>
          <title>{`${data.session.alias} S-${data.session.number} · LoopScope`}</title>
          <VStack gap={4} onKeyDown={onKeyDown} xstyle={stale && styles.dim}>
            {opener}
            <Head data={data} turns={turns} now={now} onTurn={turn} />
            <Summary data={data} now={now} session={turns.length > 1 ? detail.data!.usage : null} />
            <Answers data={data} hrefOf={hrefOf} />
            <Findings data={data} now={now} hrefOf={hrefOf} />
            <Tools data={data} show={show} now={now} chosen={route.call} onShow={(s) => { setShow(s); if (route.call) choose(null); }} onFailure={(id) => { choose(id); reveal(id); }} onMove={(offset) => { if (route.call) choose(null); move(offset); }} isNarrow={isNarrow} />
            {data.calls.length ? <Timeline data={data} now={now} chosen={route.call} hrefOf={hrefOf} onChoose={choose} isNarrow={isNarrow} /> : <EmptyState isCompact title={show === "errors" ? "실패한 기록이 없습니다" : "아직 도구나 모델을 쓰지 않았습니다"} />}
            <Unknowns data={data} />
          </VStack>
          {!isRoomy && <BottomSheet isOpen={call !== null} onOpenChange={(open) => { if (!open) close(); }} label="고른 기록" height="hug">{call && body}</BottomSheet>}
        </LayoutContent>
      }
      end={isRoomy && call ? <LayoutPanel width={348} padding={5} hasDivider role="complementary" label="고른 기록">{body}</LayoutPanel> : undefined}
    />
  );
}

// 새 줄이 끼어들어도 보던 줄이 화면에서 움직이지 않게 한다. 맨 아래를 보고 있었으면 새 줄을 따라간다.
function useKeepPlace(box: React.RefObject<HTMLDivElement | null>, data: TurnDetail | null) {
  const place = useRef<{ turn: string; id: string; top: number; bottom: boolean } | null>(null);
  useLayoutEffect(() => {
    const el = box.current, was = place.current;
    if (!el || !data) return;
    if (was && was.turn !== data.turn.id) el.scrollTop = 0; // 다른 턴은 위에서부터 본다
    else if (was) {
      if (was.bottom && data.turn.outcome === "running") el.scrollTop = el.scrollHeight;
      else { const row = el.querySelector(`a[data-call="${CSS.escape(was.id)}"]`)?.closest("tr"); if (row) { const moved = row.getBoundingClientRect().top - was.top; if (Math.abs(moved) > 1) el.scrollTop += moved; } }
    }
    const note = () => {
      const top = el.getBoundingClientRect().top + 60, link = [...el.querySelectorAll<HTMLElement>("a[data-call]")].find((a) => a.closest("tr")!.getBoundingClientRect().top >= top);
      place.current = { turn: data.turn.id, id: link?.dataset.call ?? "", top: link?.closest("tr")?.getBoundingClientRect().top ?? 0, bottom: el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 40 };
    };
    note(); el.addEventListener("scroll", note, { passive: true });
    return () => el.removeEventListener("scroll", note);
  }, [box, data]);
}

const STATE = { running: "purple", completed: "teal", error: "red", interrupted: "orange", unclosed: "gray" } as const;
function Head({ data: { session: s, turn: t }, turns, now, onTurn }: { data: TurnDetail; turns: TurnHead[]; now: number; onTurn: (t: TurnHead) => void }) {
  const i = turns.findIndex((x) => x.id === t.id), facts = [`${CLIENTS[s.client]}${s.version ? ` ${s.version}` : ""}`, surface(s.surface), turnStart(t, now), trigger(t.trigger)].filter(Boolean);
  const options = turns.toReversed().map((x) => ({ value: x.id, label: turnLabel(x), description: [when(x.started_at, now), span(turnLength(x, now)), x.tool_errors > 0 && `실패 ${x.tool_errors}회`, x.outcome !== "completed" && turnOutcome(x.outcome)].filter(Boolean).join(" · ") }));
  return (
    <HStack gap={3} hAlign="between" vAlign="start" wrap="wrap">
      <VStack gap={1}>
        <HStack gap={2} vAlign="center"><Heading level={1} maxLines={1}>{s.alias}</Heading><Text type="large" color="secondary" hasTabularNumbers>S-{s.number}</Text><Token label={turnOutcome(t.outcome)} color={STATE[t.outcome as keyof typeof STATE] ?? "gray"} /></HStack>
        <Text type="supporting" hasTabularNumbers>{facts.join(" · ")}</Text>
      </VStack>
      <HStack gap={1} vAlign="center">
        <IconButton label="이전 턴" tooltip="이전 턴" variant="ghost" icon={<Icon icon="chevronLeft" />} isDisabled={i <= 0} onClick={() => onTurn(turns[i - 1]!)} />
        <Selector label="턴 고르기" isLabelHidden variant="secondary" placement="below" options={options.length ? options : [{ value: t.id, label: turnLabel(t), description: "" }]} value={t.id} onChange={(id) => { const next = turns.find((x) => x.id === id); if (next) onTurn(next); }} />
        <IconButton label="다음 턴" tooltip="다음 턴" variant="ghost" icon={<Icon icon="chevronRight" />} isDisabled={i < 0 || i >= turns.length - 1} onClick={() => onTurn(turns[i + 1]!)} />
      </HStack>
    </HStack>
  );
}

// session: 턴이 여럿일 때 세션 전체의 사용량
function Summary({ data: { turn: t, time, count: n, unknown }, now, session }: { data: TurnDetail; now: number; session: UsageSum | null }) {
  const used = tokens(t), failed = n.errors - t.tool_errors, whole = session && tokens(session);
  return (
    <MetadataList orientation="horizontal">
      <Fact label="턴 시간" main={span(turnLength(t, now))} />
      <Fact label="도구" main={`${count(n.tools)}회`} more={n.tools > 0 && span(time.tools)} />
      <Fact label="도구 실패" main={`${count(t.tool_errors)}회`} more={t.tool_errors > 0 && span(time.errors)} isBad={t.tool_errors > 0} />
      <Fact label="모델 요청" main={`${count(n.models)}회`} more={n.models > 0 && [span(time.models), failed > 0 && `실패 ${count(failed)}회`].filter(Boolean).join(" · ")} />
      <Fact label="토큰" main={used ? count(used.total) : "받지 못함"} more={used && [unknown.usage > 0 && "일부만", used.cached > 0 && `캐시 ${count(used.cached)}`].filter(Boolean).join(" · ")} />
      {t.cost_usd_micros !== null && <Fact label="추정 비용" main={dollars(t.cost_usd_micros)} />}
      {whole && <Fact label="세션 전체 토큰" main={count(whole.total)} more={session.cost_usd_micros !== null && dollars(session.cost_usd_micros)} />}
    </MetadataList>
  );
}

// 첫 질문의 답: 어떤 도구가 몇 번 실패했고, 마지막에는 어떻게 됐나
function Answers({ data: { failed_tools: list }, hrefOf }: { data: TurnDetail; hrefOf: (id: string) => string }) {
  if (!list.length) return null;
  return (
    <VStack gap={1.5}>
      {list.slice(0, 3).map((f) => (
        <HStack key={`${f.name}/${f.command}`} gap={2} vAlign="center">
          <Icon icon="error" size="sm" color="error" />
          <Text xstyle={styles.fill}><Text weight="semibold">{toolName(f.name)}{f.command && ` ${command(f.command)}`}</Text> {count(f.calls)}회 중 {count(f.errors)}회 실패{f.error_ms !== null && ` (${span(f.error_ms)})`}. <Link href={hrefOf(f.last.id)}>{f.last.outcome === "running" ? "지금 다시 실행 중" : f.last.outcome === "success" ? "마지막은 성공" : f.last.outcome === "error" ? "마지막도 실패" : `마지막은 ${outcome(f.last.outcome)}`}</Link></Text>
        </HStack>
      ))}
      {list.length > 3 && <Text type="supporting">그 밖에 도구 {list.length - 3}개가 실패했습니다.</Text>}
    </VStack>
  );
}

// 이 턴에서 규칙에 걸린 것. 위에 이미 적은 것은 되풀이하지 않는다: 턴 시간, 그리고 부를 때마다 실패한 도구
function Findings({ data: { alerts, failed_tools: failed }, now, hrefOf }: { data: TurnDetail; now: number; hrefOf: (id: string) => string }) {
  const told = failed.slice(0, 3).filter((f) => f.calls === f.errors), list = alerts.filter((a) => a.rule !== "long_turn" && !(a.rule === "failing" && told.some((f) => f.errors === a.count && f.last.id === a.call)));
  if (!list.length) return null;
  return (
    <VStack gap={1.5}>
      {list.slice(0, 3).map((a) => { const { title, what, how } = finding(a, now); return (
        <HStack key={`${a.rule}/${a.name}/${a.command}`} gap={2} vAlign="center">
          <Icon icon="warning" size="sm" color="warning" />
          <Text hasTabularNumbers xstyle={styles.fill}><Text weight="semibold">{title}</Text> {[what, how].filter(Boolean).join(" ")}{a.call && <>. <Link href={hrefOf(a.call)}>{a.ended_at === null ? "지금 호출 보기" : a.count === null ? "그 호출 보기" : "마지막 호출 보기"}</Link></>}</Text>
        </HStack>); })}
      {list.length > 3 && <Text type="supporting">그 밖에 {list.length - 3}건이 더 걸렸습니다. <Link href="#/alerts">이상 징후</Link>에서 볼 수 있습니다.</Text>}
    </VStack>
  );
}

function Tools({ data, show, now, chosen, onShow, onFailure, onMove, isNarrow }: { data: TurnDetail; show: Show; now: number; chosen: string | null; onShow: (s: Show) => void; onFailure: (id: string) => void; onMove: (offset: number) => void; isNarrow: boolean }) {
  const { count: n, failures: f, offset, total, calls, range } = data, end = offset + calls.length, whole = offset === 0 && end >= total;
  const at = f.findIndex((x) => x.id === chosen), pinned = calls.findIndex((c) => c.id === chosen) + offset; // 고른 것이 실패가 아니면 그 앞뒤의 실패로 간다
  const before = chosen === null ? null : at >= 0 ? f[at - 1] : f.findLast((x) => x.offset < pinned), after = chosen === null ? f[0] : at >= 0 ? f[at + 1] : f.find((x) => x.offset > pinned);
  const has = (test: (c: Call) => boolean) => calls.some(test), view = useMemo(() => windowAxis(calls, range, { first: offset === 0, last: end >= total }, now), [calls, range, offset, end, total, now]);
  return (
    <VStack gap={3}>
      <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
        <HStack gap={3} vAlign="center" wrap="wrap">
          <SegmentedControl label="보기" size="sm" value={show} onChange={(v) => onShow(v as Show)}>
            <SegmentedControlItem value="all" label={`전체 ${count(n.all)}`} /><SegmentedControlItem value="tools" label={`도구 ${count(n.tools)}`} /><SegmentedControlItem value="errors" label={`실패 ${count(n.errors)}`} />
          </SegmentedControl>
          {f.length > 0 && <HStack gap={0.5} vAlign="center">
            <IconButton label="이전 실패" tooltip="이전 실패" size="sm" variant="ghost" icon={<Icon icon="arrowUp" />} isDisabled={!before} onClick={() => before && onFailure(before.id)} />
            <IconButton label="다음 실패" tooltip="다음 실패" size="sm" variant="ghost" icon={<Icon icon="arrowDown" />} isDisabled={!after} onClick={() => after && onFailure(after.id)} />
            <Text type="supporting" hasTabularNumbers>{at >= 0 ? `실패 ${at + 1}/${f.length}` : "실패로 이동"}</Text>
          </HStack>}
        </HStack>
        {!isNarrow && <HStack gap={3} vAlign="center" wrap="wrap">
          <Key tone="model" label="모델 요청" /><Key tone="success" label="도구 성공" /><Key tone="error" label="도구 실패" />
          {has((c) => waited(c) !== null) && <Key tone="wait" label="승인 대기" />}{has((c) => (c.started_at === null) !== (c.ended_at === null) && c.outcome !== "running" && !c.background) && <Key tone="dot" label="구간 미확인" />}{data.gaps.some((g) => percent(g.ended_at, view) > 0 && percent(g.started_at, view) < 100) && <Key tone="gap" label="수집 중단" />}
        </HStack>}
      </HStack>
      {!whole && <VStack gap={1}>
        <Strip range={{ from: range.from, to: Math.max(range.to, data.turn.outcome === "running" ? now : 0) }} view={view} failures={f} />
        <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
          <Text type="supporting" hasTabularNumbers>전체 {count(total)}건 중 {count(offset + 1)}~{count(end)}번째</Text>
          <HStack gap={1}><Button label="처음" size="sm" variant="ghost" isDisabled={offset === 0} onClick={() => onMove(0)} /><Button label={`이전 ${PAGE}건`} size="sm" variant="ghost" isDisabled={offset === 0} onClick={() => onMove(offset - PAGE)} /><Button label={`다음 ${PAGE}건`} size="sm" variant="ghost" isDisabled={end >= total} onClick={() => onMove(end)} /><Button label="마지막" size="sm" variant="ghost" isDisabled={end >= total} onClick={() => onMove(total)} /></HStack>
        </HStack>
      </VStack>}
    </VStack>
  );
}
const Key = ({ tone, label }: { tone: Parameters<typeof Swatch>[0]["tone"]; label: string }) => <HStack gap={1.5} vAlign="center"><Swatch tone={tone} /><Text type="supporting" textWrap="nowrap">{label}</Text></HStack>;

// 확인하지 못한 것은 숨기지 않고 적는다.
function Unknowns({ data: { unknown: u, gaps, turn: t } }: { data: TurnDetail }) {
  const lost = gaps.reduce((a, g) => a + g.dropped, 0), notes = [
    gaps.length > 0 && `이 턴 중에 수집기가 꺼져 있던 구간이 ${gaps.length}번 있습니다. 도구 기록은 나중에 채워질 수 있지만 그동안의 토큰은 빠집니다.${lost ? ` 보관하지 못한 이벤트가 ${count(lost)}건 있습니다.` : ""}`,
    u.results > 0 && `도구 ${count(u.results)}건은 성공했는지 실패했는지 알려 주는 신호가 오지 않았습니다.`,
    u.intervals > 0 && `${count(u.intervals)}건은 시작이나 끝을 확인하지 못해 점으로 표시하고 시간 합계에서 뺐습니다.`,
    u.usage > 0 && `완료된 모델 요청 ${count(t.requests_completed)}건 중 ${count(u.usage)}건은 토큰을 받지 못해, 토큰은 일부만 더한 값입니다.`,
    u.hook_timed > 0 && `도구 ${count(u.hook_timed)}건은 시작과 종료 신호가 온 시각으로 재서, 승인을 기다린 시간이 섞였을 수 있습니다.`,
    t.inferred && "종료 신호가 없어, 마지막 모델 요청이 실패한 것을 보고 오류로 끝났다고 판단했습니다.",
  ].filter((v) => typeof v === "string");
  return notes.length ? <Notes>{notes.map((v) => <Note key={v}>{v}</Note>)}</Notes> : null;
}
