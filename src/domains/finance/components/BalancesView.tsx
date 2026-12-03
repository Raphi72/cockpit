import { formatShortDate } from '@/core/dates';
import { formatMoney, formatSignedMoney } from '@/core/money';
import { SegmentedTabs } from '@/ui/primitives/SegmentedTabs';
import { useAccountMovements, useAccounts } from '../accounts/hooks';
import {
  BALANCE_RANGES,
  BALANCE_RANGE_LABELS,
  balanceCorrections,
  balanceRangeStart,
  balanceSeries,
  type BalanceRange,
} from '../accounts/model';
import { useTransactionEditor } from '../transactions/editor-store';
import { BalanceChart } from './BalanceChart';

type BalancesViewProps = {
  /** Le compte choisi (absent : le premier, le compte pro). */
  accountId: string | undefined;
  range: BalanceRange;
  onChange: (patch: { account?: string; range?: BalanceRange }) => void;
  today: string;
};

/**
 * Onglet Soldes (retours du 03/12/2026) : comment le solde d'un compte a évolué, et chaque correction
 * gardée avec le solde saisi ce jour-là. Rien à saisir ici : les corrections se font sur le solde, en haut
 * de la page ; un clic sur l'une d'elles l'ouvre (pour changer sa date, son montant, ou la retirer).
 */
export function BalancesView({ accountId: wanted, range, onChange, today }: BalancesViewProps) {
  const { data: accounts } = useAccounts();
  const account = accounts?.find((a) => a.id === wanted) ?? accounts?.[0] ?? null;
  const { data: movements } = useAccountMovements(account?.id ?? null);
  const openTransaction = useTransactionEditor((state) => state.openTransaction);
  if (!accounts || !account || !movements) return null;

  const from = balanceRangeStart(range, today, movements);
  const points = from ? balanceSeries(movements, from, today) : [];
  const corrections = balanceCorrections(movements);
  const change = points.length > 0 ? points.at(-1)!.balanceCents - points[0]!.balanceCents : 0;

  return (
    <div className="max-w-[760px]">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        {accounts.length > 1 ? (
          <SegmentedTabs
            tabs={accounts.map((a) => ({ value: a.id, label: a.name }))}
            value={account.id}
            onChange={(id) => onChange({ account: id })}
          />
        ) : (
          <span className="font-medium">{account.name}</span>
        )}
        {points.length > 0 && (
          <SegmentedTabs
            tabs={BALANCE_RANGES.map((r) => ({ value: r, label: BALANCE_RANGE_LABELS[r] }))}
            value={range}
            onChange={(next) => onChange({ range: next })}
          />
        )}
      </div>

      {points.length === 0 ? (
        <p className="py-6 text-ink-3">
          Pas encore de solde pour ce compte. Corrige-le en haut de la page (clic sur son montant) : la courbe partira de là.
        </p>
      ) : (
        <>
          <p className="tnum mb-4 text-meta text-ink-3">
            <span className="text-ink-2">{formatSignedMoney(change)}</span>{' '}
            {from === movements[0]!.date ? `depuis le ${formatShortDate(from!, today)}` : `sur ${range === '3m' ? '3 mois' : 'un an'}`}
          </p>
          <BalanceChart
            points={points}
            corrections={corrections}
            today={today}
            label={`Solde de ${account.name} du ${formatShortDate(points[0]!.date, today)} (${formatMoney(points[0]!.balanceCents)}) au ${formatShortDate(points.at(-1)!.date, today)} (${formatMoney(points.at(-1)!.balanceCents)}).`}
          />
        </>
      )}

      {corrections.length > 0 && (
        <section className="mt-14">
          <h2 className="mb-2 font-semibold">Corrections</h2>
          <ul>
            {corrections.map((correction) => (
              <li key={correction.id}>
                <button
                  type="button"
                  onClick={() => openTransaction(correction.id)}
                  title="Ouvrir la correction"
                  className="-mx-2 flex min-h-10 w-[calc(100%+16px)] items-baseline gap-4 rounded-md px-2 py-2 text-left transition-colors duration-[120ms] ease-soft hover:bg-hover"
                >
                  <span className="tnum w-24 shrink-0 text-ink-2">{formatShortDate(correction.date, today)}</span>
                  <span className="min-w-0 flex-1 truncate text-ink-3">
                    {correction.label === 'Ajustement' ? 'Correction' : correction.label}
                  </span>
                  <span className="tnum font-medium">{formatMoney(correction.balanceCents)}</span>
                  <span className="tnum w-24 shrink-0 text-right text-meta text-ink-3">
                    {correction.initial ? '' : formatSignedMoney(correction.differenceCents)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-meta text-ink-3">
            Chaque fois que tu corriges un solde en haut de la page, le solde saisi est gardé ici, avec l’écart corrigé.
          </p>
        </section>
      )}
    </div>
  );
}
