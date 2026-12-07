import { randomBytes, randomUUID } from 'node:crypto';
import { OPEN_TASK_STATUSES, toolAction, toolById } from '@company-os/contracts';
import type { Db } from '../client';
import { DomainError } from '../errors';

/**
 * Messagerie multi-canal (Telegram, WhatsApp, Messenger) : état des conversations, commandes
 * (/agents, /missions, /budget), briefing du matin, suivi en direct, liens WhatsApp/Messenger et
 * boîte d'entrée des webhooks. Identifiant de conversation : brut pour Telegram (compatibilité),
 * préfixé « wa: » (WhatsApp) ou « fb: » (Messenger).
 */
export type MessagingChannel = 'telegram' | 'whatsapp' | 'messenger';
export const channelOfChat = (chatId: string): MessagingChannel =>
  chatId.startsWith('wa:') ? 'whatsapp' : chatId.startsWith('fb:') ? 'messenger' : 'telegram';

/* ---------- état de conversation ---------- */

export async function getChatState(db: Db, orgId: string, chatId: string) {
  const s = await db.chatState.findUnique({ where: { chatId } });
  if (s && s.orgId === orgId) return s;
  // Premier briefing le lendemain (pas d'envoi immédiat à la liaison).
  const today = localClock(new Date(), 'Europe/Paris').day;
  return db.chatState.upsert({
    where: { chatId },
    create: { chatId, orgId, lastBriefingOn: today },
    update: { orgId, agentId: null, awaiting: null, fresh: false },
  });
}

export async function updateChatState(
  db: Db,
  orgId: string,
  chatId: string,
  data: {
    agentId?: string | null;
    awaiting?: string | null;
    fresh?: boolean;
    briefingHour?: number | null;
    briefingTz?: string;
    lastBriefingOn?: string | null;
    mode?: 'agent' | 'claude';
    claudeModel?: string | null;
  },
): Promise<void> {
  await getChatState(db, orgId, chatId);
  await db.chatState.update({ where: { chatId }, data: { ...data, updatedAt: new Date() } });
}

/** Agents actifs de l'organisation (choix de l'interlocuteur). */
export async function messagingAgents(db: Db, orgId: string) {
  return db.agent.findMany({
    where: { orgId, deletedAt: null, status: { in: ['active', 'paused'] } },
    select: { id: true, name: true, title: true },
    orderBy: { name: 'asc' },
    take: 30,
  });
}

/** « @Nom » : agent dont le nom (ou le début du nom) correspond, sans tenir compte des accents. */
export async function findAgentByName(db: Db, orgId: string, name: string) {
  const norm = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const wanted = norm(name);
  if (!wanted) return null;
  const all = await messagingAgents(db, orgId);
  return (
    all.find((a) => norm(a.name) === wanted) ??
    all.find((a) => norm(a.name).startsWith(wanted)) ??
    all.find((a) => norm(a.name).split(/\s+/).includes(wanted)) ??
    null
  );
}

/* ---------- commandes ---------- */

export async function openMissions(db: Db, orgId: string) {
  const tasks = await db.task.findMany({
    where: { orgId, status: { in: [...OPEN_TASK_STATUSES] } },
    include: { agent: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });
  return tasks.map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    agentName: t.agent?.name ?? '—',
  }));
}

const USD_PER_EUR = 1.08;
const eur = (micros: number): string =>
  `${(micros / 1_000_000 / USD_PER_EUR).toLocaleString('fr-FR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} €`;

/** Dépenses du mois : organisation puis agents les plus coûteux. */
export async function budgetSummary(db: Db, orgId: string): Promise<string> {
  const budgets = await db.budget.findMany({ where: { orgId, period: 'month' } });
  const org = budgets.find((b) => b.scopeType === 'org');
  const agents = budgets
    .filter((b) => b.scopeType === 'agent' && b.usedMicros > 0)
    .sort((a, b) => b.usedMicros - a.usedMicros)
    .slice(0, 6);
  const names = new Map(
    (
      await db.agent.findMany({
        where: { orgId, id: { in: agents.map((a) => a.scopeId) } },
        select: { id: true, name: true },
      })
    ).map((a) => [a.id, a.name]),
  );
  const pct = (used: number, limit: number): string =>
    limit > 0 ? ` (${Math.round((used / limit) * 100)} %)` : '';
  return [
    '💶 BUDGET DU MOIS',
    '━━━━━━━━━━━━━━',
    org
      ? `🏢 Entreprise : ${eur(org.usedMicros)} / ${eur(org.limitMicros)}${pct(org.usedMicros, org.limitMicros)}`
      : '🏢 Entreprise : aucun budget défini',
    ...(agents.length
      ? [
          '',
          '👤 Par agent :',
          ...agents.map(
            (a) =>
              `• ${names.get(a.scopeId) ?? a.scopeId} : ${eur(a.usedMicros)} / ${eur(a.limitMicros)}${pct(a.usedMicros, a.limitMicros)}`,
          ),
        ]
      : ['', 'Aucune dépense d’agent ce mois-ci.']),
  ].join('\n');
}

/* ---------- briefing du matin ---------- */

/** Date et heure locales (fuseau donné). */
export function localClock(now: Date, tz: string): { day: string; hour: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { day: `${parts['year']}-${parts['month']}-${parts['day']}`, hour: Number(parts['hour']) };
}

/** Conversations dont le briefing est dû maintenant (heure atteinte, pas encore envoyé ce jour). */
export async function briefingsDue(db: Db, orgId: string, chatIds: string[], now = new Date()) {
  if (chatIds.length === 0) return [];
  const states = await db.chatState.findMany({
    where: { orgId, chatId: { in: chatIds }, briefingHour: { not: null } },
  });
  // Conversations reliées sans état encore créé : briefing par défaut (8 h, Paris).
  const missing = chatIds.filter((c) => !states.some((s) => s.chatId === c));
  for (const chatId of missing) states.push(await getChatState(db, orgId, chatId));
  return states
    .filter((s) => s.briefingHour !== null)
    .filter((s) => {
      const c = localClock(now, s.briefingTz);
      return c.hour >= s.briefingHour! && s.lastBriefingOn !== c.day;
    })
    .map((s) => ({ chatId: s.chatId, day: localClock(now, s.briefingTz).day }));
}

export async function briefingData(db: Db, orgId: string, now = new Date()) {
  const since = new Date(now.getTime() - 24 * 3600_000);
  const [ended, open, pending, budget] = await Promise.all([
    db.task.findMany({
      where: { orgId, endedAt: { gte: since }, status: { in: ['succeeded', 'failed', 'blocked'] } },
      select: { title: true, status: true },
      orderBy: { endedAt: 'desc' },
      take: 30,
    }),
    db.task.count({ where: { orgId, status: { in: ['created', 'queued', 'running'] } } }),
    db.approvalRequest.count({ where: { orgId, status: 'pending' } }),
    db.budget.findFirst({ where: { orgId, scopeType: 'org', period: 'month' } }),
  ]);
  return {
    succeeded: ended.filter((t) => t.status === 'succeeded').map((t) => t.title),
    problems: ended.filter((t) => t.status !== 'succeeded').map((t) => t.title),
    open,
    pending,
    budget: budget ? { used: budget.usedMicros, limit: budget.limitMicros } : null,
  };
}

/* ---------- suivi en direct ---------- */

/** Missions en cours suivies dans une conversation : dernière étape visible (outil utilisé). */
export async function missionsInProgress(db: Db, orgId: string) {
  const threads = await db.telegramThread.findMany({
    where: { orgId, repliedAt: null, progressMessageId: { not: null } },
    take: 20,
  });
  if (threads.length === 0) return [];
  const tasks = await db.task.findMany({
    where: { orgId, id: { in: threads.map((t) => t.taskId) } },
    select: { id: true, title: true, status: true, startedAt: true },
  });
  const out = [];
  for (const th of threads) {
    const t = tasks.find((x) => x.id === th.taskId);
    if (!t) continue;
    const invs = await db.toolInvocation.findMany({
      where: { orgId, taskId: t.id },
      select: { toolId: true, action: true, status: true },
      orderBy: { requestedAt: 'asc' },
      take: 50,
    });
    // Agent Claude Code : les étapes viennent de son environnement (commandes, fichiers, reprises).
    const job = await db.workspaceJob.findFirst({
      where: { orgId, taskId: t.id },
      orderBy: { createdAt: 'desc' },
      select: { progress: true, status: true, turns: true },
    });
    const live = Array.isArray(job?.progress) ? (job.progress as { label?: unknown }[]) : [];
    out.push({
      taskId: t.id,
      chatId: th.chatId,
      messageId: th.progressMessageId!,
      lastText: th.progressText,
      title: t.title,
      status: t.status,
      startedAt: t.startedAt,
      steps: job
        ? live
            .filter((p) => typeof p.label === 'string')
            .map((p, i, all) => ({
              label: String(p.label).slice(0, 90),
              status: i === all.length - 1 && job.status === 'running' ? 'running' : 'succeeded',
            }))
        : invs.map((i) => ({
            label: toolAction(i.toolId, i.action)?.label ?? toolById(i.toolId)?.name ?? i.toolId,
            status: i.status,
          })),
      /** Nombre de tours de l'agent Claude Code (null pour un agent classique). */
      turns: job ? job.turns : null,
    });
  }
  return out;
}

export async function setThreadProgress(
  db: Db,
  taskId: string,
  data: { messageId?: string; text: string },
): Promise<void> {
  await db.telegramThread.update({
    where: { taskId },
    data: {
      progressText: data.text,
      ...(data.messageId ? { progressMessageId: data.messageId } : {}),
    },
  });
}

/* ---------- propositions ---------- */

export async function getPendingMission(db: Db, orgId: string, id: string) {
  return db.telegramPendingMission.findFirst({ where: { id, orgId } });
}

/** ✏️ Modifier : nouvelle consigne d'une proposition encore en attente. */
export async function editPendingMission(
  db: Db,
  input: { orgId: string; chatId: string; id: string; instructions: string },
) {
  const n = await db.telegramPendingMission.updateMany({
    where: { id: input.id, orgId: input.orgId, chatId: input.chatId, status: 'pending' },
    data: { instructions: input.instructions.slice(0, 6000) },
  });
  if (n.count === 0) throw new DomainError('CONFLICT', 'Proposition déjà traitée ou expirée');
  return db.telegramPendingMission.findUniqueOrThrow({ where: { id: input.id } });
}

export async function taskDocuments(db: Db, orgId: string, taskId: string) {
  return db.document.findMany({
    where: { orgId, taskId },
    select: { id: true, title: true, content: true },
    orderBy: { createdAt: 'asc' },
    take: 5,
  });
}

export async function taskForChat(db: Db, orgId: string, taskId: string) {
  return db.task.findFirst({
    where: { id: taskId, orgId },
    select: {
      id: true,
      title: true,
      status: true,
      agentId: true,
      resultText: true,
      resultSummary: true,
    },
  });
}

/* ---------- WhatsApp / Messenger ---------- */

export type MetaChannel = 'whatsapp' | 'messenger';

export interface ChannelLinkView {
  channel: MetaChannel;
  accountId: string;
  agentId: string | null;
  enabled: boolean;
  linked: boolean;
  linkCode: string | null;
  verifyToken: string;
}

const linkView = (l: {
  channel: string;
  accountId: string;
  agentId: string | null;
  enabled: boolean;
  chatId: string | null;
  linkCode: string;
  verifyToken: string;
}): ChannelLinkView => ({
  channel: l.channel as MetaChannel,
  accountId: l.accountId,
  agentId: l.agentId,
  enabled: l.enabled,
  linked: !!l.chatId,
  linkCode: l.chatId ? null : l.linkCode,
  verifyToken: l.verifyToken,
});

export async function getChannelLink(
  db: Db,
  orgId: string,
  channel: MetaChannel,
): Promise<ChannelLinkView | null> {
  const l = await db.channelLink.findUnique({ where: { orgId_channel: { orgId, channel } } });
  return l ? linkView(l) : null;
}

export async function saveChannelLink(
  db: Db,
  input: {
    orgId: string;
    channel: MetaChannel;
    actorId: string;
    accountId: string;
    /** null : garder les identifiants déjà enregistrés. */
    configSealed: string | null;
    agentId: string | null;
    enabled: boolean;
  },
): Promise<ChannelLinkView> {
  if (input.agentId) {
    const a = await db.agent.findFirst({
      where: { id: input.agentId, orgId: input.orgId, deletedAt: null },
    });
    if (!a) throw new DomainError('NOT_FOUND', 'Agent introuvable');
  }
  const prev = await db.channelLink.findUnique({
    where: { orgId_channel: { orgId: input.orgId, channel: input.channel } },
  });
  if (!prev && !input.configSealed) {
    throw new DomainError('VALIDATION_ERROR', 'Jeton d’accès et clé secrète requis');
  }
  const accountChanged = prev && prev.accountId !== input.accountId;
  const code = (): string => randomBytes(4).toString('hex').toUpperCase();
  const row = prev
    ? await db.channelLink.update({
        where: { id: prev.id },
        data: {
          ...(input.configSealed ? { configSealed: input.configSealed } : {}),
          accountId: input.accountId,
          agentId: input.agentId,
          enabled: input.enabled,
          updatedBy: `user:${input.actorId}`,
          updatedAt: new Date(),
          // Autre compte : la conversation doit être reliée à nouveau.
          ...(accountChanged ? { chatId: null, linkCode: code() } : {}),
        },
      })
    : await db.channelLink.create({
        data: {
          id: randomUUID(),
          orgId: input.orgId,
          channel: input.channel,
          configSealed: input.configSealed!,
          accountId: input.accountId,
          verifyToken: randomBytes(18).toString('base64url'),
          linkCode: code(),
          agentId: input.agentId,
          enabled: input.enabled,
          updatedBy: `user:${input.actorId}`,
        },
      });
  return linkView(row);
}

export async function deleteChannelLink(db: Db, orgId: string, channel: MetaChannel) {
  await db.channelLink.deleteMany({ where: { orgId, channel } });
}

/** Lien utilisé par les webhooks (vérification Meta) et par le worker. */
export async function channelLinkForHook(db: Db, orgId: string, channel: MetaChannel) {
  return db.channelLink.findUnique({ where: { orgId_channel: { orgId, channel } } });
}

export async function activeChannelLinks(db: Db) {
  return db.channelLink.findMany({ where: { enabled: true } });
}

export async function linkChannelChat(
  db: Db,
  id: string,
  chatId: string,
  code: string,
): Promise<boolean> {
  const n = await db.channelLink.updateMany({
    where: { id, chatId: null, linkCode: code.trim().toUpperCase() },
    data: { chatId },
  });
  return n.count === 1;
}

export async function setChannelApprovalCursor(db: Db, id: string, at: Date): Promise<void> {
  await db.channelLink.update({ where: { id }, data: { lastApprovalAt: at } });
}

/** Webhook reçu : stocké tel quel (déjà authentifié par signature), traité par le worker. */
export async function enqueueChannelPayload(
  db: Db,
  input: { orgId: string; channel: MetaChannel; payload: unknown },
): Promise<void> {
  await db.channelInbox.create({
    data: {
      id: randomUUID(),
      orgId: input.orgId,
      channel: input.channel,
      payload: input.payload as object,
    },
  });
}

export async function pendingChannelPayloads(db: Db, limit = 50) {
  return db.channelInbox.findMany({
    where: { processedAt: null },
    orderBy: { receivedAt: 'asc' },
    take: limit,
  });
}

/** Marque traité (une seule fois : un second worker ne retraite pas). */
export async function claimChannelPayload(db: Db, id: string): Promise<boolean> {
  const n = await db.channelInbox.updateMany({
    where: { id, processedAt: null },
    data: { processedAt: new Date() },
  });
  return n.count === 1;
}

/* ---------- alertes poussées ---------- */

/**
 * Alertes de budget survenues depuis le dernier envoi sur cette conversation (une seule fois
 * chacune : le curseur `lastAlertAt` avance à chaque lecture).
 */
export async function budgetAlertsToPush(
  db: Db,
  orgId: string,
  chatId: string,
  now = new Date(),
): Promise<{ level: string; text: string }[]> {
  const state = await getChatState(db, orgId, chatId);
  const rows = await db.alert.findMany({
    where: {
      orgId,
      createdAt: { gt: state.lastAlertAt },
      title: { startsWith: 'Budget ' },
      level: { in: ['warning', 'critical'] },
    },
    orderBy: { eventSeq: 'asc' },
    take: 5,
  });
  if (rows.length === 0) return [];
  await db.chatState.update({ where: { chatId }, data: { lastAlertAt: now } });
  const agents = await db.agent.findMany({
    where: {
      orgId,
      id: { in: rows.filter((r) => r.resourceType === 'agent').map((r) => r.resourceId) },
    },
    select: { id: true, name: true },
  });
  return rows.map((r) => {
    const pct = /(\d+) %/.exec(r.title)?.[1] ?? '';
    const who =
      r.resourceType === 'agent'
        ? `de ${agents.find((a) => a.id === r.resourceId)?.name ?? 'un agent'}`
        : 'de l’entreprise';
    return {
      level: r.level,
      text:
        r.level === 'critical'
          ? `Budget ${who} atteint (${pct} %) : ses missions s’arrêtent jusqu’au mois prochain ou jusqu’à ce que tu l’augmentes.`
          : `Budget ${who} consommé à ${pct} %.`,
    };
  });
}
