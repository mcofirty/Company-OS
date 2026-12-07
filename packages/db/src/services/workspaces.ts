import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../client';
import { DomainError } from '../errors';

/**
 * Environnements de travail des agents Claude Code (un conteneur + un volume par environnement).
 * La base reste la source de vérité : un travail (`workspace_jobs`) correspond à une exécution
 * (run) d'une mission ; le runner du conteneur le prend en charge, envoie des battements de cœur
 * et son résultat par la passerelle du worker. Un travail interrompu (conteneur ou serveur
 * redémarré) est remis en file avec sa session, donc repris là où il s'était arrêté.
 */
export const WORKSPACE_STALE_MS = 90_000;
export const WORKSPACE_OFFLINE_MS = 60_000;
export const WORKSPACE_MAX_ATTEMPTS = 3;
const PROGRESS_KEEP = 40;

export interface WorkspaceLimits {
  maxTurns: number;
  maxDurationMs: number;
  maxCostMicros: number;
}
export interface WorkspaceProgress {
  at: string;
  /** tool | note | approval | recovery */
  kind: string;
  label: string;
}

/**
 * Enregistre les environnements configurés sur ce serveur (au démarrage du worker) et retire ceux
 * qui ne le sont plus, s'ils sont libres (un environnement encore attribué reste visible, hors
 * ligne, jusqu'à ce que l'administrateur le libère).
 */
export async function ensureWorkspaces(db: Db, slots: string[]): Promise<void> {
  for (const slot of slots) {
    await db.workspace.upsert({ where: { slot }, create: { slot }, update: {} });
  }
  await db.workspace.deleteMany({ where: { slot: { notIn: slots }, agentId: null } });
}

export async function workspaceOfAgent(db: Db | Tx, agentId: string): Promise<string | null> {
  const w = await db.workspace.findUnique({ where: { agentId }, select: { slot: true } });
  return w?.slot ?? null;
}

/** Donne un environnement libre à un agent (organisation live) : il devient un agent Claude Code. */
export async function bindWorkspace(
  db: Db,
  input: { orgId: string; agentId: string; slot?: string },
): Promise<string> {
  return db.$transaction(async (tx) => {
    const agent = await tx.agent.findFirst({
      where: { id: input.agentId, orgId: input.orgId, deletedAt: null },
    });
    if (!agent) throw new DomainError('NOT_FOUND', 'Agent introuvable');
    const org = await tx.organization.findUniqueOrThrow({ where: { id: input.orgId } });
    if (org.mode !== 'live') {
      throw new DomainError('POLICY_DENIED', 'Agents Claude Code : organisations live seulement');
    }
    const mine = await tx.workspace.findUnique({ where: { agentId: agent.id } });
    if (mine) return mine.slot;
    const free = await tx.workspace.findFirst({
      where: { agentId: null, ...(input.slot ? { slot: input.slot } : {}) },
      orderBy: { slot: 'asc' },
    });
    if (!free) {
      throw new DomainError(
        'CONFLICT',
        input.slot
          ? `Environnement ${input.slot} indisponible`
          : 'Aucun environnement de travail libre (tous sont déjà attribués)',
      );
    }
    await tx.workspace.update({
      where: { slot: free.slot },
      data: { agentId: agent.id, orgId: input.orgId, updatedAt: new Date() },
    });
    return free.slot;
  });
}

export async function unbindWorkspace(db: Db | Tx, agentId: string): Promise<void> {
  await db.workspace.updateMany({
    where: { agentId },
    data: { agentId: null, orgId: null, updatedAt: new Date() },
  });
}

export interface WorkspaceJobInput {
  orgId: string;
  slot: string;
  agentId: string;
  taskId: string;
  runId: string;
  prompt: string;
  systemAppend: string;
  model: string | null;
  effort: string | null;
  limits: WorkspaceLimits;
  resumeSessionId: string | null;
}

/** Met un travail en file pour l'environnement de l'agent (idempotent par exécution). */
export async function enqueueWorkspaceJob(db: Db, input: WorkspaceJobInput) {
  const existing = await db.workspaceJob.findUnique({ where: { runId: input.runId } });
  if (existing) return existing;
  try {
    return await db.workspaceJob.create({
      data: {
        id: randomUUID(),
        orgId: input.orgId,
        slot: input.slot,
        agentId: input.agentId,
        taskId: input.taskId,
        runId: input.runId,
        prompt: input.prompt,
        systemAppend: input.systemAppend,
        model: input.model,
        effort: input.effort,
        limits: input.limits as unknown as object,
        resumeSessionId: input.resumeSessionId,
      },
    });
  } catch {
    // Créé en parallèle par un rejeu de l'activité.
    return db.workspaceJob.findUniqueOrThrow({ where: { runId: input.runId } });
  }
}

/** Session de la dernière mission terminée de la même chaîne (suite de mission, même agent). */
export async function sessionToContinue(
  db: Db,
  input: { orgId: string; agentId: string; followUpOf: string | null },
): Promise<string | null> {
  if (!input.followUpOf) return null;
  const prev = await db.workspaceJob.findFirst({
    where: {
      orgId: input.orgId,
      agentId: input.agentId,
      taskId: input.followUpOf,
      sessionId: { not: null },
    },
    orderBy: { createdAt: 'desc' },
    select: { sessionId: true },
  });
  return prev?.sessionId ?? null;
}

const pushProgress = (prev: unknown, add: WorkspaceProgress[]): WorkspaceProgress[] =>
  [...(Array.isArray(prev) ? (prev as WorkspaceProgress[]) : []), ...add].slice(-PROGRESS_KEEP);

/** Remet en file un travail interrompu (ou l'abandonne après trop d'interruptions). */
async function recoverJob(
  tx: Tx,
  job: {
    id: string;
    attempt: number;
    sessionId: string | null;
    resumeSessionId: string | null;
    progress: unknown;
  },
  now: Date,
  why: string,
): Promise<'requeued' | 'lost'> {
  if (job.attempt >= WORKSPACE_MAX_ATTEMPTS) {
    await tx.workspaceJob.updateMany({
      where: { id: job.id, status: 'running' },
      data: {
        status: 'failed',
        errorCode: 'WORKSPACE_LOST',
        resultText: `Environnement de travail interrompu ${job.attempt} fois pendant cette mission (${why}).`,
        endedAt: now,
      },
    });
    return 'lost';
  }
  await tx.workspaceJob.updateMany({
    where: { id: job.id, status: 'running' },
    data: {
      status: 'queued',
      resumeSessionId: job.sessionId ?? job.resumeSessionId,
      progress: pushProgress(job.progress, [
        { at: now.toISOString(), kind: 'recovery', label: `Reprise après interruption (${why})` },
      ]) as unknown as object,
    },
  });
  return 'requeued';
}

/**
 * Le runner (inactif) demande son prochain travail. Un travail encore « en cours » pour cet
 * environnement est forcément orphelin (le runner a redémarré) : il est repris d'abord.
 */
export async function claimWorkspaceJob(
  db: Db,
  input: {
    slot: string;
    runnerVersion?: string;
    sdkVersion?: string;
    info?: Record<string, unknown>;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  return db.$transaction(async (tx) => {
    await tx.workspace.upsert({
      where: { slot: input.slot },
      create: { slot: input.slot, lastSeenAt: now },
      update: {
        lastSeenAt: now,
        offlineAlertedAt: null,
        ...(input.runnerVersion ? { runnerVersion: input.runnerVersion.slice(0, 40) } : {}),
        ...(input.sdkVersion ? { sdkVersion: input.sdkVersion.slice(0, 40) } : {}),
        ...(input.info ? { info: input.info as object } : {}),
        updatedAt: now,
      },
    });
    for (const orphan of await tx.workspaceJob.findMany({
      where: { slot: input.slot, status: 'running' },
    })) {
      await recoverJob(tx, orphan, now, 'runner redémarré');
    }
    const next = await tx.workspaceJob.findFirst({
      where: { slot: input.slot, status: 'queued', cancelRequested: false },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!next) return null;
    const n = await tx.workspaceJob.updateMany({
      where: { id: next.id, status: 'queued' },
      data: {
        status: 'running',
        claimedAt: now,
        heartbeatAt: now,
        attempt: { increment: 1 },
      },
    });
    if (n.count !== 1) return null;
    return tx.workspaceJob.findUniqueOrThrow({ where: { id: next.id } });
  });
}

/** Battement de cœur d'un travail : étapes visibles, session, tours. Indique s'il faut arrêter. */
export async function heartbeatWorkspaceJob(
  db: Db,
  input: {
    jobId: string;
    slot: string;
    progress?: { kind: string; label: string }[];
    sessionId?: string | null;
    turns?: number;
    now?: Date;
  },
): Promise<{ cancel: boolean; reason: string | null }> {
  const now = input.now ?? new Date();
  const job = await db.workspaceJob.findFirst({ where: { id: input.jobId, slot: input.slot } });
  if (!job) return { cancel: true, reason: 'JOB_UNKNOWN' };
  if (job.status !== 'running') return { cancel: true, reason: 'JOB_NOT_RUNNING' };
  const add = (input.progress ?? []).slice(0, 20).map((p) => ({
    at: now.toISOString(),
    kind: p.kind.slice(0, 16),
    label: p.label.replace(/\s+/g, ' ').slice(0, 140),
  }));
  await db.workspaceJob.update({
    where: { id: job.id },
    data: {
      heartbeatAt: now,
      ...(add.length ? { progress: pushProgress(job.progress, add) as unknown as object } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId.slice(0, 80) } : {}),
      ...(typeof input.turns === 'number' ? { turns: Math.max(job.turns, input.turns) } : {}),
    },
  });
  await db.workspace.updateMany({
    where: { slot: input.slot },
    data: { lastSeenAt: now, offlineAlertedAt: null },
  });
  // Cause posée par la plateforme (budget, pause, délai) : transmise telle quelle au runner.
  if (job.cancelRequested) return { cancel: true, reason: job.errorCode ?? 'TASK_CANCELLED' };
  const [task, org, agent] = await Promise.all([
    db.task.findUnique({ where: { id: job.taskId }, select: { status: true } }),
    db.organization.findUnique({ where: { id: job.orgId }, select: { killSwitch: true } }),
    db.agent.findUnique({ where: { id: job.agentId }, select: { deletedAt: true } }),
  ]);
  if (!task || task.status === 'cancelled' || agent?.deletedAt) {
    return { cancel: true, reason: 'TASK_CANCELLED' };
  }
  if (org?.killSwitch) return { cancel: true, reason: 'KILL_SWITCH' };
  return { cancel: false, reason: null };
}

/** Résultat final déclaré par le runner (une seule fois : un second envoi est ignoré). */
export async function completeWorkspaceJob(
  db: Db,
  input: {
    jobId: string;
    slot: string;
    status: 'succeeded' | 'failed' | 'blocked' | 'cancelled';
    resultText: string;
    errorCode?: string | null;
    sessionId?: string | null;
    turns?: number;
    now?: Date;
  },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const n = await db.workspaceJob.updateMany({
    where: { id: input.jobId, slot: input.slot, status: 'running' },
    data: {
      status: input.status,
      resultStatus: input.status,
      resultText: input.resultText.slice(0, 12000),
      errorCode: input.errorCode ? input.errorCode.slice(0, 40) : null,
      ...(input.sessionId ? { sessionId: input.sessionId.slice(0, 80) } : {}),
      ...(typeof input.turns === 'number' ? { turns: input.turns } : {}),
      heartbeatAt: now,
      endedAt: now,
    },
  });
  await db.workspace.updateMany({ where: { slot: input.slot }, data: { lastSeenAt: now } });
  return n.count === 1;
}

export async function workspaceJobByRun(db: Db, runId: string) {
  return db.workspaceJob.findUnique({ where: { runId } });
}

/** Travail en cours d'un environnement (autorise les appels au modèle de ce conteneur). */
export async function runningJobOfSlot(db: Db, slot: string) {
  return db.workspaceJob.findFirst({ where: { slot, status: 'running' } });
}

/** Numéro d'appel au modèle, unique par travail (appels parallèles compris). */
export async function nextLlmStep(db: Db, jobId: string): Promise<number> {
  const j = await db.workspaceJob.update({
    where: { id: jobId },
    data: { llmSeq: { increment: 1 } },
    select: { llmSeq: true },
  });
  return j.llmSeq;
}

/** Arrêt demandé (mission annulée, délai dépassé) : le runner l'apprend au battement suivant. */
export async function requestCancelWorkspaceJob(
  db: Db,
  runId: string,
  code: string | null = null,
): Promise<void> {
  const now = new Date();
  if (code) {
    await db.workspaceJob.updateMany({
      where: { runId, status: { in: ['queued', 'running'] }, errorCode: null },
      data: { errorCode: code },
    });
  }
  // Pas encore pris en charge : annulé tout de suite.
  await db.workspaceJob.updateMany({
    where: { runId, status: 'queued' },
    data: { status: 'cancelled', resultStatus: 'cancelled', cancelRequested: true, endedAt: now },
  });
  await db.workspaceJob.updateMany({
    where: { runId, status: 'running' },
    data: { cancelRequested: true },
  });
}

/**
 * Surveillance (horloge du worker) : un travail « en cours » sans battement de cœur est remis en
 * file (reprise de session) ou abandonné après trop d'interruptions.
 */
export async function reapWorkspaceJobs(
  db: Db,
  now = new Date(),
): Promise<{ requeued: number; lost: number }> {
  const stale = await db.workspaceJob.findMany({
    where: { status: 'running', heartbeatAt: { lt: new Date(now.getTime() - WORKSPACE_STALE_MS) } },
  });
  let requeued = 0;
  let lost = 0;
  for (const job of stale) {
    const r = await db.$transaction((tx) => recoverJob(tx, job, now, 'plus de signal'));
    if (r === 'requeued') requeued++;
    else lost++;
  }
  return { requeued, lost };
}

/** Codes d'échec qu'une nouvelle tentative de l'agent peut résoudre (pas un refus de politique). */
export const HEALABLE_CODES = new Set(['AGENT_FAILED', 'SDK_ERROR', 'MAX_TURNS', 'NO_RESULT']);
export const MAX_HEAL_ATTEMPTS = 2;

/**
 * Auto-réparation : un travail en échec « réparable » est relancé dans la MÊME session avec une
 * consigne de diagnostic (2 fois au plus). Renvoie true si une nouvelle tentative est lancée.
 */
export async function healWorkspaceJob(db: Db, jobId: string, now = new Date()): Promise<boolean> {
  const job = await db.workspaceJob.findUnique({ where: { id: jobId } });
  if (!job || job.status !== 'failed' || job.cancelRequested) return false;
  if (!HEALABLE_CODES.has(job.errorCode ?? '') || job.healAttempts >= MAX_HEAL_ATTEMPTS) {
    return false;
  }
  const why = (job.resultText ?? 'cause inconnue').slice(0, 1500);
  const n = await db.workspaceJob.updateMany({
    where: { id: job.id, status: 'failed', healAttempts: job.healAttempts },
    data: {
      status: 'queued',
      healAttempts: { increment: 1 },
      attempt: 0,
      resumeSessionId: job.sessionId ?? job.resumeSessionId,
      resultStatus: null,
      resultText: null,
      errorCode: null,
      endedAt: null,
      prompt: [
        `Ta tentative précédente sur cette mission n'a pas abouti (${job.errorCode}).`,
        `Dernier état constaté : ${why}`,
        '',
        'Reprends-la autrement :',
        '1. Vérifie l’état réel de ton dossier de travail et relis l’erreur exacte.',
        '2. Identifie la cause, cherche une solution (documentation, recherche web) et corrige.',
        '3. Si la même approche échoue encore, change d’approche plutôt que de la répéter.',
        'Termine en appelant mcp__hq__submit_result (completed, ou blocked en expliquant précisément ce qui manque).',
      ].join('\n'),
      progress: pushProgress(job.progress, [
        {
          at: now.toISOString(),
          kind: 'recovery',
          label: `Nouvelle tentative automatique ${job.healAttempts + 1}/${MAX_HEAL_ATTEMPTS} après un échec`,
        },
      ]) as unknown as object,
    },
  });
  return n.count === 1;
}

/* ---------- fichiers livrés ---------- */

export const TASK_FILE_LIMITS = { count: 5, bytes: 5 * 1024 * 1024 } as const;

export async function saveTaskFile(
  db: Db,
  input: { orgId: string; taskId: string; name: string; mime: string; bytes: Buffer },
): Promise<void> {
  if (input.bytes.length > TASK_FILE_LIMITS.bytes) {
    throw new DomainError('VALIDATION_ERROR', 'Fichier trop lourd (5 Mo maximum)');
  }
  const count = await db.taskFile.count({ where: { orgId: input.orgId, taskId: input.taskId } });
  if (count >= TASK_FILE_LIMITS.count) {
    throw new DomainError('VALIDATION_ERROR', 'Trop de fichiers pour cette mission (5 maximum)');
  }
  await db.taskFile.create({
    data: {
      id: randomUUID(),
      orgId: input.orgId,
      taskId: input.taskId,
      name: input.name.replace(/[^\p{L}\p{N} ._-]+/gu, '_').slice(0, 120) || 'fichier',
      mime: input.mime.slice(0, 100),
      size: input.bytes.length,
      bytes: new Uint8Array(input.bytes),
    },
  });
}

export async function taskFiles(db: Db, orgId: string, taskId: string) {
  return db.taskFile.findMany({
    where: { orgId, taskId },
    orderBy: { createdAt: 'asc' },
    take: TASK_FILE_LIMITS.count,
  });
}

/* ---------- supervision ---------- */

export interface WorkspaceView {
  slot: string;
  online: boolean;
  lastSeenAt: string | null;
  runnerVersion: string | null;
  sdkVersion: string | null;
  agent: { id: string; name: string; title: string; status: string } | null;
  job: {
    taskId: string;
    title: string;
    status: string;
    startedAt: string | null;
    turns: number;
    lastStep: string | null;
    attempt: number;
  } | null;
  /** 30 derniers jours. */
  stats: {
    missions: number;
    succeeded: number;
    failed: number;
    avgDurationMs: number | null;
    costMicros: number;
    inputTokens: number;
    outputTokens: number;
    recoveries: number;
  };
}

/** État des environnements visibles par une organisation (les siens et ceux encore libres). */
export async function listWorkspaces(
  db: Db,
  orgId: string,
  now = new Date(),
): Promise<WorkspaceView[]> {
  const rows = await db.workspace.findMany({
    where: { OR: [{ orgId }, { agentId: null }] },
    orderBy: { slot: 'asc' },
  });
  const agents = await db.agent.findMany({
    where: { id: { in: rows.map((r) => r.agentId).filter((x): x is string => !!x) } },
    select: { id: true, name: true, title: true, status: true },
  });
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const out: WorkspaceView[] = [];
  for (const w of rows) {
    const agent = agents.find((a) => a.id === w.agentId) ?? null;
    const [current, jobs] = await Promise.all([
      db.workspaceJob.findFirst({
        where: { slot: w.slot, orgId, status: { in: ['queued', 'running'] } },
        orderBy: { createdAt: 'asc' },
      }),
      db.workspaceJob.findMany({
        where: { slot: w.slot, orgId, createdAt: { gte: since } },
        select: {
          status: true,
          runId: true,
          attempt: true,
          claimedAt: true,
          endedAt: true,
        },
      }),
    ]);
    const task = current
      ? await db.task.findUnique({ where: { id: current.taskId }, select: { title: true } })
      : null;
    const runs = jobs.length
      ? await db.agentRun.findMany({
          where: { id: { in: jobs.map((j) => j.runId) } },
          select: { costMicros: true, inputTokens: true, outputTokens: true },
        })
      : [];
    const done = jobs.filter((j) => j.status === 'succeeded' && j.claimedAt && j.endedAt);
    const steps = Array.isArray(current?.progress)
      ? (current.progress as unknown as WorkspaceProgress[])
      : [];
    out.push({
      slot: w.slot,
      online: !!w.lastSeenAt && now.getTime() - w.lastSeenAt.getTime() < WORKSPACE_OFFLINE_MS,
      lastSeenAt: w.lastSeenAt?.toISOString() ?? null,
      runnerVersion: w.runnerVersion,
      sdkVersion: w.sdkVersion,
      agent,
      job: current
        ? {
            taskId: current.taskId,
            title: task?.title ?? '',
            status: current.status,
            startedAt: current.claimedAt?.toISOString() ?? null,
            turns: current.turns,
            lastStep: steps.at(-1)?.label ?? null,
            attempt: current.attempt,
          }
        : null,
      stats: {
        missions: jobs.filter((j) => !['queued', 'running'].includes(j.status)).length,
        succeeded: jobs.filter((j) => j.status === 'succeeded').length,
        failed: jobs.filter((j) => j.status === 'failed' || j.status === 'blocked').length,
        avgDurationMs: done.length
          ? Math.round(
              done.reduce((s, j) => s + (j.endedAt!.getTime() - j.claimedAt!.getTime()), 0) /
                done.length,
            )
          : null,
        costMicros: runs.reduce((s, r) => s + r.costMicros, 0),
        inputTokens: runs.reduce((s, r) => s + r.inputTokens, 0),
        outputTokens: runs.reduce((s, r) => s + r.outputTokens, 0),
        recoveries: jobs.reduce((s, j) => s + Math.max(0, j.attempt - 1), 0),
      },
    });
  }
  return out;
}

/**
 * Environnements attribués, hors ligne depuis plus d'une minute, pas encore signalés : renvoyés
 * une seule fois (alerte poussée sur la messagerie).
 */
export async function workspacesNewlyOffline(db: Db, orgId: string, now = new Date()) {
  const rows = await db.workspace.findMany({
    where: {
      orgId,
      agentId: { not: null },
      offlineAlertedAt: null,
      lastSeenAt: { lt: new Date(now.getTime() - 3 * WORKSPACE_OFFLINE_MS) },
    },
  });
  const out: { slot: string; orgId: string; agentId: string }[] = [];
  for (const w of rows) {
    const n = await db.workspace.updateMany({
      where: { slot: w.slot, offlineAlertedAt: null },
      data: { offlineAlertedAt: now },
    });
    if (n.count === 1 && w.orgId && w.agentId) {
      out.push({ slot: w.slot, orgId: w.orgId, agentId: w.agentId });
    }
  }
  return out;
}
