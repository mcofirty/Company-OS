import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  bindWorkspace,
  DomainError,
  listWorkspaces,
  taskFiles,
  unbindWorkspace,
  type Db,
} from '@company-os/db';
import { claudeTeamLines, planClaudeTeam, setupClaudeTeam } from '@company-os/tools';
import { principalOf, requireRole } from '../auth';

const AgentBody = z.object({ agentId: z.string().min(1).max(80) }).strict();

/**
 * Agents Claude Code (ADR-083, ADR-087) : état des environnements de travail, attribution à un
 * agent, mise en place de l'équipe, fichiers livrés. Lecture pour tout membre ; modification
 * réservée à l'administrateur. Aucun jeton ni chemin interne n'est renvoyé.
 */
export function registerWorkspaces(app: FastifyInstance, db: Db): void {
  const meta = { schemaVersion: 1 };

  app.get('/v1/workspaces', async (req) => {
    const p = principalOf(req);
    return { data: await listWorkspaces(db, p.orgId), meta };
  });

  /** Aperçu de la mise en place (rien n'est créé). */
  app.get('/v1/workspaces/team-plan', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const plan = await planClaudeTeam(db, { orgId: p.orgId });
    return { data: { lines: claudeTeamLines(plan), creates: plan.members.length }, meta };
  });

  app.post('/v1/workspaces/team', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    z.object({})
      .strict()
      .parse(req.body ?? {});
    const out = await setupClaudeTeam(db, {
      orgId: p.orgId,
      adminId: p.userId,
      reason: 'Décidé par l’administrateur depuis le QG',
    });
    return { data: { report: out.report, workspaces: await listWorkspaces(db, p.orgId) }, meta };
  });

  app.post('/v1/workspaces/bind', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const { agentId } = AgentBody.parse(req.body);
    await bindWorkspace(db, { orgId: p.orgId, agentId });
    return { data: await listWorkspaces(db, p.orgId), meta };
  });

  app.post('/v1/workspaces/unbind', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const { agentId } = AgentBody.parse(req.body);
    const agent = await db.agent.findFirst({ where: { id: agentId, orgId: p.orgId } });
    if (!agent) throw new DomainError('NOT_FOUND', 'Agent introuvable');
    const busy = await db.workspaceJob.count({
      where: { agentId, status: { in: ['queued', 'running'] } },
    });
    if (busy > 0) {
      throw new DomainError('CONFLICT', 'Une mission est en cours dans cet environnement');
    }
    await unbindWorkspace(db, agentId);
    return { data: await listWorkspaces(db, p.orgId), meta };
  });

  /** Fichiers livrés par un agent Claude Code pour une mission. */
  app.get('/v1/tasks/:taskId/files', async (req) => {
    const p = principalOf(req);
    const { taskId } = z.object({ taskId: z.uuid() }).parse(req.params);
    const files = await taskFiles(db, p.orgId, taskId);
    return {
      data: files.map((f) => ({
        id: f.id,
        name: f.name,
        mime: f.mime,
        size: f.size,
        createdAt: f.createdAt.toISOString(),
      })),
      meta,
    };
  });

  app.get('/v1/tasks/:taskId/files/:fileId', async (req, reply) => {
    const p = principalOf(req);
    const { taskId, fileId } = z.object({ taskId: z.uuid(), fileId: z.uuid() }).parse(req.params);
    const f = await db.taskFile.findFirst({ where: { id: fileId, taskId, orgId: p.orgId } });
    if (!f) throw new DomainError('NOT_FOUND', 'Fichier introuvable');
    // Toujours en téléchargement, jamais interprété par le navigateur (contenu produit par un agent).
    return reply
      .header('content-type', 'application/octet-stream')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`)
      .send(Buffer.from(f.bytes));
  });
}
