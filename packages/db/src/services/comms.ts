import { randomUUID } from 'node:crypto';
import type { Db } from '../client';
import { DomainError } from '../errors';

/**
 * Messagerie entre agents : information partagée (contexte, résultat intermédiaire, chemin d'un
 * fichier dans le dossier partagé). Un message ne déclenche aucune exécution ; il est remis à son
 * destinataire au début de sa prochaine mission et lisible à la demande.
 */
const norm = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export async function teamDirectory(db: Db, orgId: string, focus = 'tout') {
  const agents = await db.agent.findMany({
    where: { orgId, deletedAt: null, status: { in: ['active', 'paused'] } },
    select: {
      id: true,
      name: true,
      title: true,
      role: true,
      status: true,
      activity: true,
      managerId: true,
      department: { select: { name: true } },
    },
    orderBy: { name: 'asc' },
    take: 60,
  });
  const ws = await db.workspace.findMany({
    where: { agentId: { in: agents.map((a) => a.id) } },
    select: { agentId: true },
  });
  const f = norm(focus);
  const names = new Map(agents.map((a) => [a.id, a.name]));
  return agents
    .filter((a) => !f || f === 'tout' || norm(`${a.name} ${a.title}`).includes(f))
    .map((a) => ({
      agentId: a.id,
      name: a.name,
      title: a.title,
      department: a.department.name,
      role: a.role,
      status: a.status,
      activity: a.activity,
      manager: a.managerId ? (names.get(a.managerId) ?? null) : null,
      environment: ws.some((w) => w.agentId === a.id) ? 'claude_code' : 'standard',
    }));
}

export async function sendAgentMessage(
  db: Db,
  input: { orgId: string; fromAgentId: string; to: string; text: string; taskId: string | null },
): Promise<{ id: string; to: string }> {
  const text = input.text.trim().slice(0, 4000);
  if (text.length < 2) throw new DomainError('VALIDATION_ERROR', 'Message vide');
  const all = ['tous', 'toutes', 'equipe', 'tout le monde', 'all'].includes(norm(input.to));
  let toAgentId: string | null = null;
  let toName = 'toute l’équipe';
  if (!all) {
    const agents = await db.agent.findMany({
      where: { orgId: input.orgId, deletedAt: null },
      select: { id: true, name: true },
    });
    const n = norm(input.to);
    const found =
      agents.find((a) => a.id === input.to.trim()) ??
      agents.find((a) => norm(a.name) === n) ??
      agents.find((a) => norm(a.name).startsWith(n)) ??
      agents.find((a) => norm(a.name).split(/\s+/).includes(n));
    if (!found) {
      throw new DomainError(
        'NOT_FOUND',
        `Destinataire « ${input.to} » introuvable. Agents : ${agents.map((a) => a.name).join(', ')}`,
      );
    }
    if (found.id === input.fromAgentId) {
      throw new DomainError('VALIDATION_ERROR', 'Un agent ne s’écrit pas à lui-même');
    }
    toAgentId = found.id;
    toName = found.name;
  }
  const id = randomUUID();
  await db.agentMessage.create({
    data: {
      id,
      orgId: input.orgId,
      fromAgentId: input.fromAgentId,
      toAgentId,
      taskId: input.taskId,
      text,
    },
  });
  return { id, to: toName };
}

/** Messages reçus (directs ou à toute l'équipe), des 14 derniers jours ; marque lus si demandé. */
export async function agentInbox(
  db: Db,
  input: { orgId: string; agentId: string; unreadOnly: boolean; markRead: boolean; limit?: number },
) {
  const since = new Date(Date.now() - 14 * 86_400_000);
  const rows = await db.agentMessage.findMany({
    where: {
      orgId: input.orgId,
      createdAt: { gte: since },
      fromAgentId: { not: input.agentId },
      OR: [{ toAgentId: input.agentId }, { toAgentId: null }],
    },
    orderBy: { createdAt: 'desc' },
    take: 60,
  });
  const reads = new Set(
    (
      await db.agentMessageRead.findMany({
        where: { agentId: input.agentId, messageId: { in: rows.map((r) => r.id) } },
        select: { messageId: true },
      })
    ).map((r) => r.messageId),
  );
  const picked = rows
    .filter((r) => !input.unreadOnly || !reads.has(r.id))
    .slice(0, input.limit ?? 20);
  const names = new Map(
    (
      await db.agent.findMany({
        where: { id: { in: [...new Set(picked.map((r) => r.fromAgentId))] } },
        select: { id: true, name: true },
      })
    ).map((a) => [a.id, a.name]),
  );
  if (input.markRead) {
    const fresh = picked.filter((r) => !reads.has(r.id));
    if (fresh.length) {
      await db.agentMessageRead.createMany({
        data: fresh.map((r) => ({ messageId: r.id, agentId: input.agentId })),
        skipDuplicates: true,
      });
    }
  }
  return picked.reverse().map((r) => ({
    id: r.id,
    from: names.get(r.fromAgentId) ?? r.fromAgentId,
    toAll: r.toAgentId === null,
    at: r.createdAt.toISOString(),
    unread: !reads.has(r.id),
    text: r.text,
  }));
}

/** Messages non lus, formatés pour le début d'une mission (puis marqués lus). */
export async function inboxForMission(db: Db, orgId: string, agentId: string): Promise<string> {
  const list = await agentInbox(db, {
    orgId,
    agentId,
    unreadOnly: true,
    markRead: true,
    limit: 10,
  });
  return list
    .map(
      (m) =>
        `- De ${m.from}${m.toAll ? ' (à toute l’équipe)' : ''}, ${m.at.slice(0, 16).replace('T', ' ')} : ${m.text.slice(0, 1500)}`,
    )
    .join('\n');
}
