import { describe, expect, it } from 'vitest';
import {
  archiveBlocker,
  balanceCorrections,
  balanceRangeStart,
  balanceSeries,
  type AccountMovement,
} from '@/domains/finance/accounts/model';
import {
  adjustBalanceStatement,
  insertAccountStatement,
  listAccountMovements,
  listAccounts,
  listManagedAccounts,
  setAccountArchivedStatement,
  updateAccountStatement,
} from '@/domains/finance/accounts/repository';
import { createTestDb } from './support/test-db';

const NOW = '2026-09-26T10:00:00.000Z';

describe('comptes (Paramètres › Comptes)', () => {
  it('ajoute un compte après les autres, le renomme et change son type', async () => {
    const { db } = createTestDb();
    await db.batch([insertAccountStatement({ id: 'livret', name: 'Livret A', kind: 'personal' }, NOW)]);
    expect((await listAccounts(db)).map((a) => a.name)).toEqual(['Compte professionnel', 'Compte personnel', 'Livret A']);

    await db.batch([updateAccountStatement('livret', { name: 'Épargne' })]);
    await db.batch([updateAccountStatement('livret', { kind: 'business' })]);
    // Les comptes pro d'abord, dans leur ordre de création.
    expect((await listAccounts(db)).map((a) => [a.name, a.kind])).toEqual([
      ['Compte professionnel', 'business'],
      ['Épargne', 'business'],
      ['Compte personnel', 'personal'],
    ]);
  });

  it('un compte archivé sort des soldes et des formulaires, mais reste dans Paramètres avec ses transactions', async () => {
    const { db } = createTestDb();
    await db.batch([insertAccountStatement({ id: 'livret', name: 'Livret A', kind: 'personal' }, NOW)]);
    await db.batch([
      adjustBalanceStatement({ id: 'adj', accountId: 'livret', targetCents: 0, date: '2026-09-26', label: 'Ajustement' }, NOW),
    ]);
    await db.batch([setAccountArchivedStatement('livret', NOW)]);

    expect((await listAccounts(db)).map((a) => a.id)).not.toContain('livret');
    const managed = await listManagedAccounts(db);
    expect(managed.at(-1)).toMatchObject({ id: 'livret', archivedAt: NOW, balanceCents: 0, transactionCount: 0 });

    await db.batch([setAccountArchivedStatement('livret', null)]);
    expect((await listAccounts(db)).map((a) => a.id)).toContain('livret');
  });

  it('refuse d’archiver un compte qui a de l’argent, ou le dernier compte', () => {
    expect(archiveBlocker({ balanceCents: 0 }, 2)).toBeNull();
    expect(archiveBlocker({ balanceCents: 12050 }, 2)).toMatch(/solde doit être à 0/);
    expect(archiveBlocker({ balanceCents: -500 }, 3)).toMatch(/solde doit être à 0/);
    expect(archiveBlocker({ balanceCents: 0 }, 1)).toMatch(/au moins un compte/);
  });
});

describe('historique d’un compte (onglet Soldes)', () => {
  const move = (id: string, date: string, amountCents: number, kind = 'expense', label = '', createdAt = `${date}T10:00:00.000Z`): AccountMovement => ({
    id,
    date,
    amountCents,
    kind,
    label,
    createdAt,
  });
  const movements = [
    move('init', '2026-09-03', 198_000, 'adjustment', 'Solde initial'),
    move('loyer', '2026-10-05', -60_000),
    move('client', '2026-10-05', 120_000, 'income'),
    move('fix', '2026-11-14', 3_500, 'adjustment', 'Ajustement'),
    move('courses', '2026-12-02', -12_000),
    move('fix2', '2026-12-02', -2_000, 'adjustment', 'Ajustement', '2026-12-02T18:00:00.000Z'),
  ];

  it('trace le solde de fin de journée, le solde d’avant compris', () => {
    expect(balanceSeries(movements, '2026-09-03', '2026-12-03')).toEqual([
      { date: '2026-09-03', balanceCents: 198_000 },
      { date: '2026-10-05', balanceCents: 258_000 },
      { date: '2026-11-14', balanceCents: 261_500 },
      { date: '2026-12-02', balanceCents: 247_500 },
      { date: '2026-12-03', balanceCents: 247_500 },
    ]);
    // Une période qui commence après le premier mouvement part du solde de ce jour-là.
    expect(balanceSeries(movements, '2026-11-01', '2026-12-03')[0]).toEqual({ date: '2026-11-01', balanceCents: 258_000 });
    // Un mouvement daté plus tard qu'aujourd'hui : la courbe va jusqu'à lui (le solde affiché le compte déjà).
    expect(balanceSeries([...movements, move('impots', '2026-12-15', -10_000)], '2026-09-03', '2026-12-03').at(-1)).toEqual({
      date: '2026-12-15',
      balanceCents: 237_500,
    });
  });

  it('garde chaque correction avec le solde saisi ce jour-là, la plus récente d’abord', () => {
    expect(balanceCorrections(movements)).toEqual([
      { id: 'fix2', date: '2026-12-02', label: 'Ajustement', initial: false, balanceCents: 247_500, differenceCents: -2_000 },
      { id: 'fix', date: '2026-11-14', label: 'Ajustement', initial: false, balanceCents: 261_500, differenceCents: 3_500 },
      { id: 'init', date: '2026-09-03', label: 'Solde initial', initial: true, balanceCents: 198_000, differenceCents: 198_000 },
    ]);
  });

  it('ne remonte jamais avant le premier mouvement', () => {
    expect(balanceRangeStart('3m', '2026-12-03', movements)).toBe('2026-09-03');
    expect(balanceRangeStart('3m', '2027-03-10', movements)).toBe('2026-12-10');
    expect(balanceRangeStart('1y', '2028-01-15', movements)).toBe('2027-01-15');
    expect(balanceRangeStart('all', '2028-01-15', movements)).toBe('2026-09-03');
    expect(balanceRangeStart('1y', '2026-12-03', [])).toBeNull();
  });

  it('lit les mouvements d’un compte : une correction écrite par la base y est', async () => {
    const { db } = createTestDb();
    await db.batch([
      adjustBalanceStatement({ id: 'a1', accountId: 'account-personal', targetCents: 80_000, date: '2026-09-26', label: 'Solde initial' }, NOW),
      adjustBalanceStatement({ id: 'a2', accountId: 'account-personal', targetCents: 75_000, date: '2026-09-27', label: 'Ajustement' }, NOW),
    ]);
    const list = await listAccountMovements(db, 'account-personal');
    expect(balanceCorrections(list).map((c) => [c.balanceCents, c.differenceCents])).toEqual([
      [75_000, -5_000],
      [80_000, 80_000],
    ]);
  });
});
