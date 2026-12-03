import type {
  BotBoard,
  BotBoardBarsBlock,
  BotBoardBlock,
  BotBoardCardsBlock,
  BotBoardKpiBlock,
  BotBoardLineBlock,
  BotBoardTableBlock,
  BotBoardTone,
} from "@t3tools/contracts";

import { cn } from "~/lib/utils";

const TONE_BADGE_CLASS: Record<BotBoardTone, string> = {
  ok: "bg-success/14 text-success-foreground",
  warn: "bg-warning/16 text-warning-foreground",
  bad: "bg-destructive/14 text-destructive-foreground",
  info: "bg-info/14 text-info-foreground",
};

const TONE_TEXT_CLASS: Record<BotBoardTone, string> = {
  ok: "text-success-foreground",
  warn: "text-warning-foreground",
  bad: "text-destructive-foreground",
  info: "text-info-foreground",
};

const TONE_BAR_CLASS: Record<BotBoardTone, string> = {
  ok: "bg-success",
  warn: "bg-warning",
  bad: "bg-destructive",
  info: "bg-info",
};

const TONE_STROKE: Record<BotBoardTone, string> = {
  ok: "var(--success)",
  warn: "var(--warning)",
  bad: "var(--destructive)",
  info: "var(--info)",
};

const LINE_PALETTE = [
  "var(--primary)",
  "var(--info)",
  "var(--success)",
  "var(--warning)",
  "var(--destructive)",
  "color-mix(in oklab, var(--primary) 60%, var(--foreground))",
] as const;

const NUMERIC_CELL_RE = /^[+-]?(\d[\d,]*(\.\d+)?|\.\d+)(%|ms|s|m|h|k|K|M|B|GB|MB|KB|px|x|×)?$/;

function withUniqueKeys<T>(
  items: ReadonlyArray<T>,
  baseKey: (item: T) => string,
): ReadonlyArray<{ readonly key: string; readonly item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: JSON.stringify([base, count]), item };
  });
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) return value.toLocaleString();
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function formatMetricValue(value: string | number): string {
  return typeof value === "number" ? formatNumber(value) : value;
}

function formatWithUnit(value: number, unit?: string): string {
  const formatted = formatNumber(value);
  if (!unit) return formatted;
  return unit === "%" || unit.startsWith(" ") ? `${formatted}${unit}` : `${formatted} ${unit}`;
}

function isNumericCell(cell: string | number): boolean {
  if (typeof cell === "number") return true;
  const trimmed = cell.trim();
  return trimmed.length > 0 && NUMERIC_CELL_RE.test(trimmed);
}

function BlockHeader(props: { readonly title: string; readonly sub?: string | undefined }) {
  return (
    <div className="flex flex-col gap-0.5">
      <div className="text-xs font-semibold text-foreground">{props.title}</div>
      {props.sub ? <div className="text-2xs text-muted-foreground">{props.sub}</div> : null}
    </div>
  );
}

function KpiBlock(props: {
  readonly block: BotBoardKpiBlock;
  readonly compact?: boolean | undefined;
}) {
  const { items } = props.block;
  if (items.length === 0) return null;

  const keyed = withUniqueKeys(items, (item) => `${item.l}:${String(item.v)}`);

  return (
    <div
      className={cn(
        "grid gap-2",
        items.length >= 3
          ? "grid-cols-2 sm:grid-cols-3"
          : items.length === 2
            ? "grid-cols-2"
            : "grid-cols-1",
      )}
    >
      {keyed.map(({ key, item }) => (
        <div
          key={key}
          className={cn(
            "flex flex-col gap-0.5 rounded-xl border border-border/50 bg-muted/35",
            props.compact ? "px-2.5 py-1.5" : "px-3 py-2",
          )}
        >
          <span className="truncate text-2xs font-medium text-muted-foreground">{item.l}</span>
          <span
            className={cn(
              "font-mono text-sm font-semibold tabular-nums",
              item.tone ? TONE_TEXT_CLASS[item.tone] : "text-foreground",
            )}
          >
            {formatMetricValue(item.v)}
          </span>
          {item.s ? (
            <span className="text-2xs leading-snug text-muted-foreground">{item.s}</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function BarsBlock(props: {
  readonly block: BotBoardBarsBlock;
  readonly compact?: boolean | undefined;
}) {
  const { block } = props;
  if (block.items.length === 0) return null;

  let maxVal = 0;
  for (const item of block.items) {
    if (Number.isFinite(item.v) && item.v > maxVal) maxVal = item.v;
    if (item.v2 !== undefined && Number.isFinite(item.v2) && item.v2 > maxVal) maxVal = item.v2;
  }
  const safeMax = maxVal > 0 ? maxVal : 1;
  const keyed = withUniqueKeys(block.items, (item) => `${item.l}:${item.v}`);

  return (
    <div className="flex flex-col gap-2">
      <BlockHeader title={block.title} sub={block.sub} />
      <div
        className={cn(
          "flex flex-col rounded-xl border border-border/50 bg-muted/30",
          props.compact ? "gap-2 p-2.5" : "gap-2.5 p-3",
        )}
      >
        {keyed.map(({ key, item }) => {
          const pct = Math.max(0, Math.min(100, (item.v / safeMax) * 100));
          const pct2 =
            item.v2 !== undefined ? Math.max(0, Math.min(100, (item.v2 / safeMax) * 100)) : null;

          return (
            <div key={key} className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-xs font-medium text-foreground/85">{item.l}</span>
                  {item.tag ? (
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-2xs leading-none font-medium",
                        item.tone ? TONE_BADGE_CLASS[item.tone] : "bg-muted text-muted-foreground",
                      )}
                    >
                      {item.tag}
                    </span>
                  ) : null}
                </div>
                <span className="shrink-0 font-mono text-xs font-medium tabular-nums text-foreground">
                  {formatWithUnit(item.v, block.unit)}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    "h-full rounded-full",
                    item.tone ? TONE_BAR_CLASS[item.tone] : "bg-primary",
                  )}
                  style={{ width: `${pct}%` }}
                />
              </div>
              {item.v2 !== undefined && pct2 !== null ? (
                <div className="flex items-center gap-2">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-muted-foreground/35"
                      style={{ width: `${pct2}%` }}
                    />
                  </div>
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                    {formatWithUnit(item.v2, block.unit)}
                  </span>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function LineBlock(props: {
  readonly block: BotBoardLineBlock;
  readonly compact?: boolean | undefined;
}) {
  const { block } = props;
  if (block.series.length === 0 || block.x.length === 0) return null;

  const width = 420;
  const height = 156;
  const padLeft = 40;
  const padRight = 12;
  const padTop = 10;
  const padBottom = 24;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const xCount = block.x.length;
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (const s of block.series) {
    for (const v of s.vals.slice(0, xCount)) {
      if (!Number.isFinite(v)) continue;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    minVal = 0;
    maxVal = 1;
  }
  const scale = Math.max(Math.abs(minVal), Math.abs(maxVal)) || 1;
  const min = minVal / scale;
  const max = maxVal / scale;
  const range = max - min;
  const xAt = (i: number) =>
    xCount <= 1 ? padLeft + plotW / 2 : padLeft + (i / (xCount - 1)) * plotW;
  const yAt = (value: number) =>
    range === 0 ? padTop + plotH / 2 : padTop + plotH - ((value / scale - min) / range) * plotH;

  const yTicks =
    range === 0
      ? [{ key: "mid", value: minVal, y: padTop + plotH / 2 }]
      : [
          { key: "max", value: maxVal, y: padTop },
          { key: "mid", value: (min + range / 2) * scale, y: padTop + plotH / 2 },
          { key: "min", value: minVal, y: padTop + plotH },
        ];
  const labelStep = xCount > 7 ? Math.ceil(xCount / 6) : 1;

  const keyedSeries = withUniqueKeys(block.series, (s) => s.name).map((entry, idx) => ({
    ...entry,
    color: entry.item.tone ? TONE_STROKE[entry.item.tone] : LINE_PALETTE[idx % LINE_PALETTE.length],
  }));

  const xLabels = withUniqueKeys(
    block.x.map((label, pos) => ({ label, pos })),
    (entry) => `${entry.label}@${entry.pos}`,
  );

  return (
    <div className="flex flex-col gap-2">
      <BlockHeader title={block.title} sub={block.sub} />
      <div
        className={cn(
          "flex flex-col gap-2 rounded-xl border border-border/50 bg-muted/30",
          props.compact ? "p-2.5" : "p-3",
        )}
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {keyedSeries.map(({ key, item: s, color }) => (
            <span
              key={key}
              className="inline-flex items-center gap-1.5 text-2xs text-muted-foreground"
            >
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: color }}
              />
              <span>{s.name}</span>
            </span>
          ))}
        </div>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-auto w-full overflow-visible"
          role="img"
          aria-label={block.title}
        >
          {yTicks.map((tick) => {
            const { y } = tick;
            return (
              <g key={tick.key}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={y}
                  y2={y}
                  stroke="var(--border)"
                  strokeOpacity={0.6}
                  strokeDasharray="3 3"
                />
                <text
                  x={padLeft - 6}
                  y={y + 3}
                  textAnchor="end"
                  fill="var(--muted-foreground)"
                  fontSize={10}
                >
                  {formatNumber(tick.value)}
                </text>
              </g>
            );
          })}

          {xLabels.map(({ key, item: { label, pos } }) => {
            const isFirst = pos === 0;
            const isLast = pos === xCount - 1;
            const shouldShow =
              labelStep === 1 ||
              isFirst ||
              isLast ||
              (pos % labelStep === 0 && xCount - 1 - pos >= labelStep / 2);
            if (!shouldShow) return null;
            return (
              <text
                key={key}
                x={xAt(pos)}
                y={height - 6}
                textAnchor={isFirst ? "start" : isLast ? "end" : "middle"}
                fill="var(--muted-foreground)"
                fontSize={10}
              >
                {label}
              </text>
            );
          })}

          {keyedSeries.map(({ key, item: s, color }) => {
            const pts = s.vals
              .slice(0, xCount)
              .map((v, i) => ({
                key: `${key}:${block.x[i] ?? ""}:${i}`,
                x: xAt(i),
                y: yAt(v),
                v,
                label: block.x[i] ?? "",
              }))
              .filter((p) => Number.isFinite(p.v));
            if (pts.length === 0) return null;
            const pointsAttr = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

            return (
              <g key={key}>
                <polyline
                  points={pointsAttr}
                  fill="none"
                  stroke={color}
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {pts.map((p) => (
                  <circle key={p.key} cx={p.x} cy={p.y} r={2.5} fill={color}>
                    <title>{`${s.name} · ${p.label}: ${formatWithUnit(p.v, block.unit)}`}</title>
                  </circle>
                ))}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

function TableBlock(props: {
  readonly block: BotBoardTableBlock;
  readonly compact?: boolean | undefined;
}) {
  const { block } = props;
  if (block.cols.length === 0) return null;

  const cols = withUniqueKeys(block.cols, (col) => col).map((entry, ci) => ({
    ...entry,
    ci,
    numeric:
      block.rows.length > 0 &&
      block.rows.every((row) => {
        const cell = row[ci];
        return cell !== undefined && isNumericCell(cell);
      }),
  }));

  const rows = withUniqueKeys(block.rows, (row) => JSON.stringify(row));

  return (
    <div className="flex flex-col gap-2">
      <BlockHeader title={block.title} sub={block.sub} />
      <div className="overflow-x-auto rounded-xl border border-border/50 bg-muted/20">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="border-b border-border/50 text-muted-foreground">
              {cols.map((col) => (
                <th
                  key={col.key}
                  className={cn(
                    "font-medium whitespace-nowrap",
                    props.compact ? "px-2.5 py-1.5" : "px-3 py-2",
                    col.numeric ? "text-right" : "text-left",
                  )}
                >
                  {col.item}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {rows.map(({ key: rowKey, item: row }) => (
              <tr key={rowKey}>
                {cols.map((col) => {
                  const cell = row[col.ci];
                  return (
                    <td
                      key={col.key}
                      className={cn(
                        "text-foreground/85",
                        props.compact ? "px-2.5 py-1.5" : "px-3 py-2",
                        col.numeric && "text-right font-mono tabular-nums",
                      )}
                    >
                      {cell === undefined ? "" : formatMetricValue(cell)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CardsBlock(props: {
  readonly block: BotBoardCardsBlock;
  readonly compact?: boolean | undefined;
}) {
  const { block } = props;
  if (block.items.length === 0) return null;

  const keyed = withUniqueKeys(block.items, (item) => item.name);

  return (
    <div className="flex flex-col gap-2">
      <BlockHeader title={block.title} sub={block.sub} />
      <div
        className={cn(
          "grid gap-2",
          block.items.length === 1 ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2",
        )}
      >
        {keyed.map(({ key, item }) => {
          const pts = withUniqueKeys(item.pts, (pt) => pt);
          return (
            <div
              key={key}
              className={cn(
                "flex flex-col gap-2 rounded-xl border border-border/50 bg-muted/30",
                props.compact ? "p-2.5" : "p-3",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs font-semibold text-foreground">{item.name}</span>
                {item.badge ? (
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-2xs leading-none font-medium",
                      item.tone ? TONE_BADGE_CLASS[item.tone] : "bg-muted text-muted-foreground",
                    )}
                  >
                    {item.badge}
                  </span>
                ) : null}
              </div>
              {pts.length > 0 ? (
                <ul className="flex flex-col gap-1">
                  {pts.map(({ key: ptKey, item: pt }) => (
                    <li
                      key={ptKey}
                      className="flex items-start gap-2 text-xs leading-relaxed text-foreground/85"
                    >
                      <span
                        aria-hidden="true"
                        className="mt-1.5 size-1 shrink-0 rounded-full bg-muted-foreground/60"
                      />
                      <span className="min-w-0 flex-1">{pt}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function blockBaseKey(block: BotBoardBlock): string {
  switch (block.t) {
    case "kpi":
      return `kpi:${block.items.map((item) => item.l).join(",")}`;
    case "bars":
    case "line":
    case "table":
    case "cards":
      return `${block.t}:${block.title}`;
  }
}

function renderBlock(block: BotBoardBlock, key: string, compact?: boolean) {
  switch (block.t) {
    case "kpi":
      return <KpiBlock key={key} block={block} compact={compact} />;
    case "bars":
      return <BarsBlock key={key} block={block} compact={compact} />;
    case "line":
      return <LineBlock key={key} block={block} compact={compact} />;
    case "table":
      return <TableBlock key={key} block={block} compact={compact} />;
    case "cards":
      return <CardsBlock key={key} block={block} compact={compact} />;
  }
}

export function BotGenUiBoard(props: {
  readonly board: BotBoard;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const title = props.board.title?.trim();
  const foot = props.board.foot?.trim();
  const blocks = withUniqueKeys(props.board.blocks, blockBaseKey);

  return (
    <div className={cn("flex flex-col", props.compact ? "gap-2.5" : "gap-3", props.className)}>
      {title ? <div className="text-sm font-semibold text-foreground">{title}</div> : null}
      {blocks.map(({ key, item }) => renderBlock(item, key, props.compact))}
      {foot ? <div className="text-2xs text-muted-foreground">{foot}</div> : null}
    </div>
  );
}
