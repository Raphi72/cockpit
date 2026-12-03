/** Compte bancaire (perso ou pro). Son solde n'est jamais stocké : c'est la somme de ses transactions. */
export type AccountKind = 'personal' | 'business';

export type Account = {
  id: string;
  name: string;
  kind: AccountKind;
  balanceCents: number;
};

export const ACCOUNT_KIND_LABELS: Record<AccountKind, string> = { business: 'Professionnel', personal: 'Personnel' };

/** Compte vu depuis Paramètres › Comptes : archivés compris. */
export type ManagedAccount = Account & { archivedAt: string | null; transactionCount: number };

/**
 * Pourquoi un compte ne peut pas être archivé, ou `null`. Un compte archivé sort des soldes et des
 * formulaires : il doit être à 0 € (sinon cet argent disparaîtrait des chiffres) et il en faut un autre.
 */
export function archiveBlocker(account: Pick<Account, 'balanceCents'>, activeCount: number): string | null {
  if (activeCount <= 1) return 'Il faut garder au moins un compte.';
  if (account.balanceCents !== 0) {
    return 'Son solde doit être à 0 € : fais d’abord un virement vers un autre compte, ou corrige son solde.';
  }
  return null;
}

/** Clé du réglage qui retient que la question des soldes de départ a été posée. */
export const INITIAL_BALANCES_SETTING = 'finance.initialBalancesAsked';

/**
 * Corriger un solde à la main crée un ajustement égal à la différence (P5).
 * `null` si le solde saisi est déjà le bon : aucun mouvement à créer.
 */
export function adjustmentCents(currentCents: number, targetCents: number): number | null {
  const difference = targetCents - currentCents;
  return difference === 0 ? null : difference;
}

/** Compte proposé par défaut pour un revenu client ou une dépense : le premier compte pro. */
export function defaultAccountId(accounts: Pick<Account, 'id' | 'kind'>[]): string | null {
  return (accounts.find((a) => a.kind === 'business') ?? accounts[0])?.id ?? null;
}

/** Pour un virement, le compte d'arrivée par défaut : le premier autre compte. */
export function otherAccountId(accounts: Pick<Account, 'id'>[], fromId: string | null): string | null {
  return accounts.find((a) => a.id !== fromId)?.id ?? null;
}

// ─── Historique d'un compte (onglet Soldes, retours du 03/12/2026) ──────────

/** Un mouvement d'un compte : revenu, dépense, ligne de virement ou correction de solde (ajustement). */
export type AccountMovement = {
  id: string;
  date: string;
  amountCents: number;
  kind: string;
  label: string;
  createdAt: string;
};

/** Le solde à la fin d'un jour. */
export type BalancePoint = { date: string; balanceCents: number };

/** Une correction de solde : le solde qu'il avait alors (celui qu'on a saisi) et l'écart corrigé. */
export type BalanceCorrection = { id: string; date: string; label: string; initial: boolean; balanceCents: number; differenceCents: number };

export type BalanceRange = '3m' | '1y' | 'all';

export const BALANCE_RANGES: BalanceRange[] = ['3m', '1y', 'all'];

export const BALANCE_RANGE_LABELS: Record<BalanceRange, string> = { '3m': '3 mois', '1y': '1 an', all: 'Tout' };

/** Les mouvements dans l'ordre : par date, puis dans l'ordre où ils ont été saisis. */
function chronological(movements: AccountMovement[]): AccountMovement[] {
  return [...movements].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * Premier jour montré : il y a 3 mois, il y a un an, ou depuis toujours ; jamais avant le premier mouvement
 * (avant lui, le compte n'avait pas de solde connu). `null` : aucun mouvement.
 */
export function balanceRangeStart(range: BalanceRange, today: string, movements: AccountMovement[]): string | null {
  const first = chronological(movements)[0]?.date ?? null;
  if (!first || range === 'all') return first;
  const [year, month, day] = today.split('-').map(Number) as [number, number, number];
  const back = range === '3m' ? new Date(year, month - 1 - 3, day) : new Date(year - 1, month - 1, day);
  const start = `${back.getFullYear()}-${String(back.getMonth() + 1).padStart(2, '0')}-${String(back.getDate()).padStart(2, '0')}`;
  return start > first ? start : first;
}

/**
 * Le solde de fin de journée de `from` à `to` : le premier jour, chaque jour où il a bougé, le dernier jour.
 * Rien n'est stocké : c'est la somme des mouvements (le solde d'avant `from` compris). Le dernier jour va
 * jusqu'au dernier mouvement s'il est daté après `to`, pour finir sur le solde affiché en haut de la page.
 */
export function balanceSeries(movements: AccountMovement[], from: string, to: string): BalancePoint[] {
  const sorted = chronological(movements);
  const last = sorted.at(-1)?.date;
  const end = last && last > to ? last : to;
  let running = 0;
  const points: BalancePoint[] = [];
  for (const movement of sorted) {
    if (movement.date > end) break;
    running += movement.amountCents;
    if (movement.date < from) continue;
    const current = points.at(-1);
    if (current?.date === movement.date) current.balanceCents = running;
    else points.push({ date: movement.date, balanceCents: running });
  }
  if (points[0]?.date !== from) {
    const opening = sorted.filter((m) => m.date < from).reduce((sum, m) => sum + m.amountCents, 0);
    points.unshift({ date: from, balanceCents: opening });
  }
  if (points.at(-1)!.date !== end) points.push({ date: end, balanceCents: running });
  return points;
}

/**
 * Les corrections de solde d'un compte, la plus récente d'abord, avec le solde qu'il avait juste après
 * chacune : le solde saisi ce jour-là (P5 : l'écart devient un ajustement).
 */
export function balanceCorrections(movements: AccountMovement[]): BalanceCorrection[] {
  let running = 0;
  const corrections: BalanceCorrection[] = [];
  for (const movement of chronological(movements)) {
    running += movement.amountCents;
    if (movement.kind !== 'adjustment') continue;
    corrections.push({
      id: movement.id,
      date: movement.date,
      label: movement.label,
      initial: movement.label === 'Solde initial',
      balanceCents: running,
      differenceCents: movement.amountCents,
    });
  }
  return corrections.reverse();
}
