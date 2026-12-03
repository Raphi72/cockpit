import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { db } from '@/core/db';
import { humanizeError } from '@/core/db/errors';
import { addDaysISO, nowTimestamp } from '@/core/dates';
import { newId } from '@/core/ids';
import { queryKeys } from '@/core/query-keys';
import { shorten } from '@/core/text';
import { toast } from '@/ui/overlays/toast';
import { COMPLETE_DELAY_MS, cancelCompleting, isCompleting, startCompleting } from './completion-store';
import { completeInList, startOfDayTimestamp, type NewTaskInput, type TaskItem, type TaskPatch, type TreePlacement } from './model';
import {
  deleteTaskStatement,
  getTask,
  insertTaskStatement,
  listDoneTasks,
  listOpenTasks,
  listTasksInBlocks,
  listProjectTasks,
  listParentCandidates,
  listSubtasks,
  listTasksAround,
  placeTaskStatements,
  restoreTaskFieldsStatement,
  restoreTaskStatement,
  restoreTaskStatusStatement,
  blocksAfterRestoreStatements,
  listPlanState,
  savePlanStatements,
  setPlannedOnStatement,
  updateTaskStatements,
} from './repository';

// ─── Lectures ───────────────────────────────────────────────────────────────

export function useOpenTasks() {
  return useQuery({ queryKey: queryKeys.tasks.open, queryFn: () => listOpenTasks(db) });
}

/** Terminées depuis le début de la journée (repliées sous la vue Aujourd'hui). */
export function useDoneToday(today: string) {
  const since = startOfDayTimestamp(today);
  return useQuery({ queryKey: queryKeys.tasks.done({ since }), queryFn: () => listDoneTasks(db, { since }) });
}

/** Terminées un jour passé : le bilan de ce jour-là, sur le dashboard. */
export function useDoneOn(day: string, enabled = true) {
  const since = startOfDayTimestamp(day);
  const until = startOfDayTimestamp(addDaysISO(day, 1));
  return useQuery({
    queryKey: queryKeys.tasks.done({ since, until }),
    queryFn: () => listDoneTasks(db, { since, until }),
    enabled,
  });
}

export function useDoneTasks() {
  return useQuery({ queryKey: queryKeys.tasks.done({ recent: true }), queryFn: () => listDoneTasks(db) });
}

/** Tâches rangées dans les blocs de [from, to[ (page Journée), faites comprises. */
export function useTasksInBlocks(range: { from: string; to: string }) {
  return useQuery({
    queryKey: queryKeys.tasks.inBlocks(range.from, range.to),
    queryFn: () => listTasksInBlocks(db, range.from, range.to),
  });
}

export function useProjectTasks(projectId: string) {
  return useQuery({ queryKey: queryKeys.tasks.project(projectId), queryFn: () => listProjectTasks(db, projectId) });
}

export function useSubtasks(parentId: string) {
  return useQuery({ queryKey: queryKeys.tasks.subtasks(parentId), queryFn: () => listSubtasks(db, parentId) });
}

export function useParentCandidates(task: Pick<TaskItem, 'id' | 'projectId' | 'subjectId'>) {
  return useQuery({
    queryKey: queryKeys.tasks.parentCandidates(task.id, task.projectId, task.subjectId),
    queryFn: () => listParentCandidates(db, task),
  });
}

export function useTask(id: string | null) {
  return useQuery({
    queryKey: queryKeys.tasks.detail(id ?? ''),
    queryFn: async () => (id ? ((await getTask(db, id)) ?? null) : null),
    enabled: id !== null,
  });
}

// ─── Écritures ──────────────────────────────────────────────────────────────

/** Les tâches font bouger la progression des projets, le bloc « À surveiller » et le calendrier. */
function invalidateAfterTaskChange(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
  void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
  void queryClient.invalidateQueries({ queryKey: queryKeys.agenda.all });
  // Un bloc de la Journée suit ses tâches (fait quand elles le sont), et un bloc fait coche ses habitudes.
  void queryClient.invalidateQueries({ queryKey: queryKeys.day.all });
  void queryClient.invalidateQueries({ queryKey: queryKeys.habits.all });
}

/** Applique un changement à toutes les listes et fiches en cache, avant la base : rien n'attend. */
function patchCachedTask(queryClient: QueryClient, id: string, patch: Partial<TaskItem>) {
  queryClient.setQueriesData<TaskItem[] | TaskItem | null>({ queryKey: queryKeys.tasks.all }, (data) => {
    if (Array.isArray(data)) return data.map((t) => (t.id === id ? { ...t, ...patch } : t));
    if (data && data.id === id) return { ...data, ...patch };
    return data;
  });
}

export function useCreateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: NewTaskInput) => {
      const id = newId();
      await db.batch([insertTaskStatement(id, input, nowTimestamp())]);
      return id;
    },
    onSuccess: () => invalidateAfterTaskChange(queryClient),
  });
}

export function useUpdateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    // La parente et les sous-tâches suivent (voir updateTaskStatements) : rechargées après coup.
    mutationFn: ({ id, patch }: { id: string; patch: TaskPatch }) => db.batch(updateTaskStatements(id, patch, nowTimestamp())),
    onMutate: async ({ id, patch }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks.all });
      const completedAt = patch.status === undefined ? {} : { completedAt: patch.status === 'done' ? nowTimestamp() : null };
      patchCachedTask(queryClient, id, { ...patch, ...completedAt });
    },
    onSettled: () => invalidateAfterTaskChange(queryClient),
  });
}

/**
 * Fin de l'animation : la tâche est terminée dans les listes en cache (sa ligne effacée disparaît
 * sans laisser de trou), puis en base, avec sa parente et ses sous-tâches (updateTaskStatements).
 * Le toast « Tâche terminée : … » propose « Annuler », qui remet chacune comme avant.
 */
async function commitCompletion(queryClient: QueryClient, task: TaskItem): Promise<void> {
  await queryClient.cancelQueries({ queryKey: queryKeys.tasks.all });
  const now = nowTimestamp();
  queryClient.setQueriesData<TaskItem[] | TaskItem | null>({ queryKey: queryKeys.tasks.all }, (data) => {
    if (Array.isArray(data)) return completeInList(data, task.id, now);
    return data && data.id === task.id ? { ...data, status: 'done', completedAt: now } : data;
  });
  queryClient.setQueryData<TaskItem[]>(queryKeys.tasks.open, (open) => open?.filter((t) => t.status !== 'done'));

  void (async () => {
    try {
      const before = await listTasksAround(db, [task.id]);
      await db.batch(updateTaskStatements(task.id, { status: 'done' }, now));
      toast(`Tâche terminée : ${shorten(task.title)}`, {
        action: {
          label: 'Annuler',
          undo: true,
          onClick: () => {
            const at = nowTimestamp();
            void db
              .batch([...before.map((t) => restoreTaskStatusStatement(t, at)), ...blocksAfterRestoreStatements(before.map((t) => t.id), at)])
              .then(() => invalidateAfterTaskChange(queryClient));
          },
        },
      });
    } catch (error) {
      toast(humanizeError(error), { tone: 'danger' });
    } finally {
      invalidateAfterTaskChange(queryClient);
    }
  })();
}

/**
 * Cocher une tâche : la case se remplit, le titre se barre, puis la ligne s'efface (voir
 * completion-store et rowCompletion) ; la tâche n'est terminée qu'à la fin. Recocher pendant
 * l'animation l'annule. `delay` : plus court dans le panneau d'une tâche, où rien ne s'efface.
 */
export function useCompleteTask() {
  const queryClient = useQueryClient();
  return useCallback(
    (task: TaskItem, delay = COMPLETE_DELAY_MS) => {
      if (isCompleting(task.id)) return cancelCompleting(task.id);
      if (task.status === 'done') return;
      startCompleting(task.id, delay, () => commitCompletion(queryClient, task));
    },
    [queryClient],
  );
}

/** Case d'une tâche : la terminer en douceur, ou la rouvrir tout de suite. */
export function useToggleTask() {
  const complete = useCompleteTask();
  const update = useUpdateTask();
  return (task: TaskItem, delay?: number) => {
    if (task.status === 'done' && !isCompleting(task.id)) update.mutate({ id: task.id, patch: { status: 'todo' } });
    else complete(task, delay);
  };
}

/**
 * Nouvelle place dans l'arbre d'un projet (glisser-déposer, Alt + flèches). La liste du projet est
 * mise à jour tout de suite (parente et ordres), puis relue : compteurs et progression suivent.
 */
export function useMoveTask(projectId: string) {
  const queryClient = useQueryClient();
  const listKey = queryKeys.tasks.project(projectId);
  return useMutation({
    mutationFn: ({ task, placement }: { task: TaskItem; placement: TreePlacement }) =>
      db.batch(placeTaskStatements(task.id, placement, task.parentId, nowTimestamp())),
    onMutate: async ({ task, placement }) => {
      await queryClient.cancelQueries({ queryKey: listKey });
      const orders = new Map(placement.orders.map((o) => [o.id, o.sortOrder]));
      queryClient.setQueryData<TaskItem[]>(listKey, (tasks) =>
        tasks
          ?.map((t) => ({
            ...t,
            parentId: t.id === task.id ? placement.parentId : t.parentId,
            sortOrder: orders.get(t.id) ?? t.sortOrder,
          }))
          .sort((a, b) => a.sortOrder - b.sortOrder),
      );
    },
    onSettled: () => invalidateAfterTaskChange(queryClient),
  });
}

const tasksWord = (count: number) => `${count} tâche${count > 1 ? 's' : ''}`;

/**
 * Même changement sur plusieurs tâches (sélection) : début, deadline, priorité ou « terminées ».
 * « Annuler » remet chaque tâche touchée comme avant, parentes et sous-tâches comprises.
 */
export function useBulkUpdateTasks() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ ids, patch }: { ids: string[]; patch: TaskPatch }) => {
      const before = await listTasksAround(db, ids);
      const now = nowTimestamp();
      await db.batch(ids.flatMap((id) => updateTaskStatements(id, patch, now)));
      return before;
    },
    onSuccess: (before, { ids, patch }) => {
      invalidateAfterTaskChange(queryClient);
      const verb = patch.status === 'done' ? 'terminée' : 'modifiée';
      toast(`${tasksWord(ids.length)} ${verb}${ids.length > 1 ? 's' : ''}.`, {
        action: {
          label: 'Annuler',
          undo: true,
          onClick: () => {
            const now = nowTimestamp();
            void db
              .batch([...before.map((task) => restoreTaskFieldsStatement(task, now)), ...blocksAfterRestoreStatements(before.map((t) => t.id), now)])
              .then(() => invalidateAfterTaskChange(queryClient));
          },
        },
      });
    },
  });
}

/** Suppression de plusieurs tâches (et de leurs sous-tâches) ; « Annuler » les remet toutes. */
export function useBulkDeleteTasks() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ids: string[]) => {
      ids.forEach(cancelCompleting);
      const removed = (await listTasksAround(db, ids)).filter((t) => ids.includes(t.id) || (t.parentId && ids.includes(t.parentId)));
      await db.batch(ids.map((id) => deleteTaskStatement(id)));
      return removed;
    },
    onSuccess: (removed, ids) => {
      invalidateAfterTaskChange(queryClient);
      toast(`${tasksWord(ids.length)} supprimée${ids.length > 1 ? 's' : ''}.`, {
        action: {
          label: 'Annuler',
          undo: true,
          onClick: () => {
            const now = nowTimestamp();
            // Les parentes avant leurs sous-tâches (clé étrangère).
            const ordered = [...removed].sort((a, b) => Number(a.parentId !== null) - Number(b.parentId !== null));
            void db
              .batch(ordered.map((task) => restoreTaskStatement(task, now)))
              .then(() => invalidateAfterTaskChange(queryClient));
          },
        },
      });
    },
  });
}

/**
 * Suppression avec « Annuler » : la tâche part avec ses sous-tâches, et « Annuler » les réinsère
 * toutes à l'identique (la parente d'abord).
 */
export function useDeleteTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (task: TaskItem) => {
      // Supprimée pendant qu'elle s'effaçait : elle ne sera pas terminée.
      cancelCompleting(task.id);
      const subtasks = await listSubtasks(db, task.id);
      await db.batch([deleteTaskStatement(task.id)]);
      return subtasks;
    },
    onSuccess: (subtasks, task) => {
      invalidateAfterTaskChange(queryClient);
      const count = subtasks.length;
      toast(count > 0 ? `Tâche supprimée, avec ${count} sous-tâche${count > 1 ? 's' : ''}.` : 'Tâche supprimée.', {
        action: {
          label: 'Annuler',
          undo: true,
          onClick: () => {
            const now = nowTimestamp();
            void db
              .batch([task, ...subtasks].map((t) => restoreTaskStatement(t, now)))
              .then(() => invalidateAfterTaskChange(queryClient));
          },
        },
      });
    },
  });
}

// ─── Programme du jour (« Je veux travailler… ») ────────────────────────────

/**
 * Enregistre le programme du jour : `ids` y sont, les autres tâches à faire qui y étaient en sortent.
 * « Annuler » remet le programme d'avant. Aucune date n'est touchée.
 */
export function useSaveWorkPlan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ day, ids }: { day: string; ids: string[] }) => {
      const before = await listPlanState(db, day, ids);
      await db.batch(savePlanStatements(day, ids, nowTimestamp()));
      return before;
    },
    onSuccess: (before, { ids }) => {
      invalidateAfterTaskChange(queryClient);
      const count = ids.length;
      toast(count > 0 ? `${tasksWord(count)} au programme d’aujourd’hui.` : 'Programme effacé.', {
        action: {
          label: 'Annuler',
          undo: true,
          onClick: () => {
            const now = nowTimestamp();
            void db
              .batch(before.map((t) => setPlannedOnStatement(t.id, t.plannedOn, now)))
              .then(() => invalidateAfterTaskChange(queryClient));
          },
        },
      });
    },
  });
}

/** Retire une tâche du programme du jour : elle retrouve sa place (ses dates n'ont pas changé). */
export function useUnplanTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (task: TaskItem) => db.batch([setPlannedOnStatement(task.id, null, nowTimestamp())]),
    onMutate: (task) => patchCachedTask(queryClient, task.id, { plannedOn: null }),
    onSettled: () => invalidateAfterTaskChange(queryClient),
    onSuccess: (_, task) =>
      toast('Retirée du programme.', {
        action: {
          label: 'Annuler',
          undo: true,
          onClick: () =>
            void db
              .batch([setPlannedOnStatement(task.id, task.plannedOn, nowTimestamp())])
              .then(() => invalidateAfterTaskChange(queryClient)),
        },
      }),
  });
}
