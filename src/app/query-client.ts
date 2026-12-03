import { MutationCache, QueryClient } from '@tanstack/react-query';
import { humanizeError } from '@/core/db/errors';
import { toast } from '@/ui/overlays/toast';

/**
 * Les données ne changent que par nos propres mutations, qui invalident leurs clés :
 * inutile de recharger en arrière-plan ou au retour sur la fenêtre.
 * Toute écriture qui échoue est signalée, jamais silencieuse. Le même réglage sur le PC et le téléphone.
 *
 * `networkMode: 'always'` : la base est sur l'appareil, rien n'attend le réseau. Par défaut, TanStack Query
 * met lectures et écritures en pause dès que le système annonce une coupure (`offline`), jusqu'à son retour :
 * sur le téléphone, un réseau qui saute laissait un bloc remis « à caser » sur la Journée (retours du
 * 03/12/2026). Ce qui passe vraiment par Internet (Google, synchronisation) est fait côté Rust, qui dit
 * lui-même quand il est hors ligne.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    mutationCache: new MutationCache({
      onError: (error) => toast(humanizeError(error), { tone: 'danger' }),
    }),
    defaultOptions: {
      queries: {
        networkMode: 'always',
        staleTime: Infinity,
        refetchOnWindowFocus: false,
        retry: false,
      },
      mutations: {
        networkMode: 'always',
      },
    },
  });
}
