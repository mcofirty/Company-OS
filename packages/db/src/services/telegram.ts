import { randomBytes, randomUUID } from 'node:crypto';
import { toolAction, toolById } from '@company-os/contracts';
import type { Db } from '../client';
import { DomainError } from '../errors';

/**
 * Canal Telegram (gratuit) : un bot créé par l'administrateur (@BotFather) relie UNE conversation
 * Telegram à un agent. Le jeton du bot est chiffré par l'appelant (API) ; la conversation n'est
 * acceptée qu'après l'envoi du code de liaison affiché dans le cockpit.
 */
export interface TelegramView {
  configured: boolean;
  enabled: boolean;
  botName: string | null;
  agentId: string | null;
  /** Conversation reliée (le code n'est plus affiché ensuite). */
  linked: boolean;
  /** Code à envoyer au bot pour relier sa conversation (tant qu'aucune n'est reliée). */
  linkCode: string | null;
}

const code = (): string => randomBytes(4).toString('hex').toUpperCase();

export async function getTelegram(db: Db, orgId: string): Promise<TelegramView> {
  const t = await db.telegramLink.findUnique({ where: { orgId } });
  if (!t)
    return {
      configured: false,
      enabled: false,
      botName: null,
      agentId: null,
      linked: false,
      linkCode: null,
    };
  return {
    configured: true,
    enabled: t.enabled,
    botName: t.botName,
    agentId: t.agentId,
    linked: t.chatId !== null,
    linkCode: t.chatId ? null : t.linkCode,
  };
}

export async function saveTelegram(
  db: Db,
  input: {
    orgId: string;
    actorId: string;
    /** Nouveau jeton (déjà chiffré) : la conversation reliée est réinitialisée. */
    tokenSealed?: string;
    botName?: string | null;
    agentId: string | null;
    enabled: boolean;
  },
): Promise<TelegramView> {
  if (input.agentId) {
    const a = await db.agent.findFirst({
      where: { id: input.agentId, orgId: input.orgId, deletedAt: null },
    });
    if (!a) throw new DomainError('NOT_FOUND', 'Agent introuvable');
  }
  const prior = await db.telegramLink.findUnique({ where: { orgId: input.orgId } });
  if (!prior && !input.tokenSealed) {
    throw new DomainError('VALIDATION_ERROR', 'Jeton du bot requis');
  }
  const common = {
    agentId: input.agentId,
    enabled: input.enabled,
    updatedBy: `user:${input.actorId}`,
    updatedAt: new Date(),
  };
  if (!prior) {
    await db.telegramLink.create({
      data: {
        orgId: input.orgId,
        tokenSealed: input.tokenSealed!,
        botName: input.botName ?? null,
        linkCode: code(),
        ...common,
      },
    });
  } else {
    await db.telegramLink.update({
      where: { orgId: input.orgId },
      data: {
        ...common,
        ...(input.tokenSealed
          ? {
              tokenSealed: input.tokenSealed,
              botName: input.botName ?? null,
              chatId: null,
              linkCode: code(),
              updateOffset: 0n,
            }
          : {}),
      },
    });
  }
  return getTelegram(db, input.orgId);
}

/** Délie la conversation (nouveau code) ; « disconnect » supprime tout. */
export async function unlinkTelegram(db: Db, orgId: string, disconnect = false): Promise<void> {
  if (disconnect) {
    await db.telegramLink.deleteMany({ where: { orgId } });
    return;
  }
  await db.telegramLink.updateMany({ where: { orgId }, data: { chatId: null, linkCode: code() } });
}

/** Bots actifs à interroger. */
export function activeTelegramLinks(db: Db) {
  return db.telegramLink.findMany({ where: { enabled: true } });
}

export async function linkTelegramChat(
  db: Db,
  orgId: string,
  chatId: string,
  sentCode: string,
): Promise<boolean> {
  const r = await db.telegramLink.updateMany({
    where: { orgId, chatId: null, linkCode: sentCode.trim().toUpperCase() },
    data: { chatId },
  });
  return r.count === 1;
}

export async function setTelegramOffset(db: Db, orgId: string, offset: bigint): Promise<void> {
  await db.telegramLink.update({ where: { orgId }, data: { updateOffset: offset } });
}

export async function recordTelegramThread(
  db: Db,
  input: { orgId: string; taskId: string; chatId: string },
): Promise<void> {
  await db.telegramThread.upsert({
    where: { taskId: input.taskId },
    create: input,
    update: {},
  });
}

/** Dernière mission envoyée depuis cette conversation (pour enchaîner une « suite »). */
export async function lastTelegramTask(db: Db, orgId: string, chatId: string) {
  const t = await db.telegramThread.findFirst({
    where: { orgId, chatId },
    orderBy: { createdAt: 'desc' },
  });
  if (!t) return null;
  return db.task.findFirst({ where: { id: t.taskId, orgId } });
}

const FINISHED = ['succeeded', 'failed', 'blocked', 'cancelled'];

/** Missions venues de Telegram et terminées, dont la réponse n'est pas encore partie. */
export async function telegramRepliesDue(db: Db, orgId: string) {
  const threads = await db.telegramThread.findMany({
    where: { orgId, repliedAt: null },
    orderBy: { createdAt: 'asc' },
    take: 20,
  });
  if (threads.length === 0) return [];
  const tasks = await db.task.findMany({
    where: { orgId, id: { in: threads.map((t) => t.taskId) }, status: { in: FINISHED } },
    include: { agent: { select: { name: true } } },
  });
  // Coût réel de chaque mission (somme des appels au modèle de ses exécutions).
  const usage = tasks.length
    ? await db.llmUsage.findMany({
        where: { orgId, agentRun: { taskId: { in: tasks.map((t) => t.id) } } },
        select: { costMicros: true, agentRun: { select: { taskId: true } } },
      })
    : [];
  const cost = new Map<string, number>();
  for (const u of usage) {
    cost.set(u.agentRun.taskId, (cost.get(u.agentRun.taskId) ?? 0) + (u.costMicros ?? 0));
  }
  return tasks.map((task) => ({
    chatId: threads.find((t) => t.taskId === task.id)!.chatId,
    taskId: task.id,
    title: task.title,
    status: task.status,
    result: task.resultText ?? task.resultSummary,
    failureCode: task.failureCode,
    agentName: task.agent?.name ?? 'L’agent',
    durationMs:
      task.endedAt && (task.startedAt ?? task.createdAt)
        ? task.endedAt.getTime() - (task.startedAt ?? task.createdAt).getTime()
        : null,
    costMicros: cost.has(task.id) ? cost.get(task.id)! : null,
    capMicros: task.costCapMicros,
  }));
}

export async function markTelegramReplied(db: Db, taskId: string): Promise<void> {
  await db.telegramThread.update({ where: { taskId }, data: { repliedAt: new Date() } });
}

/** Validations en attente demandées après `since` (tous canaux), avec le nom de l'agent. */
export async function approvalsSince(db: Db, orgId: string, since: Date) {
  const list = await db.approvalRequest.findMany({
    where: { orgId, status: 'pending', requestedAt: { gt: since } },
    orderBy: { requestedAt: 'asc' },
    take: 10,
  });
  const names = new Map(
    (
      await db.agent.findMany({
        where: { orgId, id: { in: list.map((a) => a.agentId) } },
        select: { id: true, name: true },
      })
    ).map((a) => [a.id, a.name]),
  );
  return list.map((a) => ({ ...a, agentName: names.get(a.agentId) ?? a.agentId }));
}

/** Validations en attente demandées depuis le dernier envoi (puis avance le curseur). */
export async function newTelegramApprovals(db: Db, orgId: string, since: Date) {
  const list = await approvalsSince(db, orgId, since);
  const last = list.at(-1);
  if (last) {
    await db.telegramLink.update({
      where: { orgId },
      data: { lastApprovalAt: last.requestedAt },
    });
  }
  return list;
}

export async function telegramStatus(db: Db, orgId: string): Promise<string> {
  const [running, blocked, pending, agents] = await Promise.all([
    db.task.count({ where: { orgId, status: { in: ['queued', 'running', 'waiting_approval'] } } }),
    db.task.count({ where: { orgId, status: 'blocked' } }),
    db.approvalRequest.count({ where: { orgId, status: 'pending' } }),
    db.agent.count({ where: { orgId, deletedAt: null, status: 'active' } }),
  ]);
  return [
    `👥 ${agents} agent(s) actif(s)`,
    `⏳ ${running} mission(s) en cours`,
    `⛔ ${blocked} mission(s) bloquée(s)`,
    `✅ ${pending} validation(s) en attente`,
  ].join('\n');
}

/* ---------- conversation directe (réponses en quelques secondes) ---------- */

export async function appendTelegramMessage(
  db: Db,
  m: {
    orgId: string;
    chatId: string;
    role: 'user' | 'assistant' | 'reset';
    text: string;
    model?: string | null;
    costMicros?: number | null;
  },
): Promise<void> {
  await db.telegramMessage.create({
    data: {
      id: randomUUID(),
      orgId: m.orgId,
      chatId: m.chatId,
      role: m.role,
      text: m.text.slice(0, 16000),
      model: m.model ?? null,
      costMicros: m.costMicros ?? null,
    },
  });
}

/** Derniers messages de la conversation en cours (depuis le dernier « /nouveau »). */
export async function recentTelegramMessages(
  db: Db,
  orgId: string,
  chatId: string,
  limit = 16,
  sinceHours = 24,
): Promise<{ role: 'user' | 'assistant'; text: string }[]> {
  const rows = await db.telegramMessage.findMany({
    where: { orgId, chatId, createdAt: { gt: new Date(Date.now() - sinceHours * 3600_000) } },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
  const out: { role: 'user' | 'assistant'; text: string }[] = [];
  for (const r of rows) {
    if (r.role === 'reset') break;
    out.unshift({ role: r.role === 'user' ? 'user' : 'assistant', text: r.text });
  }
  return out;
}

/** Budget disponible (organisation et agent) pour une réponse directe. */
export async function chatBudgetOk(db: Db, orgId: string, agentId: string): Promise<boolean> {
  const budgets = await db.budget.findMany({
    where: { orgId, OR: [{ scopeType: 'org' }, { scopeType: 'agent', scopeId: agentId }] },
  });
  return budgets.every((b) => !b.hardStop || b.usedMicros + b.reservedMicros < b.limitMicros);
}

/** Impute le coût d'une réponse directe aux budgets de l'organisation et de l'agent. */
export async function chargeChatCost(
  db: Db,
  orgId: string,
  agentId: string,
  cost: number,
): Promise<void> {
  if (cost <= 0) return;
  await db.budget.updateMany({
    where: { orgId, OR: [{ scopeType: 'org' }, { scopeType: 'agent', scopeId: agentId }] },
    data: { usedMicros: { increment: cost } },
  });
}

/** Contexte pour l'agent : identité, consignes, équipe et état de l'entreprise. */
export async function telegramChatContext(db: Db, orgId: string, agentId: string) {
  const agent = await db.agent.findFirst({
    where: { id: agentId, orgId, deletedAt: null },
    include: { department: true },
  });
  if (!agent) return null;
  const version = await db.agentVersion.findFirst({
    where: { agentId },
    orderBy: { version: 'desc' },
  });
  const team = await db.agent.findMany({
    where: { orgId, deletedAt: null },
    select: {
      name: true,
      title: true,
      role: true,
      managerId: true,
      id: true,
      status: true,
      department: { select: { name: true } },
    },
    take: 60,
  });
  const departments = await db.department.findMany({
    where: { orgId },
    select: { name: true },
    orderBy: { name: 'asc' },
  });
  const recent = await db.task.findMany({
    where: { orgId },
    orderBy: { createdAt: 'desc' },
    take: 8,
    select: { title: true, status: true, agentId: true, resultSummary: true },
  });
  // Outils de l'agent (lisibles) et état des connexions : il sait ce qu'une mission peut faire.
  const grants = await db.agentToolGrant.findMany({ where: { agentId } });
  const tools = grants.map((g) => {
    const t = toolById(g.toolId);
    const actions = g.actions.map((a) => toolAction(g.toolId, a)?.label ?? a).join(' ; ');
    return `${t?.name ?? g.toolId} : ${actions}`;
  });
  const mailConnected = !!(await db.mailAccount.findUnique({ where: { orgId } }));
  return {
    agent: {
      name: agent.name,
      title: agent.title,
      department: agent.department.name,
      role: agent.role,
    },
    tools,
    hasGmail: grants.some((g) => g.toolId === 'gmail'),
    mailConnected,
    goal: version?.goal ?? null,
    instructions: version?.instructions ?? null,
    status: await telegramStatus(db, orgId),
    team: team.map(
      (a) =>
        `${a.name} (${a.title}, pôle ${a.department.name}${a.role === 'manager' ? ', manager' : ''}${a.status === 'active' ? '' : a.status === 'paused' ? ', EN PAUSE' : ', DÉSACTIVÉ'}${a.id === agentId ? ', c’est toi' : ''})`,
    ),
    departments: departments.map((d) => d.name),
    recent: recent.map(
      (t) =>
        `${t.title} — ${t.status}${t.resultSummary ? ` : ${t.resultSummary.slice(0, 160)}` : ''}`,
    ),
  };
}

/** Dernières exécutions réussies d'un agent avec un modèle donné (estimation du coût). */
export async function recentRunCosts(
  db: Db,
  orgId: string,
  agentId: string,
  model: string,
): Promise<{ tokens: number; costMicros: number }[]> {
  const runs = await db.agentRun.findMany({
    where: { orgId, agentId, model, status: 'succeeded', costMicros: { gt: 0 } },
    orderBy: { endedAt: 'desc' },
    take: 10,
    select: { inputTokens: true, outputTokens: true, costMicros: true },
  });
  return runs.map((r) => ({ tokens: r.inputTokens + r.outputTokens, costMicros: r.costMicros }));
}

/** Éléments du routage d'une mission (niveau de modèle prévu au lancement). */
export async function missionRoutingInputs(db: Db, orgId: string, agentId: string) {
  const [agent, grants, budget, workspace] = await Promise.all([
    db.agent.findFirst({
      where: { id: agentId, orgId },
      select: { role: true, activeVersion: true },
    }),
    db.agentToolGrant.findMany({ where: { agentId }, select: { toolId: true, actions: true } }),
    db.budget.findFirst({ where: { orgId, scopeType: 'agent', scopeId: agentId } }),
    db.workspace.findUnique({ where: { agentId }, select: { slot: true } }),
  ]);
  const version = agent
    ? await db.agentVersion.findUnique({
        where: { agentId_version: { agentId, version: agent.activeVersion } },
        select: { modelPolicy: true },
      })
    : null;
  const policy = (version?.modelPolicy ?? {}) as { auto?: boolean; model?: string };
  return {
    role: agent?.role ?? 'specialist',
    /** Optimisation automatique (sinon : modèle fixé par la version de l'agent). */
    auto: policy.auto === true,
    fixedModel: policy.model ?? null,
    toolCount: grants.length,
    /** Agent Claude Code : ses missions s'exécutent dans son environnement de travail. */
    workspace: workspace !== null,
    webSearch: grants.some((g) => g.toolId === 'web' && g.actions.includes('search')),
    budgetLeft:
      budget && budget.limitMicros > 0
        ? Math.max(0, 1 - budget.usedMicros / budget.limitMicros)
        : null,
  };
}

/** Validation avant chaque mission Telegram : proposition en attente (24 h au plus). */
export const PENDING_MISSION_TTL_MS = 24 * 3600_000;

export async function proposeTelegramMission(
  db: Db,
  m: {
    orgId: string;
    chatId: string;
    agentId: string;
    title: string;
    instructions: string;
    costCapMicros?: number | null;
    estimateMicros?: number | null;
    followUpOf?: string | null;
    kind?: 'mission' | 'schedule' | 'admin';
    scheduleSpec?: Record<string, unknown> | null;
    adminAction?: Record<string, unknown> | null;
  },
): Promise<string> {
  const id = randomUUID();
  await db.telegramPendingMission.create({
    data: {
      id,
      orgId: m.orgId,
      chatId: m.chatId,
      agentId: m.agentId,
      title: m.title.slice(0, 120),
      instructions: m.instructions.slice(0, 6000),
      costCapMicros: m.costCapMicros ?? null,
      estimateMicros: m.estimateMicros ?? null,
      followUpOf: m.followUpOf ?? null,
      kind: m.kind ?? 'mission',
      ...(m.scheduleSpec ? { scheduleSpec: m.scheduleSpec as object } : {}),
      ...(m.adminAction ? { adminAction: m.adminAction as object } : {}),
    },
  });
  return id;
}

/**
 * Décision du dirigeant sur une proposition : une seule fois (un double appui ne lance rien de
 * plus). Renvoie la proposition si la décision est prise maintenant, sinon son état actuel.
 */
export async function decideTelegramMission(
  db: Db,
  input: { orgId: string; chatId: string; id: string; launch: boolean; now?: Date },
): Promise<
  | {
      decided: true;
      mission: Awaited<ReturnType<Db['telegramPendingMission']['findFirstOrThrow']>>;
    }
  | { decided: false; status: string }
> {
  const now = input.now ?? new Date();
  const row = await db.telegramPendingMission.findFirst({
    where: { id: input.id, orgId: input.orgId, chatId: input.chatId },
  });
  if (!row) return { decided: false, status: 'introuvable' };
  if (row.status !== 'pending') return { decided: false, status: row.status };
  const expired = now.getTime() - row.createdAt.getTime() > PENDING_MISSION_TTL_MS;
  const status = expired ? 'expired' : input.launch ? 'launched' : 'cancelled';
  const changed = await db.telegramPendingMission.updateMany({
    where: { id: row.id, status: 'pending' },
    data: { status, decidedAt: now },
  });
  if (changed.count === 0) return { decided: false, status: 'déjà traitée' };
  if (expired) return { decided: false, status: 'expired' };
  return { decided: true, mission: { ...row, status, decidedAt: now } };
}
