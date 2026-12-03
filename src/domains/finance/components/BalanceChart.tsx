import { format, parseISO } from 'date-fns';
import { fr } from 'date-fns/locale';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { addDaysISO, formatShortDate } from '@/core/dates';
import { formatMoney } from '@/core/money';
import type { BalancePoint } from '../accounts/model';

const HEIGHT = 220;
const MARGIN = { top: 12, right: 12, bottom: 28, left: 64 };
const DAY_MS = 86_400_000;

const time = (iso: string) => parseISO(iso).getTime();

/** Graduations rondes (1, 2 ou 5 × 10ⁿ), trois ou quatre intervalles, qui couvrent [min, max]. */
export function niceTicks(min: number, max: number): number[] {
  const low = min === max ? min - Math.max(Math.abs(min) * 0.1, 10_000) : min;
  const high = min === max ? max + Math.max(Math.abs(max) * 0.1, 10_000) : max;
  const rough = (high - low) / 3;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const ratio = rough / magnitude;
  const step = magnitude * (ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 5 ? 5 : 10);
  const ticks: number[] = [];
  for (let tick = Math.floor(low / step) * step; tick <= Math.ceil(high / step) * step + step / 2; tick += step) ticks.push(Math.round(tick));
  return ticks;
}

const thousands = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

/** « 2 000 € » ; à partir de 10 000 €, « 15 k€ » : une seule façon d'écrire par axe. */
function axisMoney(cents: number, compact: boolean): string {
  return compact ? `${thousands.format(cents / 100_000).replace('-', '−')} k€` : formatMoney(cents);
}

/** Le premier de chaque mois de la période, six au plus (un sur deux, un sur trois… sur une longue période). */
function monthTicks(from: string, to: string): string[] {
  const months: string[] = [];
  let cursor = `${from.slice(0, 7)}-01`;
  if (cursor < from) cursor = format(new Date(Number(from.slice(0, 4)), Number(from.slice(5, 7)), 1), 'yyyy-MM-dd');
  while (cursor <= to) {
    months.push(cursor);
    cursor = format(new Date(Number(cursor.slice(0, 4)), Number(cursor.slice(5, 7)), 1), 'yyyy-MM-dd');
  }
  const every = Math.ceil(months.length / 6);
  return months.filter((_, index) => index % every === 0);
}

/** La largeur du conteneur, suivie (le graphique se redessine à la taille de la fenêtre). */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

type BalanceChartProps = {
  points: BalancePoint[];
  /** Les jours où le solde a été corrigé : un point sur la courbe. */
  corrections: { date: string; balanceCents: number }[];
  today: string;
  /** Ce que dit le graphique, pour un lecteur d'écran. */
  label: string;
};

/**
 * Le solde d'un compte dans le temps : une ligne en escalier (il change d'un coup, au jour d'un mouvement),
 * un léger lavis dessous, les corrections en points. Au survol : le jour et le solde de ce jour-là.
 * Une seule série : pas de légende, le titre de l'onglet dit ce qui est tracé.
 */
export function BalanceChart({ points, corrections, today, label }: BalanceChartProps) {
  const { ref, width } = useWidth();
  const [hover, setHover] = useState<string | null>(null);

  const from = points[0]!.date;
  const to = points.at(-1)!.date;
  // Un seul jour : un peu d'air de part et d'autre.
  const start = from === to ? time(from) - DAY_MS : time(from);
  const end = from === to ? time(to) + DAY_MS : time(to);
  const ticks = niceTicks(Math.min(...points.map((p) => p.balanceCents)), Math.max(...points.map((p) => p.balanceCents)));
  const low = ticks[0]!;
  const high = ticks.at(-1)!;
  const compact = Math.max(Math.abs(low), Math.abs(high)) >= 1_000_000;
  const plotWidth = Math.max(width - MARGIN.left - MARGIN.right, 1);
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
  const x = (iso: string) => MARGIN.left + ((time(iso) - start) / (end - start)) * plotWidth;
  const y = (cents: number) => MARGIN.top + (1 - (cents - low) / (high - low)) * plotHeight;

  // Le solde d'un jour : celui du dernier point à cette date ou avant.
  const balanceOn = (iso: string) => [...points].reverse().find((p) => p.date <= iso)?.balanceCents ?? points[0]!.balanceCents;

  let line = `M ${x(points[0]!.date)} ${y(points[0]!.balanceCents)}`;
  for (const point of points.slice(1)) line += ` H ${x(point.date)} V ${y(point.balanceCents)}`;
  const area = `${line} H ${x(to)} V ${MARGIN.top + plotHeight} H ${x(from)} Z`;

  const onMove = (event: PointerEvent<SVGRectElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const ratio = Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1);
    const days = Math.round((ratio * (end - start)) / DAY_MS);
    const day = addDaysISO(format(new Date(start), 'yyyy-MM-dd'), days);
    setHover(day < from ? from : day > to ? to : day);
  };
  const hoveredCorrection = hover ? corrections.find((c) => c.date === hover) : undefined;
  const tooltipLeft = hover ? Math.min(Math.max(x(hover), MARGIN.left + 70), width - 70) : 0;
  // Au-dessus du point s'il y a la place, sinon dessous : l'info-bulle ne cache jamais le point survolé.
  const pointY = hover ? y(balanceOn(hover)) : 0;
  const tooltipAbove = pointY >= 56;

  return (
    <div ref={ref} className="relative" style={{ height: HEIGHT }}>
      {width > 0 && (
        <svg width={width} height={HEIGHT} role="img" aria-label={label} className="block overflow-visible">
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={MARGIN.left} x2={width - MARGIN.right} y1={y(tick)} y2={y(tick)} stroke="var(--border)" strokeWidth={1} />
              <text x={MARGIN.left - 10} y={y(tick)} textAnchor="end" dominantBaseline="middle" className="tnum fill-ink-3 text-meta">
                {axisMoney(tick, compact)}
              </text>
            </g>
          ))}
          {monthTicks(from, to).map((month) => (
            <text key={month} x={x(month)} y={HEIGHT - 8} textAnchor="middle" className="fill-ink-3 text-meta">
              {format(parseISO(month), month.slice(5, 7) === '01' || month.slice(0, 4) !== today.slice(0, 4) ? 'MMM yyyy' : 'MMM', { locale: fr })}
            </text>
          ))}
          <path d={area} fill="var(--accent)" fillOpacity={0.08} />
          <path d={line} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {corrections
            .filter((c) => c.date >= from && c.date <= to)
            .map((c) => (
              <circle key={c.date} cx={x(c.date)} cy={y(balanceOn(c.date))} r={4} fill="var(--accent)" stroke="var(--bg)" strokeWidth={2} />
            ))}
          <circle cx={x(to)} cy={y(points.at(-1)!.balanceCents)} r={4} fill="var(--accent)" stroke="var(--bg)" strokeWidth={2} />
          {hover && (
            <g pointerEvents="none">
              <line x1={x(hover)} x2={x(hover)} y1={MARGIN.top} y2={MARGIN.top + plotHeight} stroke="var(--border-strong)" strokeWidth={1} />
              <circle cx={x(hover)} cy={y(balanceOn(hover))} r={5} fill="var(--accent)" stroke="var(--bg)" strokeWidth={2} />
            </g>
          )}
          <rect
            x={MARGIN.left}
            y={MARGIN.top}
            width={plotWidth}
            height={plotHeight}
            fill="transparent"
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          />
        </svg>
      )}
      {hover && (
        <div
          className="pointer-events-none absolute z-10 rounded-md bg-elevated px-2.5 py-1.5 text-meta whitespace-nowrap shadow-overlay"
          style={{
            left: tooltipLeft,
            top: tooltipAbove ? pointY - 12 : pointY + 12,
            transform: `translate(-50%, ${tooltipAbove ? '-100%' : '0'})`,
          }}
        >
          <span className="text-ink-3">{formatShortDate(hover, today)}</span>
          <span className="tnum ml-2 font-medium text-ink">{formatMoney(balanceOn(hover))}</span>
          {hoveredCorrection && <span className="block text-ink-3">Solde corrigé ce jour-là</span>}
        </div>
      )}
    </div>
  );
}
