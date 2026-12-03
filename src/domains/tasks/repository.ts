import { sqlDaysModifier } from '@/core/dates';
import type { Db, SqlValue, Statement } from '@/core/db';
import { blocksFollowTasksStatement } from '@/domains/day/repository';
import { exclusiveAttachment, type NewTaskInput, type TaskItem, type TaskPatch, type TreePlacement } from './model';

const COLUMNS = `
  t.id, t.project_id, p.name AS project_name, COALESCE(p.color, pt.color) AS project_color,
  t.title, t.notes, t.status, t.priority, t.scheduled_date, t.due_date, t.estimate_min,
  t.sort_order, t.completed_at, t.created_at, t.parent_id, par.title AS parent_title, t.planned_on,
  t.subject_id, s.name AS subject_name, s.color AS subject_color, t.course_event, t.block_id, blk.date AS block_date,
  (SELECT COUNT(*) FROM tasks c WHERE c.parent_id = t.id) AS subtasks_total,
  (SELECT COUNT(*) FROM tasks c WHERE c.parent_id = t.id AND c.status = 'done') AS subtasks_done`;

const FROM = `
  FROM tasks t
  LEFT JOIN tasks par ON par.id = t.parent_id
  LEFT JOIN projects p ON p.id = t.project_id
  LEFT JOIN project_types pt ON pt.id = p.type_id
  LEFT JOIN subjects s ON s.id = t.subject_id
  LEFT JOIN day_blocks blk ON blk.id = t.block_id`;

/** Tâches d'un projet clos ou archivé : visibles dans sa fiche, jamais dans les vues globales. */
const IN_OPEN_PROJECT = `(p.id IS NULL OR (p.status NOT IN ('done', 'cancelled') AND p.archived_at IS NULL))`;

/** Toutes les tâches à faire : source unique des vues Aujourd'hui, 7 jours, Retard, Prioritaires, Toutes. */
export function listOpenTasks(db: Db): Promise<TaskItem[]> {
  return db.query<TaskItem>(
    `SELECT ${COLUMNS} ${FROM}
     WHERE t.status <> 'done' AND ${IN_OPEN_PROJECT}
     ORDER BY t.sort_order`,
  );
}

/** Tâches terminées, les plus récentes d'abord (depuis `since` et avant `until` si fournis). */
export function listDoneTasks(
  db: Db,
  options: { since?: string; until?: string; limit?: number } = {},
): Promise<TaskItem[]> {
  const params: SqlValue[] = [];
  let where = `t.status = 'done'`;
  if (options.since) {
    where += ' AND t.completed_at >= ?';
    params.push(options.since);
  }
  if (options.until) {
    where += ' AND t.completed_at < ?';
    params.push(options.until);
  }
  params.push(options.limit ?? 200);
  return db.query<TaskItem>(
    `SELECT ${COLUMNS} ${FROM} WHERE ${where} ORDER BY t.completed_at DESC LIMIT ?`,
    params,
  );
}

/** Tâches rangées dans les blocs de [from, to[, faites ou non : ce que montrent les blocs de la Journée. */
export function listTasksInBlocks(db: Db, from: string, to: string): Promise<TaskItem[]> {
  return db.query<TaskItem>(
    `SELECT ${COLUMNS} ${FROM} WHERE blk.date >= ? AND blk.date < ? ORDER BY t.status = 'done', t.sort_order`,
    [from, to],
  );
}

export function listProjectTasks(db: Db, projectId: string): Promise<TaskItem[]> {
  return db.query<TaskItem>(`SELECT ${COLUMNS} ${FROM} WHERE t.project_id = ? ORDER BY t.sort_order`, [projectId]);
}

/** Sous-tâches d'une tâche, dans l'ordre manuel. */
export function listSubtasks(db: Db, parentId: string): Promise<TaskItem[]> {
  return db.query<TaskItem>(`SELECT ${COLUMNS} ${FROM} WHERE t.parent_id = ? ORDER BY t.sort_order`, [parentId]);
}

/**
 * Tâches qui peuvent accueillir `task` comme sous-tâche : du premier niveau, ouvertes, dans le même
 * projet ou la même matière (ou libres, pour une tâche libre), sauf elle-même. Voir aussi canBeParentOf.
 */
export function listParentCandidates(db: Db, task: Pick<TaskItem, 'id' | 'projectId' | 'subjectId'>): Promise<TaskItem[]> {
  return db.query<TaskItem>(
    `SELECT ${COLUMNS} ${FROM}
     WHERE t.parent_id IS NULL AND t.status <> 'done' AND t.project_id IS ? AND t.subject_id IS ? AND t.id <> ?
     ORDER BY t.sort_order`,
    [task.projectId, task.subjectId, task.id],
  );
}

/**
 * État avant une action groupée : les tâches choisies, leurs sous-tâches et leurs parentes
 * (qu'une action peut terminer ou rouvrir en cascade). De quoi tout remettre avec « Annuler ».
 */
export function listTasksAround(db: Db, ids: string[]): Promise<TaskItem[]> {
  const marks = ids.map(() => '?').join(', ');
  return db.query<TaskItem>(
    `SELECT ${COLUMNS} ${FROM}
     WHERE t.id IN (${marks}) OR t.parent_id IN (${marks})
        OR t.id IN (SELECT parent_id FROM tasks WHERE id IN (${marks}))`,
    [...ids, ...ids, ...ids],
  );
}

export function getTask(db: Db, id: string): Promise<TaskItem | undefined> {
  return db.queryOne<TaskItem>(`SELECT ${COLUMNS} ${FROM} WHERE t.id = ?`, [id]);
}

/**
 * Nouvelle tâche, placée en fin de liste de son projet (ou de sa matière, ou des tâches libres). Une
 * sous-tâche se place après ses sœurs et prend le projet et la matière de sa parente, quels que soient
 * `input.projectId` et `input.subjectId`.
 */
export function insertTaskStatement(id: string, input: NewTaskInput, now: string): Statement {
  const parentId = input.parentId ?? null;
  const subjectId = input.subjectId ?? null;
  const projectId = subjectId ? null : input.projectId;
  const project = parentId ? '(SELECT project_id FROM tasks WHERE id = ?)' : '?';
  const subject = parentId ? '(SELECT subject_id FROM tasks WHERE id = ?)' : '?';
  const order = parentId
    ? 'COALESCE((SELECT MAX(sort_order) FROM tasks WHERE parent_id = ?), 0) + 1'
    : 'COALESCE((SELECT MAX(sort_order) FROM tasks WHERE project_id IS ? AND subject_id IS ?), 0) + 1';
  return {
    sql: `INSERT INTO tasks
            (id, project_id, subject_id, parent_id, title, notes, status, priority, scheduled_date, due_date,
             estimate_min, sort_order, created_at, updated_at, course_event)
          VALUES (?, ${project}, ${subject}, ?, ?, ?, 'todo', ?, ?, ?, ?, ${order}, ?, ?, ?)`,
    params: [
      id,
      parentId ?? projectId,
      parentId ?? subjectId,
      parentId,
      input.title.trim(),
      input.notes?.trim() || null,
      input.priority,
      input.scheduledDate,
      input.dueDate,
      input.estimateMin,
      ...(parentId ? [parentId] : [projectId, subjectId]),
      now,
      now,
      parentId ? null : (input.courseEvent ?? null),
    ],
  };
}

/** Réinsère une tâche supprimée à l'identique (annulation). */
export function restoreTaskStatement(task: TaskItem, now: string): Statement {
  return {
    sql: `INSERT INTO tasks
            (id, project_id, subject_id, parent_id, title, notes, status, priority, scheduled_date, due_date,
             estimate_min, sort_order, completed_at, planned_on, block_id, created_at, updated_at, course_event)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM day_blocks WHERE id = ?), ?, ?, ?)`,
    params: [
      task.id,
      task.projectId,
      task.subjectId,
      task.parentId,
      task.title,
      task.notes,
      task.status,
      task.priority,
      task.scheduledDate,
      task.dueDate,
      task.estimateMin,
      task.sortOrder,
      task.completedAt,
      task.plannedOn,
      task.blockId,
      task.createdAt,
      now,
      task.courseEvent ?? null,
    ],
  };
}

const PATCH_COLUMNS: Record<keyof TaskPatch, string> = {
  title: 'title',
  notes: 'notes',
  projectId: 'project_id',
  subjectId: 'subject_id',
  courseEvent: 'course_event',
  parentId: 'parent_id',
  status: 'status',
  priority: 'priority',
  scheduledDate: 'scheduled_date',
  dueDate: 'due_date',
  estimateMin: 'estimate_min',
};

export function updateTaskStatement(id: string, patch: TaskPatch, now: string): Statement {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  for (const key of Object.keys(patch) as (keyof TaskPatch)[]) {
    sets.push(`${PATCH_COLUMNS[key]} = ?`);
    params.push(patch[key] ?? null);
  }
  if (patch.status !== undefined) {
    sets.push('completed_at = ?');
    params.push(patch.status === 'done' ? now : null);
  }
  sets.push('updated_at = ?');
  params.push(now);
  return { sql: `UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`, params: [...params, id] };
}

/**
 * Une modification et ce qu'elle entraîne pour la parente et les sous-tâches, dans le même lot.
 * Tout est écrit en SQL à partir des identifiants : rien ne dépend de ce qu'affiche l'écran.
 * - Terminer une tâche termine ses sous-tâches ; terminer la dernière sous-tâche ouverte termine la parente.
 * - Rouvrir une sous-tâche rouvre sa parente.
 * - Changer de projet ou de matière : les sous-tâches suivent ; une sous-tâche qui quitte le projet (ou la
 *   matière) de sa parente s'en détache. Choisir une matière retire le projet, et l'inverse.
 * - Devenir sous-tâche : on rejoint le projet et la matière de sa parente (rouverte si besoin).
 */
export function updateTaskStatements(id: string, requested: TaskPatch, now: string): Statement[] {
  const patch = exclusiveAttachment(requested);
  const statements = [updateTaskStatement(id, patch, now)];
  const parentOf = '(SELECT parent_id FROM tasks WHERE id = ?)';
  const reopenParentIfOpenChild = {
    sql: `UPDATE tasks SET status = 'todo', completed_at = NULL, updated_at = ?
          WHERE id = ${parentOf} AND status = 'done'
            AND EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = tasks.id AND c.status <> 'done')`,
    params: [now, id],
  };

  // Les tâches dont le statut a pu changer : elle, ses sous-tâches, sa parente. Leurs blocs de la Journée suivent.
  const touched = { sql: `SELECT id FROM tasks WHERE id = ? OR parent_id = ? OR id = ${parentOf}`, params: [id, id, id] };
  if (patch.status === 'done') {
    statements.push(
      {
        sql: `UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ? WHERE parent_id = ? AND status <> 'done'`,
        params: [now, now, id],
      },
      {
        sql: `UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ?
              WHERE id = ${parentOf} AND status <> 'done'
                AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = tasks.id AND c.status <> 'done')`,
        params: [now, now, id],
      },
      blocksFollowTasksStatement(true, touched, now),
    );
  } else if (patch.status !== undefined) {
    statements.push(reopenParentIfOpenChild, blocksFollowTasksStatement(false, touched, now));
  }

  if (patch.projectId !== undefined || patch.subjectId !== undefined) {
    if (patch.projectId !== undefined) {
      statements.push({ sql: 'UPDATE tasks SET project_id = ?, updated_at = ? WHERE parent_id = ?', params: [patch.projectId, now, id] });
    }
    if (patch.subjectId !== undefined) {
      statements.push({ sql: 'UPDATE tasks SET subject_id = ?, updated_at = ? WHERE parent_id = ?', params: [patch.subjectId, now, id] });
    }
    statements.push({
      sql: `UPDATE tasks SET parent_id = NULL
            WHERE id = ? AND parent_id IS NOT NULL
              AND ((SELECT p.project_id FROM tasks p WHERE p.id = tasks.parent_id) IS NOT project_id
                OR (SELECT p.subject_id FROM tasks p WHERE p.id = tasks.parent_id) IS NOT subject_id)`,
      params: [id],
    });
  }

  if (patch.parentId) {
    statements.push(
      {
        // Elle rejoint le projet et la matière de sa parente, après ses nouvelles sœurs.
        sql: `UPDATE tasks SET project_id = (SELECT p.project_id FROM tasks p WHERE p.id = ?),
                subject_id = (SELECT p.subject_id FROM tasks p WHERE p.id = ?),
                sort_order = COALESCE((SELECT MAX(s.sort_order) FROM tasks s WHERE s.parent_id = ? AND s.id <> ?), 0) + 1
              WHERE id = ?`,
        params: [patch.parentId, patch.parentId, patch.parentId, id, id],
      },
      reopenParentIfOpenChild,
    );
  } else if (patch.parentId === null) {
    // Sortie de sa parente : en fin de liste de son projet.
    statements.push({
      sql: `UPDATE tasks SET sort_order =
              COALESCE((SELECT MAX(s.sort_order) FROM tasks s
                        WHERE s.project_id IS tasks.project_id AND s.subject_id IS tasks.subject_id AND s.id <> tasks.id), 0) + 1
            WHERE id = ?`,
      params: [id],
    });
  }
  return statements;
}

/**
 * Glisser dans le calendrier : le début et la deadline se décalent d'autant (une tâche du début à la
 * deadline garde sa durée) ; une date absente le reste.
 */
export function shiftTaskDatesStatement(id: string, days: number, now: string): Statement {
  const modifier = sqlDaysModifier(days);
  return {
    sql: `UPDATE tasks SET scheduled_date = date(scheduled_date, ?), due_date = date(due_date, ?), updated_at = ? WHERE id = ?`,
    params: [modifier, modifier, now, id],
  };
}

/** Remet les champs qu'une action groupée peut changer, sans cascade : annulation. */
export function restoreTaskFieldsStatement(task: TaskItem, now: string): Statement {
  return {
    sql: `UPDATE tasks SET status = ?, completed_at = ?, priority = ?, scheduled_date = ?, due_date = ?, updated_at = ?
          WHERE id = ?`,
    params: [task.status, task.completedAt, task.priority, task.scheduledDate, task.dueDate, now, task.id],
  };
}

// ─── Programme du jour (« Je veux travailler… ») ────────────────────────────

/** Jour de programme des tâches que change un nouveau programme : de quoi tout remettre avec « Annuler ». */
export function listPlanState(db: Db, day: string, ids: string[]): Promise<{ id: string; plannedOn: string | null }[]> {
  const marks = ids.map(() => '?').join(', ');
  return db.query(
    `SELECT id, planned_on FROM tasks
     WHERE (planned_on = ? AND status <> 'done')${ids.length > 0 ? ` OR id IN (${marks})` : ''}`,
    [day, ...ids],
  );
}

/**
 * Nouveau programme pour `day` : les tâches `ids` y sont, les autres tâches à faire qui y étaient
 * en sortent (une tâche déjà terminée le garde : c'est le bilan du jour). Aucune date n'est touchée.
 */
export function savePlanStatements(day: string, ids: string[], now: string): Statement[] {
  const marks = ids.map(() => '?').join(', ');
  const statements: Statement[] = [
    {
      sql: `UPDATE tasks SET planned_on = NULL, updated_at = ?
            WHERE planned_on = ? AND status <> 'done'${ids.length > 0 ? ` AND id NOT IN (${marks})` : ''}`,
      params: [now, day, ...ids],
    },
  ];
  if (ids.length > 0) {
    statements.push({ sql: `UPDATE tasks SET planned_on = ?, updated_at = ? WHERE id IN (${marks})`, params: [day, now, ...ids] });
  }
  return statements;
}

/** Jour de programme d'une tâche : la retirer du programme (`null`), ou l'y remettre (annulation). */
export function setPlannedOnStatement(id: string, plannedOn: string | null, now: string): Statement {
  return { sql: 'UPDATE tasks SET planned_on = ?, updated_at = ? WHERE id = ?', params: [plannedOn, now, id] };
}

/** Remet le statut d'une tâche (et sa date de fin) : annuler « Tâche terminée ». */
export function restoreTaskStatusStatement(task: Pick<TaskItem, 'id' | 'status' | 'completedAt'>, now: string): Statement {
  return {
    sql: 'UPDATE tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?',
    params: [task.status, task.completedAt, now, task.id],
  };
}

/** Après « Annuler » (tâches remises comme avant) : leurs blocs de la Journée suivent, dans un sens ou dans l'autre. */
export function blocksAfterRestoreStatements(taskIds: string[], now: string): Statement[] {
  if (taskIds.length === 0) return [];
  const touched = { sql: taskIds.map(() => '?').join(', '), params: taskIds };
  return [blocksFollowTasksStatement(true, touched, now), blocksFollowTasksStatement(false, touched, now)];
}

/**
 * Nouvelle place dans l'arbre d'un projet (glisser-déposer, Alt + flèches) : la parente si elle change
 * (avec ce que cela entraîne, voir updateTaskStatements), puis les ordres, dans le même lot.
 */
export function placeTaskStatements(
  id: string,
  placement: TreePlacement,
  currentParentId: string | null,
  now: string,
): Statement[] {
  const parent = placement.parentId === currentParentId ? [] : updateTaskStatements(id, { parentId: placement.parentId }, now);
  return [...parent, ...sortOrderStatements(placement.orders, now)];
}

export function sortOrderStatements(updates: { id: string; sortOrder: number }[], now: string): Statement[] {
  return updates.map((u) => ({
    sql: 'UPDATE tasks SET sort_order = ?, updated_at = ? WHERE id = ?',
    params: [u.sortOrder, now, u.id],
  }));
}

export function deleteTaskStatement(id: string): Statement {
  return { sql: 'DELETE FROM tasks WHERE id = ?', params: [id] };
}
