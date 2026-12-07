import type { LoopOutcome } from '@company-os/agents';
import {
  companyMemory,
  delegatedResults,
  feedbackMemory,
  enqueueWorkspaceJob,
  healWorkspaceJob,
  inboxForMission,
  loadRunContext,
  requestCancelWorkspaceJob,
  sessionToContinue,
  teamDirectory,
  workspaceJobByRun,
  workspaceOfAgent,
  WORKSPACE_OFFLINE_MS,
  type Db,
  type WorkspaceLimits,
} from '@company-os/db';
import { buildWorkspacePrompt, buildWorkspaceSystemAppend } from './prompt';

/**
 * Activities du workflow pour un agent Claude Code : le travail est confié à l'environnement de
 * l'agent (file en base), puis son état est interrogé jusqu'au résultat. Aucun appel au modèle
 * ici : le conteneur de l'agent travaille, la passerelle mesure.
 */
export interface WorkspaceDefaults {
  maxTurns: number;
  maxDurationMs: number;
  maxCostMicros: number;
}
export const WORKSPACE_DEFAULTS: WorkspaceDefaults = {
  maxTurns: 200,
  maxDurationMs: 45 * 60_000,
  maxCostMicros: 5_000_000,
};
/** Environnement injoignable : la mission attend ce délai avant d'être remise à plus tard. */
const OFFLINE_GRACE_MS = 10 * 60_000;
/** Marge au-delà de la durée maximale (validations humaines en attente comprises). */
const OVERTIME_MS = 35 * 60_000;

export type WorkspaceCheck = { done: false } | { done: true; outcome: LoopOutcome };

export function workspaceDefaultsFromEnv(env: NodeJS.ProcessEnv): WorkspaceDefaults {
  const num = (k: string): number | null => {
    const v = Number(env[k]);
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  return {
    maxTurns: Math.round(num('WORKSPACE_MAX_TURNS') ?? WORKSPACE_DEFAULTS.maxTurns),
    maxDurationMs: Math.round(
      (num('WORKSPACE_MAX_MINUTES') ?? WORKSPACE_DEFAULTS.maxDurationMs / 60_000) * 60_000,
    ),
    maxCostMicros: Math.round(
      (num('WORKSPACE_MAX_COST_USD') ?? WORKSPACE_DEFAULTS.maxCostMicros / 1e6) * 1e6,
    ),
  };
}

export function createWorkspaceActivities(deps: {
  db: Db;
  defaults?: WorkspaceDefaults;
  now?: () => Date;
}) {
  const { db } = deps;
  const defaults = deps.defaults ?? WORKSPACE_DEFAULTS;
  const now = (): Date => deps.now?.() ?? new Date();

  return {
    /** L'agent de ce run travaille-t-il dans un environnement Claude Code ? */
    async runtimeOf(input: { runId: string }): Promise<'api' | 'workspace'> {
      const run = await db.agentRun.findUniqueOrThrow({
        where: { id: input.runId },
        select: { agentId: true, orgId: true },
      });
      const org = await db.organization.findUniqueOrThrow({
        where: { id: run.orgId },
        select: { mode: true },
      });
      if (org.mode !== 'live') return 'api';
      return (await workspaceOfAgent(db, run.agentId)) ? 'workspace' : 'api';
    },

    /** Met le travail en file pour l'environnement de l'agent (idempotent par run). */
    async startWorkspaceJob(input: { runId: string }): Promise<{ jobId: string }> {
      const existing = await workspaceJobByRun(db, input.runId);
      if (existing) return { jobId: existing.id };
      const ctx = await loadRunContext(db, input.runId);
      const slot = await workspaceOfAgent(db, ctx.agent.id);
      if (!slot) throw new Error('agent sans environnement de travail');
      const [memory, inbox, deps_, team, resume] = await Promise.all([
        Promise.all([
          feedbackMemory(db, ctx.org.id, ctx.agent.id),
          companyMemory(db, {
            orgId: ctx.org.id,
            departmentId: ctx.agent.departmentId,
            excludeTaskId: ctx.task.id,
          }),
        ]).then((m) => m.filter(Boolean).join('\n\n')),
        inboxForMission(db, ctx.org.id, ctx.agent.id),
        ctx.task.dependsOn.length
          ? delegatedResults(db, { orgId: ctx.org.id, taskIds: ctx.task.dependsOn }).then(
              (r) => r.content,
            )
          : Promise.resolve(''),
        teamDirectory(db, ctx.org.id),
        sessionToContinue(db, {
          orgId: ctx.org.id,
          agentId: ctx.agent.id,
          followUpOf: ctx.task.followUpOf,
        }),
      ]);
      const limits: WorkspaceLimits = {
        maxTurns: defaults.maxTurns,
        maxDurationMs: defaults.maxDurationMs,
        // Plafond fixé pour cette mission (estimation + marge), sans jamais dépasser celui du serveur.
        maxCostMicros: Math.min(
          ctx.task.costCapMicros ?? defaults.maxCostMicros,
          defaults.maxCostMicros,
        ),
      };
      const job = await enqueueWorkspaceJob(db, {
        orgId: ctx.org.id,
        slot,
        agentId: ctx.agent.id,
        taskId: ctx.task.id,
        runId: input.runId,
        prompt: buildWorkspacePrompt({
          taskId: ctx.task.id,
          title: ctx.task.title,
          description: ctx.task.description,
          memory,
          inbox,
          dependencies: deps_,
          resumed: false,
        }),
        systemAppend: buildWorkspaceSystemAppend({
          orgName: ctx.org.name,
          agentName: ctx.agent.name,
          title: ctx.agent.title,
          manager: ctx.manager ? `${ctx.manager.name}, ${ctx.manager.title}` : 'le dirigeant',
          goal: ctx.version.goal,
          instructions: ctx.version.instructions,
          team: team
            .filter((a) => a.agentId !== ctx.agent.id)
            .slice(0, 30)
            .map((a) => `${a.name} (${a.title})`),
          slot,
        }),
        model: ctx.version.modelPolicy.model ?? null,
        effort: ctx.version.modelPolicy.effort ?? null,
        limits,
        resumeSessionId: resume,
      });
      return { jobId: job.id };
    },

    /** État du travail : terminé (avec le résultat) ou encore en cours. Surveille aussi les délais. */
    async checkWorkspaceJob(input: { runId: string }): Promise<WorkspaceCheck> {
      const job = await workspaceJobByRun(db, input.runId);
      const run = await db.agentRun.findUniqueOrThrow({
        where: { id: input.runId },
        select: { costMicros: true },
      });
      const base = { steps: job?.turns ?? 0, costMicros: run.costMicros, lastEventId: null };
      if (!job) {
        return {
          done: true,
          outcome: {
            status: 'failed',
            reasonCode: 'TECHNICAL_ERROR',
            summary: 'Travail introuvable pour cette exécution.',
            result: null,
            ...base,
          },
        };
      }
      const t = now().getTime();
      const limits = job.limits as unknown as WorkspaceLimits;
      if (job.status === 'queued' && !job.cancelRequested) {
        const ws = await db.workspace.findUnique({ where: { slot: job.slot } });
        const seen = ws?.lastSeenAt?.getTime() ?? 0;
        const waiting = t - job.createdAt.getTime();
        // Environnement injoignable depuis trop longtemps : la mission sera réessayée plus tard.
        if (t - seen > WORKSPACE_OFFLINE_MS && waiting > OFFLINE_GRACE_MS && job.attempt === 0) {
          await requestCancelWorkspaceJob(db, input.runId, 'WORKSPACE_OFFLINE');
          return {
            done: true,
            outcome: {
              status: 'failed',
              reasonCode: 'WORKSPACE_OFFLINE',
              summary: `L’environnement de travail ${job.slot} ne répond pas (conteneur arrêté ?).`,
              result: null,
              ...base,
            },
          };
        }
        return { done: false };
      }
      if (job.status === 'running') {
        // Filet de sécurité : le runner applique lui-même la durée maximale.
        const started = job.claimedAt?.getTime() ?? t;
        if (t - started > limits.maxDurationMs + OVERTIME_MS && !job.cancelRequested) {
          await requestCancelWorkspaceJob(db, input.runId, 'TIMEOUT');
        }
        return { done: false };
      }
      if (job.status === 'queued') return { done: false };
      // Terminé. Échec « réparable » : nouvelle tentative de l'agent dans la même session.
      if (job.status === 'failed' && (await healWorkspaceJob(db, job.id, now()))) {
        return { done: false };
      }
      const text = job.resultText?.trim() || '(aucun compte rendu)';
      if (job.status === 'succeeded') {
        return {
          done: true,
          outcome: {
            status: 'succeeded',
            result: {
              status: 'completed',
              summary: text.slice(0, 12000),
              verifiedFacts: [],
              followUpTasks: [],
              uncertainty: [],
            },
            ...base,
          },
        };
      }
      const code =
        job.errorCode ??
        (job.status === 'cancelled'
          ? 'TASK_CANCELLED'
          : job.status === 'blocked'
            ? 'AGENT_BLOCKED'
            : 'AGENT_FAILED');
      // Refus de politique et besoins de l'agent : « bloquée » (l'humain décide) ; sinon « échouée ».
      const blocked =
        job.status === 'blocked' ||
        job.status === 'cancelled' ||
        ['BUDGET_EXCEEDED', 'RUN_BUDGET_EXCEEDED', 'KILL_SWITCH', 'TIMEOUT', 'MAX_TURNS'].includes(
          code,
        );
      return {
        done: true,
        outcome: {
          status: blocked ? 'blocked' : 'failed',
          reasonCode: code,
          summary: text,
          result: null,
          ...base,
        },
      };
    },
  };
}
