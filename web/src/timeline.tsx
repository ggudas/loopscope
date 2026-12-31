// 시간축: 호출마다 한 줄. 왼쪽은 이름, 가운데는 실제 비율의 막대, 오른쪽은 결과와 걸린 시간이다.
import { HStack } from "@astryxdesign/core/HStack";
import { useListFocus } from "@astryxdesign/core/hooks";
import { Link } from "@astryxdesign/core/Link";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Table, pixel, proportional, type TableColumn, type TablePlugin } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { colorVars } from "@astryxdesign/core/theme/tokens.stylex";
import { VStack } from "@astryxdesign/core/VStack";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent, type Ref } from "react";
import type { Call, TurnDetail } from "../../src/api.ts";
import { percent, ticks, windowAxis } from "./axis.ts";
import { callName, command, outcome, purpose, span } from "./format.ts";
import { BAR, Bar, ROW, Scale, toneOf, useWidth } from "./marks.tsx";

const styles = stylex.create({
  stuck: { position: "sticky", insetBlockStart: 0, zIndex: 1, backgroundColor: colorVars["--color-background-surface"] },
  flat: { paddingBlock: 0 },
  row: { cursor: "pointer", scrollMarginBlock: 48 },
  chosen: { backgroundColor: colorVars["--color-accent-muted"], boxShadow: `inset 3px 0 0 ${colorVars["--color-accent"]}` },
  name: { minWidth: 0 },
  failed: { color: colorVars["--color-text-error"] },
  frame: { position: "relative" },
  wide: { marginInlineStart: "calc(-1 * var(--container-padding-inline-start, 0px))", marginInlineEnd: "calc(-1 * var(--container-padding-inline-end, 0px))" },
  pin: (left: number, top: number) => ({ position: "absolute", left, top, width: 1, height: BAR, pointerEvents: "none" }),
});

type Row = { id: string; index: number; call: Call };
interface Props { data: TurnDetail; now: number; chosen: string | null; hrefOf: (id: string) => string; onChoose: (id: string) => void; isNarrow: boolean }

// 표는 스스로 가로로 구르는 상자를 만든다. 그러면 눈금이 위에 붙어 있지 못하므로 보통 상자로 바꾼다. 줄이 화면의 양 끝까지 닿는 것은 그대로 따른다.
const Plain: ComponentProps<typeof Table<Row>>["scrollWrapper"] = ({ children, htmlProps, xstyle, beforeTable, afterTable }) => { const { ref, ...rest } = htmlProps ?? {}; return <VStack ref={ref as Ref<HTMLElement>} {...rest} xstyle={[styles.wide, ...(xstyle ?? [])]}>{beforeTable}{children}{afterTable}</VStack>; };

export function Timeline({ data, now, chosen, hrefOf, onChoose, isNarrow }: Props) {
  const { turn, calls, range, offset, total, gaps } = data, running = turn.outcome === "running", first = offset === 0, last = offset + calls.length >= total;
  const to = running ? Math.max(now, range.to) : range.to, computed = windowAxis(calls, { from: range.from, to }, { first, last }, now);
  const axis = useMemo(() => ({ from: computed.from, to: computed.to }), [computed.from, computed.to]);
  const [measure, width] = useWidth(), lines = useMemo(() => ticks(turn.started_at, axis, Math.max(2, Math.floor((width || 640) / 76))), [axis, turn.started_at, width]);
  const over = turn.ended_at !== null && turn.ended_at < axis.to && percent(turn.ended_at, axis) < 98 ? turn.ended_at : null; // 턴이 끝난 뒤에도 보조 요청이 이어질 때만 선을 긋는다
  const rows = useMemo<Row[]>(() => calls.map((call, i) => ({ id: call.id, index: offset + i + 1, call })), [calls, offset]);
  const focus = useListFocus({ itemSelector: "a[data-call]", wrap: false, hasPaging: true, hasRovingTabIndex: true });

  const columns = useMemo<TableColumn<Row>[]>(() => [
    { key: "name", header: "기록", width: pixel(isNarrow ? 128 : 256), renderCell: ({ id, call }) => <Name call={call} href={hrefOf(id)} isChosen={id === chosen} isNarrow={isNarrow} /> },
    { key: "axis", header: <Scale axis={axis} lines={lines} end={over} measure={measure} />, width: proportional(1, { minWidth: 120 }), renderCell: ({ call }) => <Bar call={call} axis={axis} lines={lines} gaps={gaps} origin={turn.started_at} end={over} now={call.ended_at === null ? to : 0} /> },
    { key: "result", header: "결과", align: "end", width: pixel(isNarrow ? 98 : 136), renderCell: ({ call }) => <Result call={call} now={to} isNarrow={isNarrow} /> },
  ], [axis, lines, over, measure, gaps, turn.started_at, to, hrefOf, chosen, isNarrow]);
  const plugins = useMemo<Record<string, TablePlugin<Row>>>(() => ({
    rows: {
      transformHeaderCell: (props, column) => ({ ...props, xstyle: [...props.xstyle, styles.stuck, column.key === "axis" && styles.flat] }),
      transformBodyCell: (props) => ({ ...props, xstyle: [...props.xstyle, styles.flat] }),
      // 줄의 빈 곳을 눌러도 고를 수 있다. 키보드로는 이름의 링크를 쓴다.
      transformBodyRow: (props, row) => ({ ...props, xstyle: [...props.xstyle, styles.row, row.id === chosen && styles.chosen], htmlProps: { ...props.htmlProps, onClick: (e) => { if (!(e.target as Element).closest("a, button")) onChoose(row.id); } } }),
    },
  }), [chosen, onChoose]);

  const [box, setBox] = useState<HTMLElement | null>(null), attach = useCallback((node: HTMLElement | null) => { setBox(node); (focus.listRef as { current: HTMLElement | null }).current = node; }, [focus.listRef]);
  // 화살표 키로 줄을 옮긴다. 상세를 열어 둔 채로 옮기면 상세도 따라간다.
  const onFocus = (e: React.FocusEvent) => { focus.handleFocus(e); const id = (e.target as HTMLElement).dataset.call; if (chosen && id && id !== chosen) onChoose(id); };
  // 기록을 고를 때마다 방문 기록이 쌓이지 않게 한다. 새 탭으로 여는 것은 그대로 둔다.
  const onClickCapture = (e: MouseEvent) => { const id = (e.target as Element).closest<HTMLElement>("a[data-call]")?.dataset.call; if (id && e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) { e.preventDefault(); onChoose(id); } };
  return (
    <VStack ref={attach} onKeyDown={focus.handleKeyDown} onFocus={onFocus} onClickCapture={onClickCapture} xstyle={styles.frame}>
      <Hint box={box} />
      <Table<Row> data={rows} columns={columns} idKey="id" density="compact" hasHover textOverflow="truncate" plugins={plugins} scrollWrapper={Plain} rowIndexStart={offset + 1} rowCount={total} emptyState={false} aria-label="호출 시간축" />
    </VStack>
  );
}

// 막대에 마우스를 올리면 언제부터 언제까지였는지 보여 준다. 말풍선 하나를 모든 줄이 함께 쓴다. 같은 내용이 상세에도 있다.
function Hint({ box }: { box: HTMLElement | null }) {
  const pin = useRef<HTMLElement>(null), [at, setAt] = useState({ text: "", x: 0, y: 0 }), [isOpen, setOpen] = useState(false);
  useEffect(() => {
    if (!box) return;
    let timer: ReturnType<typeof setTimeout> | undefined, seen: Element | null = null;
    const leave = () => { clearTimeout(timer); seen = null; setOpen(false); };
    const over = (e: PointerEvent) => {
      const bar = (e.target as Element).closest<SVGSVGElement>("svg[data-middle]");
      if (!bar || e.pointerType !== "mouse") return leave();
      if (bar === seen) return;
      const cell = bar.getBoundingClientRect(), frame = box.getBoundingClientRect(); clearTimeout(timer); seen = bar;
      timer = setTimeout(() => { setAt({ text: bar.getAttribute("aria-label") ?? "", x: cell.left - frame.left + (cell.width * Number(bar.dataset.middle)) / 100, y: cell.top - frame.top + (ROW - BAR) / 2 }); setOpen(true); }, 120);
    };
    box.addEventListener("pointerover", over); box.addEventListener("pointerleave", leave);
    return () => { clearTimeout(timer); box.removeEventListener("pointerover", over); box.removeEventListener("pointerleave", leave); };
  }, [box]);
  return <><VStack ref={pin as Ref<HTMLElement>} xstyle={styles.pin(at.x, at.y)} /><Tooltip anchorRef={pin as React.RefObject<HTMLElement>} content={at.text} isOpen={isOpen} onOpenChange={setOpen} maxWidth={420} /></>;
}

function Name({ call, href, isChosen, isNarrow }: { call: Call; href: string; isChosen: boolean; isNarrow: boolean }) {
  const notes = [call.type === "tool" ? call.command && command(call.command) : purpose(call.purpose), call.agent && "하위 에이전트", call.background && "백그라운드", (call.repeat ?? 1) > 1 && `같은 입력 ${call.repeat}번째`].filter(Boolean).join(" · ");
  return (
    <HStack gap={2} vAlign="center" xstyle={styles.name}>
      <Link href={href} data-call={call.id} aria-current={isChosen || undefined} color="primary" weight={call.type === "tool" ? "medium" : "normal"} maxLines={1}>{callName(call)}</Link>
      {!isNarrow && notes && <Text type="supporting" maxLines={1}>{notes}</Text>}
    </HStack>
  );
}
function Result({ call, now, isNarrow }: { call: Call; now: number; isNarrow: boolean }) {
  const tone = toneOf(call), running = call.outcome === "running", ms = call.duration_ms ?? (running && call.started_at !== null ? now - call.started_at : null);
  const quiet = call.outcome === "success" && (call.type === "model" || (isNarrow && ms !== null)), word = quiet ? "" : outcome(call.outcome), time = ms === null ? (!isNarrow && (call.outcome === "success" || call.outcome === "error") ? "구간 미확인" : "") : span(ms); // 좁은 화면에서는 성공이라는 말을 줄인다. 색과 상세에서 알 수 있다
  return (
    <HStack gap={1.5} vAlign="center" hAlign="end">
      {running && <StatusDot variant="accent" label="실행 중" isPulsing />}
      <Text hasTabularNumbers textWrap="nowrap" color={tone === "error" ? "inherit" : tone === "success" || tone === "model" ? "primary" : "secondary"} weight={tone === "error" ? "semibold" : "normal"} xstyle={tone === "error" && styles.failed}>{[word, time].filter(Boolean).join(" · ")}</Text>
    </HStack>
  );
}
