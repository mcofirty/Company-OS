import type { approvalsSince } from '@company-os/db';
import {
  addAgentCatalogTool,
  appendTelegramMessage,
  briefingData,
  briefingsDue,
  budgetAlertsToPush,
  budgetSummary,
  cancelTask,
  channelOfChat,
  createFollowUp,
  createTask,
  decideApproval,
  decideTelegramMission,
  DomainError,
  editPendingMission,
  findAgentByName,
  getChatState,
  getPendingMission,
  lastTelegramTask,
  listWorkspaces,
  markTelegramReplied,
  messagingAgents,
  missionsInProgress,
  openMissions,
  proposeTelegramMission,
  recordFeedback,
  recordTelegramThread,
  saveDocument,
  saveSchedule,
  setSystemPaused,
  setThreadProgress,
  taskDocuments,
  taskFiles,
  taskForChat,
  telegramRepliesDue,
  telegramStatus,
  updateChatState,
  validateGrants,
  workspaceOfAgent,
  workspacesNewlyOffline,
  type Db,
  type MessagingChannel,
} from '@company-os/db';
import {
  adminProposalText,
  executeAdminAction,
  resolveAdminAction,
  type AdminAction,
  type ResolvedAdminAction,
} from './admin-actions';
import { workspaceStatusText } from './workspace-format';
import { composeMediaMessage, intakeMedia, MAX_ITEM_BYTES, type MediaIntake } from './media-intake';
import {
  eurFromMicros,
  formatMissionLaunch,
  formatMissionOutcome,
  missionRef,
} from './telegram-format';

/**
 * Cœur de la messagerie, commun à Telegram, WhatsApp et Messenger : commandes, discussion avec
 * l'agent, propositions de mission (rien ne démarre sans « Lancer »), comptes rendus, validations,
 * briefing du matin et suivi en direct. Chaque canal fournit un transport (envoi, boutons,
 * édition si possible) et ne transmet ici que les messages de la conversation reliée par code.
 */
/**
 * Le canal refuse d'écrire à cette personne pour l'instant (WhatsApp / Messenger : plus de 24 h
 * sans message de sa part). Inutile de réessayer : le contenu reste consultable dans le QG.
 */
export class ChannelClosedError extends Error {}

export interface ChatButton {
  text: string;
  data: string;
}

export interface MessagingTransport {
  readonly channel: MessagingChannel;
  /** Envoie un texte (découpé si besoin) ; boutons sur le dernier morceau. Renvoie l'id du message. */
  send(chatId: string, text: string, buttons?: ChatButton[][]): Promise<string | null>;
  /** Modifie un message déjà envoyé (Telegram) ; absent si le canal ne le permet pas. */
  edit?(chatId: string, messageId: string, text: string): Promise<void>;
  /** Accusé de réception d'un bouton (petite bulle Telegram). */
  ack?(ackId: string, text: string): Promise<void>;
  typing?(chatId: string): Promise<void>;
  sendFile?(
    chatId: string,
    file: { name: string; mime: string; bytes: Buffer },
    caption?: string,
  ): Promise<void>;
  /** Téléchargement d'une pièce jointe reçue (photo, PDF, vocal). */
  fetchMedia?(ref: string): Promise<{ bytes: Buffer; mime: string }>;
}

export interface ChannelContext {
  orgId: string;
  /** Conversation reliée (seule autorisée). */
  chatId: string;
  /** Agent choisi dans les réglages du canal. */
  defaultAgentId: string | null;
  /** Administrateur qui a configuré le canal : les décisions sont prises en son nom. */
  adminId: string;
  label: string;
}

/** Nature annoncée par le canal (le contenu réel est vérifié à la lecture). */
export type MediaHint =
  'photo' | 'voice' | 'audio' | 'video' | 'video_note' | 'animation' | 'sticker' | 'document';

export interface InboundMedia {
  mediaRef: string;
  mime: string;
  fileName?: string;
  hint?: MediaHint;
  /** Taille annoncée (octets) et durée (secondes), si le canal les donne. */
  size?: number;
  duration?: number;
  /** Miniature fournie par le canal (aperçu d'une vidéo ou d'un fichier trop lourd). */
  thumbRef?: string;
  emoji?: string;
}

export type Inbound =
  | {
      kind: 'text';
      text: string;
      /** Message auquel le dirigeant répond (cité à l'agent, jamais interprété comme commande). */
      context?: string;
    }
  | ({
      kind: 'media';
      caption?: string;
      /** Message vocal : traité comme une demande dictée. */
      voice?: boolean;
      /** Autres pièces du même envoi (album). */
      more?: InboundMedia[];
    } & InboundMedia)
  | {
      kind: 'button';
      data: string;
      ackId?: string;
      messageId?: string;
      messageText?: string;
    };

export interface ChatAttachment {
  mime: string;
  /** Contenu en base64 (image, PDF) ; texte brut quand `text` est vrai. */
  data: string;
  name?: string;
  /** Texte extrait d'un document, transmis tel quel au modèle. */
  text?: true;
}

/**
 * Réponse directe de l'agent (quelques secondes) ; `mission` ou `schedule` quand la demande
 * exige un vrai travail ou une planification : une proposition est alors soumise au dirigeant.
 */
export type TelegramChat = (input: {
  orgId: string;
  agentId: string;
  chatId: string;
  text: string;
  attachments?: ChatAttachment[];
}) => Promise<{
  reply: string;
  mission?: {
    title: string;
    instructions: string;
    /** Plafond de coût de la mission (micro-dollars) : estimation + marge. */
    costCapMicros?: number;
    /** Estimation lisible (jetons, coût, plafond), affichée avant le lancement. */
    estimate?: string;
    /** Coût estimé (micro-dollars), repris dans le message « MISSION LANCÉE ». */
    estimateMicros?: number;
  } | null;
  schedule?: ScheduleProposal | null;
  /** Actions d'administration proposées (exécutées seulement après validation). */
  admin?: AdminAction[];
  model?: string | null;
  costMicros?: number | null;
  /** Gmail absent des outils de l'agent : proposer le bouton « Donner Gmail » au dirigeant. */
  offerGmail?: boolean;
}>;

export interface ScheduleProposal {
  title: string;
  instructions: string;
  frequency: 'daily' | 'weekly' | 'monthly';
  hour: number;
  minute: number;
  weekday?: number;
  monthDay?: number;
}

/** Signal d'une décision au workflow en attente (facultatif : le workflow interroge aussi). */
export type ApprovalSignal = (
  workflowId: string,
  approvalId: string,
  decision: 'approved' | 'rejected',
) => Promise<void>;

/**
 * Transcription d'un enregistrement (null si non configurée). `kind` : message vocal dicté par
 * le dirigeant (en français) ou fichier audio / bande-son d'une vidéo (langue détectée).
 */
export type Transcriber = (audio: {
  bytes: Buffer;
  mime: string;
  name?: string;
  kind?: 'voice' | 'file';
}) => Promise<string>;

/** Module média facultatif (isolé du reste) : images d'une vidéo, conversion d'image. */
export interface MediaService {
  frames?(video: { bytes: Buffer; mime: string }): Promise<{ frames: Buffer[] }>;
  /** Convertit une image (HEIC, TIFF, trop lourde…) en JPEG lisible par le modèle. */
  image?(image: { bytes: Buffer; mime: string }): Promise<Buffer>;
}

/** Conversation directe avec Claude (assistant généraliste, hors agents de l'entreprise). */
export type ClaudeChat = (input: {
  orgId: string;
  chatId: string;
  model: ClaudeModelChoice;
  attachments?: ChatAttachment[];
}) => Promise<{ reply: string; model?: string | null; costMicros?: number | null }>;
export type ClaudeModelChoice = 'opus' | 'sonnet' | 'haiku';
const CLAUDE_MODELS: Record<ClaudeModelChoice, string> = {
  opus: 'Opus (le plus capable)',
  sonnet: 'Sonnet (rapide et capable)',
  haiku: 'Haiku (le plus rapide, économique)',
};

export interface MessagingCoreConfig {
  log: (msg: string, extra?: Record<string, unknown>) => void;
  chat?: TelegramChat;
  claude?: ClaudeChat;
  signalApproval?: ApprovalSignal;
  transcribe?: Transcriber | null;
  media?: MediaService | null;
  /** Emails non lus pour le briefing (null si Gmail non relié). */
  mailDigest?: (orgId: string) => Promise<string | null>;
  now?: () => Date;
}

export const MESSAGING_HELP = [
  'Écris simplement ta demande : ton agent te répond tout de suite. Pour un vrai travail, il te propose une mission que tu lances (ou non) d’un appui.',
  '',
  '📎 Tu peux aussi envoyer des photos, des documents (PDF, Word, Excel, PowerPoint…), un message vocal, un enregistrement audio ou une vidéo. Réponds à un fichier déjà envoyé pour poser une autre question dessus.',
  '👤 « @Nom ta demande » parle à un autre agent.',
  '✳️ /claude — conversation directe avec Claude (comme sur claude.ai) · /fin pour revenir à ton agent · /modele opus|sonnet|haiku',
  '',
  '/agents — choisir l’agent qui te répond',
  '/missions — missions en cours (avec bouton Arrêter)',
  '/equipe — agents Claude Code : état, activité, coûts, mise en place',
  '/budget — dépenses du mois',
  '/statut — état de l’entreprise',
  '/briefing 8 — briefing chaque matin à 8 h (/briefing off pour l’arrêter)',
  '/pause — tout mettre en pause · /reprendre — relancer',
  '/nouveau — repartir de zéro',
  '/aide — cette aide',
].join('\n');

/** Au-delà, un message lance une nouvelle mission plutôt qu'une suite. */
const THREAD_WINDOW_MS = 2 * 3600_000;
/** Pièces lues par envoi (album) : au-delà, les suivantes sont signalées comme non lues. */
const MAX_MEDIA_ITEMS = 10;
const WEEKDAYS = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

/** Libellés des champs affichés dans une demande de validation. */
const PREVIEW_LABELS: Record<string, string> = {
  to: '📧 À',
  subject: '📝 Objet',
  body: '📄 Texte',
  inReplyTo: '↩️ En réponse à',
  title: '📌 Titre',
  content: '📄 Contenu',
  text: '📄 Texte',
  url: '🔗 Lien',
  commande: '⌨️ Commande',
  environnement: '🖥 Environnement',
};

export const scheduleLabel = (s: {
  frequency: string;
  hour: number;
  minute: number;
  weekday?: number | null;
  monthDay?: number | null;
}): string => {
  const at = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
  if (s.frequency === 'weekly') return `chaque ${WEEKDAYS[s.weekday ?? 1]} à ${at}`;
  if (s.frequency === 'monthly') return `le ${s.monthDay ?? 1} de chaque mois à ${at}`;
  return `chaque jour à ${at}`;
};

const errText = (e: unknown): string =>
  e instanceof DomainError ? e.message : 'erreur inattendue';

export function createMessagingCore(db: Db, cfg: MessagingCoreConfig) {
  const now = (): Date => cfg.now?.() ?? new Date();
  const actorOf = (ctx: ChannelContext) => ({ kind: 'user' as const, id: ctx.adminId });

  const currentAgent = async (ctx: ChannelContext): Promise<string | null> => {
    const s = await getChatState(db, ctx.orgId, ctx.chatId);
    if (s.agentId) {
      const ok = await db.agent.findFirst({
        where: { id: s.agentId, orgId: ctx.orgId, deletedAt: null },
        select: { id: true },
      });
      if (ok) return s.agentId;
    }
    return ctx.defaultAgentId;
  };

  /* ---------- propositions ---------- */

  const proposalButtons = (id: string, kind: 'mission' | 'schedule'): ChatButton[][] => [
    [
      { text: kind === 'schedule' ? '✅ Planifier' : '✅ Lancer', data: `ms:${id}:a` },
      { text: '✏️ Modifier', data: `ms:${id}:e` },
      { text: '✖ Annuler', data: `ms:${id}:r` },
    ],
  ];

  const proposalText = (p: {
    kind: string;
    title: string;
    instructions: string;
    followUpOf: string | null;
    estimate?: string | null;
    costCapMicros: number | null;
    scheduleSpec?: unknown;
    edited?: boolean;
  }): string => {
    const brief = p.instructions.split('\n\n(Demande du dirigeant')[0]!.replace(/\s+/g, ' ').trim();
    if (p.kind === 'schedule') {
      const spec = p.scheduleSpec as ScheduleProposal & { maxCostUsd: number };
      return [
        `🔁 Mission récurrente proposée : ${p.title}`,
        `📅 ${scheduleLabel(spec)}`,
        `🎯 Consigne : ${brief}`,
        `🛑 Limite par exécution : ${eurFromMicros(spec.maxCostUsd * 1_000_000)}`,
        'Je la planifie ?',
      ].join('\n');
    }
    return [
      `📝 ${p.followUpOf ? 'Suite de mission proposée' : 'Mission proposée'}${p.edited ? ' (modifiée)' : ''} : ${p.title}`,
      `🎯 Consigne : ${brief}`,
      p.estimate ?? (p.costCapMicros ? `🛑 Limite fixée : ${eurFromMicros(p.costCapMicros)}` : ''),
      'Je la lance ?',
    ]
      .filter(Boolean)
      .join('\n');
  };

  const propose = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    p: {
      agentId: string;
      title: string;
      instructions: string;
      costCapMicros: number | null;
      estimateMicros: number | null;
      estimate: string | null;
      followUpOf: string | null;
      kind?: 'mission' | 'schedule';
      scheduleSpec?: Record<string, unknown> | null;
    },
  ): Promise<void> => {
    const kind = p.kind ?? 'mission';
    const id = await proposeTelegramMission(db, {
      orgId: ctx.orgId,
      chatId: ctx.chatId,
      agentId: p.agentId,
      title: p.title,
      instructions: p.instructions,
      costCapMicros: p.costCapMicros,
      estimateMicros: p.estimateMicros,
      followUpOf: p.followUpOf,
      kind,
      scheduleSpec: p.scheduleSpec ?? null,
    });
    await t.send(
      ctx.chatId,
      proposalText({ ...p, kind, scheduleSpec: p.scheduleSpec }),
      proposalButtons(id, kind),
    );
  };

  const launch = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    m: NonNullable<Awaited<ReturnType<typeof getPendingMission>>>,
  ): Promise<void> => {
    if (m.kind === 'admin') {
      const report = await executeAdminAction(db, {
        orgId: ctx.orgId,
        adminId: ctx.adminId,
        label: ctx.label,
        resolved: m.adminAction as unknown as ResolvedAdminAction,
      });
      await t.send(ctx.chatId, report);
      return;
    }
    if (m.kind === 'schedule') {
      const spec = m.scheduleSpec as unknown as ScheduleProposal & { maxCostUsd: number };
      const s = await saveSchedule(db, {
        orgId: ctx.orgId,
        actorId: ctx.adminId,
        notifyChatId: ctx.chatId,
        req: {
          agentId: m.agentId,
          title: m.title,
          instructions: m.instructions,
          frequency: spec.frequency,
          hour: spec.hour,
          minute: spec.minute,
          ...(spec.weekday ? { weekday: spec.weekday } : {}),
          ...(spec.monthDay ? { monthDay: spec.monthDay } : {}),
          timezone: 'Europe/Paris',
          maxCostUsd: spec.maxCostUsd,
          enabled: true,
        },
      });
      await t.send(
        ctx.chatId,
        [
          '🔁 MISSION RÉCURRENTE PLANIFIÉE',
          '━━━━━━━━━━━━━━',
          `📌 ${s.title}`,
          `📅 ${scheduleLabel(spec)}`,
          `🛑 Limite par exécution : ${eurFromMicros(spec.maxCostUsd * 1_000_000)}`,
          '',
          'Chaque compte rendu arrivera ici. Modifiable ou supprimable dans le QG (Missions › Récurrentes).',
        ].join('\n'),
      );
      return;
    }
    const actor = actorOf(ctx);
    const task = m.followUpOf
      ? await createFollowUp(db, {
          orgId: ctx.orgId,
          taskId: m.followUpOf,
          instructions: m.instructions,
          actor,
          idempotencyKey: `tgm:${m.id}`,
        })
      : (
          await createTask(db, {
            orgId: ctx.orgId,
            kind: 'custom',
            agentId: m.agentId,
            mission: { title: m.title, instructions: m.instructions },
            requester: actor,
            idempotencyKey: `tgm:${m.id}`,
            ...(m.costCapMicros ? { costCapMicros: m.costCapMicros } : {}),
          })
        ).task;
    await recordTelegramThread(db, { orgId: ctx.orgId, taskId: task.id, chatId: ctx.chatId });
    const agent = await db.agent.findFirst({
      where: { id: task.agentId ?? m.agentId, orgId: ctx.orgId },
      select: { name: true },
    });
    const text = formatMissionLaunch({
      taskId: task.id,
      title: task.title,
      agentName: agent?.name ?? 'L’agent',
      brief: m.instructions.split('\n\n(Demande du dirigeant')[0]!,
      followUp: !!m.followUpOf,
      estimateMicros: m.estimateMicros,
      capMicros: m.costCapMicros,
    });
    const messageId = await t.send(ctx.chatId, text);
    // Suivi en direct : ce message sera complété au fil des étapes (canaux qui permettent l'édition).
    if (messageId && t.edit) {
      await setThreadProgress(db, task.id, { messageId, text });
    }
  };

  /* ---------- discussion ---------- */

  const chatWithAgent = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    agentId: string,
    text: string,
    historyText: string,
    attachments: ChatAttachment[] = [],
  ): Promise<boolean> => {
    if (!cfg.chat) return false;
    const typing = (): Promise<void> =>
      t.typing?.(ctx.chatId).catch(() => undefined) ?? Promise.resolve();
    void typing();
    const keepTyping = setInterval(() => void typing(), 4500);
    let answer: Awaited<ReturnType<TelegramChat>> | null = null;
    try {
      await appendTelegramMessage(db, {
        orgId: ctx.orgId,
        chatId: ctx.chatId,
        role: 'user',
        text: historyText,
      });
      answer = await cfg.chat({
        orgId: ctx.orgId,
        agentId,
        chatId: ctx.chatId,
        text,
        ...(attachments.length ? { attachments } : {}),
      });
    } catch (err) {
      cfg.log('messagerie : réponse directe impossible', { err: String(err).slice(0, 120) });
    } finally {
      clearInterval(keepTyping);
    }
    if (!answer) return false;
    await appendTelegramMessage(db, {
      orgId: ctx.orgId,
      chatId: ctx.chatId,
      role: 'assistant',
      text: answer.reply,
      model: answer.model ?? null,
      costMicros: answer.costMicros ?? null,
    });
    if (answer.reply.trim()) {
      await t.send(
        ctx.chatId,
        answer.reply,
        answer.offerGmail ? [[{ text: '✅ Donner Gmail', data: 'gm:grant' }]] : undefined,
      );
    }
    if (answer.mission) {
      await propose(ctx, t, {
        agentId,
        title: answer.mission.title,
        instructions: `${answer.mission.instructions.slice(0, 3800)}\n\n(Demande du dirigeant sur ${ctx.label} : « ${text.slice(0, 300)} ». Résultat concis, adapté à une messagerie.)`,
        costCapMicros: answer.mission.costCapMicros ?? null,
        estimateMicros: answer.mission.estimateMicros ?? null,
        estimate: answer.mission.estimate ?? null,
        followUpOf: null,
      });
    }
    // Actions d'administration : cibles résolues et affichées, exécution après « ✅ Exécuter ».
    for (const action of answer.admin ?? []) await proposeAdmin(ctx, t, agentId, action);
    if (answer.schedule) {
      const s = answer.schedule;
      await propose(ctx, t, {
        agentId,
        title: s.title,
        instructions: s.instructions,
        costCapMicros: null,
        estimateMicros: null,
        estimate: null,
        followUpOf: null,
        kind: 'schedule',
        // Agent Claude Code : exécutions plus longues, plafond par exécution plus large.
        scheduleSpec: { ...s, maxCostUsd: (await workspaceOfAgent(db, agentId)) ? 3 : 1 },
      });
    }
    return true;
  };

  /** Sans modèle de conversation : proposition directe (nouvelle mission ou suite). */
  const fallbackProposal = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    agentId: string,
    text: string,
  ): Promise<void> => {
    const state = await getChatState(db, ctx.orgId, ctx.chatId);
    const prev = state.fresh ? null : await lastTelegramTask(db, ctx.orgId, ctx.chatId);
    if (state.fresh) await updateChatState(db, ctx.orgId, ctx.chatId, { fresh: false });
    const recent =
      prev &&
      prev.agentId === agentId &&
      prev.status === 'succeeded' &&
      prev.endedAt &&
      now().getTime() - prev.endedAt.getTime() < THREAD_WINDOW_MS;
    await propose(ctx, t, {
      agentId,
      title: recent
        ? `Suite : ${prev.title}`
        : `${ctx.label} : ${text.replace(/\s+/g, ' ').slice(0, 70)}`,
      instructions: recent
        ? text.slice(0, 2500)
        : `Message reçu du dirigeant sur ${ctx.label} (réponds de façon concise, adaptée à une messagerie) :\n${text.slice(0, 3500)}`,
      costCapMicros: null,
      estimateMicros: null,
      estimate: null,
      followUpOf: recent ? prev.id : null,
    });
  };

  /** Conversation directe avec Claude : historique propre, coût imputé au budget de l'entreprise. */
  const claudeTurn = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    text: string,
    historyText: string,
    attachments: ChatAttachment[] = [],
  ): Promise<void> => {
    if (!cfg.claude) {
      await t.send(ctx.chatId, '✳️ Claude n’est pas disponible pour le moment.');
      return;
    }
    const st = await getChatState(db, ctx.orgId, ctx.chatId);
    const typing = (): Promise<void> =>
      t.typing?.(ctx.chatId).catch(() => undefined) ?? Promise.resolve();
    void typing();
    const keepTyping = setInterval(() => void typing(), 4500);
    try {
      await appendTelegramMessage(db, {
        orgId: ctx.orgId,
        chatId: ctx.chatId,
        role: 'user',
        text: historyText,
      });
      const r = await cfg.claude({
        orgId: ctx.orgId,
        chatId: ctx.chatId,
        model: (st.claudeModel as ClaudeModelChoice | null) ?? 'opus',
        ...(attachments.length ? { attachments } : {}),
      });
      await appendTelegramMessage(db, {
        orgId: ctx.orgId,
        chatId: ctx.chatId,
        role: 'assistant',
        text: r.reply,
        model: r.model ?? null,
        costMicros: r.costMicros ?? null,
      });
      await t.send(ctx.chatId, r.reply || '…');
    } catch (err) {
      cfg.log('messagerie : Claude indisponible', { err: String(err).slice(0, 120) });
      await t.send(ctx.chatId, '⚠️ Claude n’a pas pu répondre, réessaie dans un instant.');
    } finally {
      clearInterval(keepTyping);
    }
  };

  /* ---------- commandes ---------- */

  const sendAgents = async (ctx: ChannelContext, t: MessagingTransport): Promise<void> => {
    const [agents, current] = await Promise.all([
      messagingAgents(db, ctx.orgId),
      currentAgent(ctx),
    ]);
    if (agents.length === 0) {
      await t.send(ctx.chatId, 'Aucun agent pour l’instant : crée-en un dans le QG.');
      return;
    }
    const rows: ChatButton[][] = [];
    for (let i = 0; i < agents.length; i += 2) {
      rows.push(
        agents.slice(i, i + 2).map((a) => ({
          text: `${a.id === current ? '● ' : ''}${a.name}`,
          data: `ag:${a.id}`,
        })),
      );
    }
    await t.send(
      ctx.chatId,
      `👥 À qui veux-tu parler ?\n${agents.map((a) => `• ${a.name} — ${a.title}`).join('\n')}\n\nAstuce : « @Nom ta demande » marche aussi.`,
      rows,
    );
  };

  const switchAgent = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    agent: { id: string; name: string; title: string },
  ): Promise<void> => {
    await updateChatState(db, ctx.orgId, ctx.chatId, {
      agentId: agent.id,
      awaiting: null,
      mode: 'agent',
    });
    // Nouvel interlocuteur : nouvelle conversation (pas de mélange d'historique).
    await appendTelegramMessage(db, {
      orgId: ctx.orgId,
      chatId: ctx.chatId,
      role: 'reset',
      text: `agent:${agent.id}`,
    });
    await t.send(ctx.chatId, `👤 Tu parles maintenant à ${agent.name} (${agent.title}).`);
  };

  const sendMissions = async (ctx: ChannelContext, t: MessagingTransport): Promise<void> => {
    const list = await openMissions(db, ctx.orgId);
    if (list.length === 0) {
      await t.send(ctx.chatId, '📭 Aucune mission en cours.');
      return;
    }
    const STATUS: Record<string, string> = {
      created: '🆕',
      queued: '⏳',
      running: '▶️',
      waiting_approval: '🔔',
      blocked: '⛔',
    };
    await t.send(
      ctx.chatId,
      [
        '📋 MISSIONS EN COURS',
        '━━━━━━━━━━━━━━',
        ...list.map(
          (m, i) =>
            `${i + 1}. ${STATUS[m.status] ?? '•'} ${m.title}\n    👤 ${m.agentName} · 🔖 ${missionRef(m.id)}`,
        ),
        '',
        'Appuie sur un numéro pour arrêter la mission correspondante.',
      ].join('\n'),
      list.map((m, i) => [{ text: `⏹ Arrêter n°${i + 1}`, data: `cx:${m.id}` }]),
    );
  };

  /** Action d'administration résolue et proposée : rien n'est fait avant « ✅ Exécuter ». */
  const proposeAdmin = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    agentId: string | null,
    action: AdminAction,
  ): Promise<void> => {
    try {
      const resolved = await resolveAdminAction(db, {
        orgId: ctx.orgId,
        selfAgentId: agentId,
        action,
      });
      const id = await proposeTelegramMission(db, {
        orgId: ctx.orgId,
        chatId: ctx.chatId,
        // Action d'administration : indépendante de l'agent qui répond (aucun au tout début).
        agentId: agentId ?? '',
        title: resolved.title.slice(0, 120),
        instructions: resolved.lines.join('\n') || resolved.title,
        kind: 'admin',
        adminAction: resolved as unknown as Record<string, unknown>,
      });
      await t.send(ctx.chatId, adminProposalText(resolved), [
        [
          { text: '✅ Exécuter', data: `ms:${id}:a` },
          { text: '✖ Annuler', data: `ms:${id}:r` },
        ],
      ]);
    } catch (e) {
      await t.send(ctx.chatId, `⚠️ Action impossible : ${errText(e)}`);
    }
  };

  /** /equipe : état des agents Claude Code, et bouton de mise en place tant qu'aucun n'existe. */
  const sendTeam = async (ctx: ChannelContext, t: MessagingTransport): Promise<void> => {
    const views = await listWorkspaces(db, ctx.orgId, now());
    const free = views.filter((v) => !v.agent).length;
    const bound = views.length - free;
    const text = workspaceStatusText(views, now());
    if (views.length === 0) {
      await t.send(ctx.chatId, text);
      return;
    }
    await t.send(
      ctx.chatId,
      bound === 0
        ? `${text}\n\nAucun agent Claude Code pour l’instant. Je peux mettre en place une équipe complète : un chef d’orchestre et ${Math.min(4, free)} spécialiste(s) (développement, recherche, rédaction, automatisation).`
        : text,
      bound === 0
        ? [[{ text: '🚀 Mettre en place l’équipe', data: 'ct:setup' }]]
        : free > 0
          ? [[{ text: '➕ Compléter l’équipe', data: 'ct:setup' }]]
          : undefined,
    );
  };

  const sendBriefing = async (ctx: ChannelContext, t: MessagingTransport): Promise<void> => {
    const b = await briefingData(db, ctx.orgId, now());
    const mail = cfg.mailDigest ? await cfg.mailDigest(ctx.orgId).catch(() => null) : null;
    const list = (titles: string[]): string[] =>
      titles
        .slice(0, 5)
        .map((x) => `   • ${x}`)
        .concat(titles.length > 5 ? [`   • … +${titles.length - 5}`] : []);
    await t.send(
      ctx.chatId,
      [
        '☀️ BRIEFING DU MATIN',
        '━━━━━━━━━━━━━━',
        `✅ Terminées (24 h) : ${b.succeeded.length}`,
        ...list(b.succeeded),
        `⚠️ Échouées ou bloquées : ${b.problems.length}`,
        ...list(b.problems),
        `⏳ En cours : ${b.open}`,
        `🔔 À valider : ${b.pending}`,
        b.budget
          ? `💶 Budget du mois : ${eurFromMicros(b.budget.used)} / ${eurFromMicros(b.budget.limit)}`
          : '',
        mail ? `\n📧 Emails non lus\n${mail}` : '',
        '',
        '/missions pour le détail · /briefing off pour ne plus le recevoir',
      ]
        .filter((l) => l !== '')
        .join('\n'),
    );
  };

  const command = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    text: string,
  ): Promise<boolean> => {
    const [head = '', ...rest] = text.trim().split(/\s+/);
    const cmd = head.toLowerCase().replace(/@\w+$/, '');
    const arg = rest.join(' ').trim().toLowerCase();
    switch (cmd) {
      case '/aide':
      case '/help':
      case '/start':
        await t.send(ctx.chatId, MESSAGING_HELP);
        return true;
      case '/statut':
      case '/status':
        await t.send(ctx.chatId, await telegramStatus(db, ctx.orgId));
        return true;
      case '/nouveau':
      case '/new':
        await updateChatState(db, ctx.orgId, ctx.chatId, { fresh: true, awaiting: null });
        await appendTelegramMessage(db, {
          orgId: ctx.orgId,
          chatId: ctx.chatId,
          role: 'reset',
          text: '/nouveau',
        });
        await t.send(ctx.chatId, 'D’accord, on repart de zéro.');
        return true;
      case '/agents':
        await sendAgents(ctx, t);
        return true;
      case '/claude': {
        if (!cfg.claude) {
          await t.send(
            ctx.chatId,
            '✳️ Claude n’est pas disponible pour le moment (clé IA absente sur le serveur).',
          );
          return true;
        }
        const st = await getChatState(db, ctx.orgId, ctx.chatId);
        const model = (st.claudeModel as ClaudeModelChoice | null) ?? 'opus';
        await updateChatState(db, ctx.orgId, ctx.chatId, { mode: 'claude', awaiting: null });
        await appendTelegramMessage(db, {
          orgId: ctx.orgId,
          chatId: ctx.chatId,
          role: 'reset',
          text: 'claude',
        });
        const first = text
          .trim()
          .replace(/^\/claude(@\w+)?\s*/i, '')
          .trim();
        await t.send(
          ctx.chatId,
          `✳️ Nouvelle conversation avec Claude · ${CLAUDE_MODELS[model]}\nÉcris, envoie une photo, un PDF ou un vocal. /nouveau pour repartir de zéro · /modele pour changer de modèle · /fin pour revenir à ton agent.`,
        );
        if (first) await claudeTurn(ctx, t, first, first);
        return true;
      }
      case '/fin':
      case '/agent': {
        const st = await getChatState(db, ctx.orgId, ctx.chatId);
        if (st.mode !== 'claude') {
          await t.send(
            ctx.chatId,
            'Tu parles déjà à ton agent. /claude pour ouvrir une conversation avec Claude.',
          );
          return true;
        }
        await updateChatState(db, ctx.orgId, ctx.chatId, { mode: 'agent' });
        await appendTelegramMessage(db, {
          orgId: ctx.orgId,
          chatId: ctx.chatId,
          role: 'reset',
          text: 'agent',
        });
        const id = await currentAgent(ctx);
        const a = id ? await db.agent.findFirst({ where: { id }, select: { name: true } }) : null;
        await t.send(
          ctx.chatId,
          `👤 Conversation Claude fermée. Tu parles de nouveau à ${a?.name ?? 'ton agent'}.`,
        );
        return true;
      }
      case '/modele':
      case '/model': {
        const m = arg.replace(/[^a-z]/g, '') as ClaudeModelChoice;
        if (!(m in CLAUDE_MODELS)) {
          await t.send(
            ctx.chatId,
            `Modèles : /modele opus · /modele sonnet · /modele haiku\n${Object.values(CLAUDE_MODELS).join('\n')}`,
          );
          return true;
        }
        await updateChatState(db, ctx.orgId, ctx.chatId, { claudeModel: m });
        await t.send(ctx.chatId, `✳️ Modèle de Claude : ${CLAUDE_MODELS[m]}.`);
        return true;
      }
      case '/missions':
        await sendMissions(ctx, t);
        return true;
      case '/equipe':
      case '/équipe':
      case '/team':
      case '/infra':
        await sendTeam(ctx, t);
        return true;
      case '/budget':
        await t.send(ctx.chatId, await budgetSummary(db, ctx.orgId));
        return true;
      case '/pause':
        await t.send(
          ctx.chatId,
          '⏸ Tout mettre en pause ? Aucune nouvelle mission ne démarrera (les missions en cours s’arrêtent à la prochaine étape).',
          [
            [
              { text: '⏸ Oui, pause', data: 'ps:on' },
              { text: 'Non', data: 'ps:no' },
            ],
          ],
        );
        return true;
      case '/reprendre':
      case '/resume':
        await t.send(ctx.chatId, '▶️ Relancer le système ?', [
          [
            { text: '▶️ Oui, relancer', data: 'ps:off' },
            { text: 'Non', data: 'ps:no' },
          ],
        ]);
        return true;
      case '/briefing': {
        if (arg === 'off' || arg === 'non' || arg === 'stop') {
          await updateChatState(db, ctx.orgId, ctx.chatId, { briefingHour: null });
          await t.send(ctx.chatId, '🔕 Briefing du matin désactivé.');
          return true;
        }
        if (arg === '' || arg === 'maintenant') {
          await sendBriefing(ctx, t);
          return true;
        }
        const h = Number(/^(\d{1,2})\s*h?$/.exec(arg)?.[1] ?? NaN);
        if (!Number.isInteger(h) || h < 0 || h > 23) {
          await t.send(ctx.chatId, 'Exemple : /briefing 8 (chaque matin à 8 h) ou /briefing off.');
          return true;
        }
        await updateChatState(db, ctx.orgId, ctx.chatId, { briefingHour: h });
        await t.send(ctx.chatId, `☀️ Briefing chaque jour à ${h} h (heure de Paris).`);
        return true;
      }
      default:
        return false;
    }
  };

  /* ---------- saisies attendues (après un bouton) ---------- */

  const awaited = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    text: string,
  ): Promise<boolean> => {
    const s = await getChatState(db, ctx.orgId, ctx.chatId);
    if (!s.awaiting) return false;
    const [what, id] = s.awaiting.split(/:(.+)/);
    await updateChatState(db, ctx.orgId, ctx.chatId, { awaiting: null });
    try {
      if (what === 'edit' && id) {
        const p = await editPendingMission(db, {
          orgId: ctx.orgId,
          chatId: ctx.chatId,
          id,
          instructions: text,
        });
        await t.send(
          ctx.chatId,
          proposalText({ ...p, edited: true }),
          proposalButtons(p.id, p.kind === 'schedule' ? 'schedule' : 'mission'),
        );
        return true;
      }
      if (what === 'suite' && id) {
        const prev = await taskForChat(db, ctx.orgId, id);
        if (!prev) throw new DomainError('NOT_FOUND', 'Mission introuvable');
        await propose(ctx, t, {
          agentId: prev.agentId ?? (await currentAgent(ctx)) ?? '',
          title: `Suite : ${prev.title}`.slice(0, 120),
          instructions: text.slice(0, 2500),
          costCapMicros: null,
          estimateMicros: null,
          estimate: null,
          followUpOf: prev.id,
        });
        return true;
      }
      if (what === 'avis' && id) {
        await recordFeedback(db, {
          orgId: ctx.orgId,
          actor: actorOf(ctx),
          taskId: id,
          kind: 'correction',
          note: text,
        });
        await t.send(
          ctx.chatId,
          '📝 Remarque enregistrée : l’agent en tiendra compte dans ses prochaines missions.',
          [[{ text: '🔁 Refaire avec cette remarque', data: `rf:${id}` }]],
        );
        return true;
      }
    } catch (e) {
      await t.send(ctx.chatId, `⚠️ ${errText(e)}`);
      return true;
    }
    return false;
  };

  /* ---------- boutons ---------- */

  const button = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    b: Extract<Inbound, { kind: 'button' }>,
  ): Promise<void> => {
    const ack = async (text: string): Promise<void> => {
      if (b.ackId && t.ack) await t.ack(b.ackId, text).catch(() => undefined);
    };
    const mark = async (suffix: string): Promise<void> => {
      if (b.messageId && t.edit && b.messageText !== undefined) {
        await t
          .edit(ctx.chatId, b.messageId, `${b.messageText}\n\n${suffix}`.slice(0, 4000))
          .catch(() => undefined);
      }
    };
    const [kind, id, extra] = b.data.split(':');
    try {
      switch (kind) {
        case 'ms': {
          if (extra === 'e') {
            const p = await getPendingMission(db, ctx.orgId, id!);
            if (!p || p.status !== 'pending') {
              await ack('Déjà traitée');
              return;
            }
            await updateChatState(db, ctx.orgId, ctx.chatId, { awaiting: `edit:${p.id}` });
            await ack('✏️ Modifier');
            await t.send(
              ctx.chatId,
              `✏️ Envoie la consigne corrigée pour « ${p.title} » (elle remplacera l’actuelle).`,
            );
            return;
          }
          const launchIt = extra === 'a';
          const r = await decideTelegramMission(db, {
            orgId: ctx.orgId,
            chatId: ctx.chatId,
            id: id!,
            launch: launchIt,
            now: now(),
          });
          if (!r.decided) {
            const label =
              r.status === 'expired' ? 'Proposition expirée' : `Déjà traitée (${r.status})`;
            await ack(label);
            await mark(
              r.status === 'expired' ? '⌛ Expirée : redemande-moi si besoin.' : `ℹ️ ${label}`,
            );
            return;
          }
          if (!launchIt) {
            await ack('✖ Annulée');
            await mark('✖ Annulée : rien n’a été lancé.');
            return;
          }
          await ack('🚀 C’est parti');
          await mark('✅ Validée');
          try {
            await launch(ctx, t, r.mission);
          } catch (e) {
            await t.send(
              ctx.chatId,
              `⚠️ ${r.mission.kind === 'admin' ? 'Action non exécutée' : 'Mission non lancée'} : ${errText(e)}`,
            );
          }
          return;
        }
        case 'ap': {
          const decision = extra === 'a' ? 'approved' : 'rejected';
          const r = await decideApproval(db, {
            orgId: ctx.orgId,
            approvalId: id!,
            decision,
            reviewer: actorOf(ctx),
            reason:
              decision === 'approved' ? `Validé depuis ${ctx.label}` : `Refusé depuis ${ctx.label}`,
          });
          if (r.workflowId && cfg.signalApproval) {
            await cfg.signalApproval(r.workflowId, id!, decision).catch(() => undefined);
          }
          const label = decision === 'approved' ? '✅ Validé' : '✖ Refusé';
          await ack(label);
          if (b.messageId && t.edit)
            await mark(r.changed ? label : `Déjà traité (${r.approval.status})`);
          else await t.send(ctx.chatId, r.changed ? label : `Déjà traité (${r.approval.status})`);
          return;
        }
        case 'ct': {
          await ack('🤖 Équipe Claude Code');
          await proposeAdmin(ctx, t, await currentAgent(ctx), { type: 'setup_claude_team' });
          return;
        }
        case 'gm': {
          const agentId = await currentAgent(ctx);
          if (!agentId) return;
          // Décision du dirigeant (conversation reliée) : l'agent ne s'accorde rien lui-même.
          await addAgentCatalogTool(db, {
            orgId: ctx.orgId,
            actorId: ctx.adminId,
            agentId,
            toolId: 'gmail',
            actions: ['list_inbox', 'read_email', 'draft_email', 'send_email'],
            validateCatalog: (g, allowDemoTools, role) =>
              validateGrants(g, { allowDemoTools, role }),
          });
          await ack('✅ Gmail ajouté');
          await t.send(
            ctx.chatId,
            '✅ Gmail ajouté à mes outils (lister, lire, brouillon ; chaque envoi te sera demandé avant de partir). Redemande-moi ce que tu veux faire avec tes emails.',
          );
          return;
        }
        case 'ag': {
          const a = (await messagingAgents(db, ctx.orgId)).find((x) => x.id === id);
          if (!a) {
            await ack('Agent introuvable');
            return;
          }
          await ack(a.name);
          await switchAgent(ctx, t, a);
          return;
        }
        case 'cx': {
          await cancelTask(db, {
            orgId: ctx.orgId,
            taskId: id!,
            reason: `Arrêtée depuis ${ctx.label}`,
            actor: actorOf(ctx),
          });
          await ack('⏹ Arrêtée');
          await t.send(ctx.chatId, `⏹ Mission ${missionRef(id!)} arrêtée.`);
          return;
        }
        case 'ps': {
          if (id === 'no') {
            await ack('OK');
            await mark('Rien n’a changé.');
            return;
          }
          const paused = id === 'on';
          await setSystemPaused(db, {
            orgId: ctx.orgId,
            paused,
            reason: `${paused ? 'Pause' : 'Reprise'} depuis ${ctx.label}`,
            actor: actorOf(ctx),
          });
          await ack(paused ? '⏸ En pause' : '▶️ Relancé');
          await t.send(
            ctx.chatId,
            paused
              ? '⏸ Système en pause : aucune nouvelle mission ne démarrera. /reprendre pour relancer.'
              : '▶️ Système relancé.',
          );
          return;
        }
        case 'su': {
          const task = await taskForChat(db, ctx.orgId, id!);
          if (!task) return;
          await updateChatState(db, ctx.orgId, ctx.chatId, { awaiting: `suite:${task.id}` });
          await ack('🔁 Suite');
          await t.send(ctx.chatId, `🔁 Que veux-tu pour la suite de « ${task.title} » ?`);
          return;
        }
        case 'dc': {
          const task = await taskForChat(db, ctx.orgId, id!);
          const content = task?.resultText ?? task?.resultSummary;
          if (!task || !task.agentId || !content) {
            await ack('Rien à enregistrer');
            return;
          }
          const doc = await saveDocument(db, {
            orgId: ctx.orgId,
            agentId: task.agentId,
            taskId: task.id,
            title: task.title,
            content,
          });
          await ack('📄 Enregistré');
          await t.send(ctx.chatId, `📄 « ${doc.title} » enregistré dans les livrables du QG.`);
          return;
        }
        case 'up': {
          await recordFeedback(db, {
            orgId: ctx.orgId,
            actor: actorOf(ctx),
            taskId: id!,
            kind: 'bravo',
            note: `Apprécié depuis ${ctx.label}`,
          });
          await ack('👍 Merci');
          await t.send(ctx.chatId, '👍 Noté : l’agent gardera cette façon de faire.');
          return;
        }
        case 'dn': {
          await updateChatState(db, ctx.orgId, ctx.chatId, { awaiting: `avis:${id}` });
          await ack('👎');
          await t.send(
            ctx.chatId,
            '👎 Qu’est-ce qui ne va pas ? Écris ta remarque, l’agent en tiendra compte.',
          );
          return;
        }
        case 'rf': {
          const prev = await taskForChat(db, ctx.orgId, id!);
          if (!prev) return;
          await ack('🔁');
          await propose(ctx, t, {
            agentId: prev.agentId ?? '',
            title: `Reprise : ${prev.title}`.slice(0, 120),
            instructions:
              'Refais ce travail en tenant compte de la dernière remarque du dirigeant.',
            costCapMicros: null,
            estimateMicros: null,
            estimate: null,
            followUpOf: prev.id,
          });
          return;
        }
        default:
          await ack('Action inconnue');
      }
    } catch (e) {
      await ack(errText(e).slice(0, 180));
      if (!b.ackId) await t.send(ctx.chatId, `⚠️ ${errText(e)}`);
    }
  };

  /* ---------- pièces jointes ---------- */

  const media = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    m: Extract<Inbound, { kind: 'media' }>,
  ): Promise<void> => {
    const fetchMedia = t.fetchMedia?.bind(t);
    if (!fetchMedia) return;
    const claudeMode = (await getChatState(db, ctx.orgId, ctx.chatId)).mode === 'claude';
    const agentId = await currentAgent(ctx);
    if (!agentId && !claudeMode) {
      await t.send(ctx.chatId, 'Choisis d’abord un agent : /agents');
      return;
    }
    // Message vocal seul : une demande dictée, traitée comme si elle avait été écrite.
    if ((m.voice || m.hint === 'voice') && !m.caption?.trim() && !m.more?.length) {
      if (!cfg.transcribe) {
        await t.send(
          ctx.chatId,
          '🎙 Les messages vocaux ne sont pas encore activés sur ton serveur : la lecture audio s’y installe toute seule (compte quelques minutes après une mise à jour). Écris-moi ta demande en attendant.',
        );
        return;
      }
      let text = '';
      try {
        if (m.size && m.size > MAX_ITEM_BYTES) throw new Error('trop long');
        const audio = await fetchMedia(m.mediaRef);
        if (audio.bytes.length > MAX_ITEM_BYTES) throw new Error('trop long');
        text = (await cfg.transcribe({ ...audio, kind: 'voice' })).trim();
      } catch (err) {
        cfg.log('messagerie : transcription impossible', { err: String(err).slice(0, 120) });
      }
      if (!text) {
        await t.send(
          ctx.chatId,
          '🎙 Je n’ai pas réussi à comprendre ce vocal. Tu peux réessayer ou l’écrire ?',
        );
        return;
      }
      await t.send(ctx.chatId, `🎙 « ${text.length > 400 ? `${text.slice(0, 400)}…` : text} »`);
      await handle(ctx, t, { kind: 'text', text });
      return;
    }
    if (!claudeMode && !cfg.chat) {
      await t.send(ctx.chatId, '📎 Lecture des fichiers indisponible pour le moment.');
      return;
    }
    const first: InboundMedia = {
      mediaRef: m.mediaRef,
      mime: m.mime,
      ...(m.fileName ? { fileName: m.fileName } : {}),
      ...(m.hint ? { hint: m.hint } : m.voice ? { hint: 'voice' as const } : {}),
      ...(m.size ? { size: m.size } : {}),
      ...(m.duration ? { duration: m.duration } : {}),
      ...(m.thumbRef ? { thumbRef: m.thumbRef } : {}),
      ...(m.emoji ? { emoji: m.emoji } : {}),
    };
    const all: InboundMedia[] = [first, ...(m.more ?? [])];
    const typing = (): Promise<void> =>
      t.typing?.(ctx.chatId).catch(() => undefined) ?? Promise.resolve();
    void typing();
    const keepTyping = setInterval(() => void typing(), 4500);
    let intake: MediaIntake;
    try {
      intake = await intakeMedia(all.slice(0, MAX_MEDIA_ITEMS), {
        fetch: fetchMedia,
        transcribe: cfg.transcribe ?? null,
        media: cfg.media ?? null,
        log: cfg.log,
        notify: async (kind) => {
          await t.send(
            ctx.chatId,
            kind === 'video'
              ? '🎬 Je regarde la vidéo, un instant…'
              : '🎧 J’écoute l’enregistrement, un instant…',
          );
        },
      });
    } finally {
      clearInterval(keepTyping);
    }
    if (all.length > MAX_MEDIA_ITEMS) {
      intake.problems.push(
        `Seules les ${MAX_MEDIA_ITEMS} premières pièces de l’envoi ont été lues (${all.length - MAX_MEDIA_ITEMS} en trop).`,
      );
    }
    if (intake.labels.length === 0) {
      // Rien de lisible : réponse directe, sans appel au modèle.
      await t.send(
        ctx.chatId,
        `📎 ${intake.problems.join('\n') || 'Je n’ai rien pu lire dans cet envoi.'}`,
      );
      return;
    }
    const msg = composeMediaMessage(intake, m.caption);
    if (claudeMode) {
      await claudeTurn(ctx, t, msg.text, msg.historyText, msg.attachments);
      return;
    }
    const ok = await chatWithAgent(ctx, t, agentId!, msg.text, msg.historyText, msg.attachments);
    if (!ok) await t.send(ctx.chatId, '⚠️ Je n’ai pas pu lire ce fichier pour le moment.');
  };

  /* ---------- entrée principale ---------- */

  async function handle(
    ctx: ChannelContext,
    t: MessagingTransport,
    inbound: Inbound,
  ): Promise<void> {
    if (inbound.kind === 'button') return button(ctx, t, inbound);
    if (inbound.kind === 'media') return media(ctx, t, inbound);
    let text = inbound.text.trim();
    if (!text) return;
    if (text.startsWith('/') && (await command(ctx, t, text))) return;
    // « @Nom demande » : changer d'interlocuteur (et transmettre la demande).
    const at = /^@([^\s,:]+)[\s,:]*([\s\S]*)$/.exec(text);
    if (at) {
      const a = await findAgentByName(db, ctx.orgId, at[1]!);
      if (a) {
        await switchAgent(ctx, t, a);
        text = at[2]!.trim();
        if (!text) return;
      }
    }
    if (await awaited(ctx, t, text)) return;
    const said = inbound.context ? `${inbound.context}\n${text}` : text;
    if ((await getChatState(db, ctx.orgId, ctx.chatId)).mode === 'claude') {
      await claudeTurn(ctx, t, text, said);
      return;
    }
    const agentId = await currentAgent(ctx);
    if (!agentId) {
      await t.send(ctx.chatId, 'Choisis d’abord l’agent qui te répond : /agents');
      return;
    }
    if (await chatWithAgent(ctx, t, agentId, text, said)) return;
    await fallbackProposal(ctx, t, agentId, text);
  }

  /* ---------- envois sortants ---------- */

  const outcomeButtons = (taskId: string, ok: boolean): ChatButton[][] =>
    ok
      ? [
          [
            { text: '🔁 Suite', data: `su:${taskId}` },
            { text: '📄 Document', data: `dc:${taskId}` },
          ],
          [
            { text: '👍', data: `up:${taskId}` },
            { text: '👎', data: `dn:${taskId}` },
          ],
        ]
      : [[{ text: '🔁 Réessayer autrement', data: `su:${taskId}` }]];

  const progressText = (
    base: string,
    p: Awaited<ReturnType<typeof missionsInProgress>>[number],
  ): string => {
    const steps = p.steps.slice(-6).map((s, i, all) => {
      const last = i === all.length - 1;
      const icon = ['failed', 'rejected', 'timed_out', 'cancelled'].includes(s.status)
        ? '⚠️'
        : last && s.status !== 'succeeded'
          ? '▶️'
          : '✔';
      return `${icon} ${s.label}`;
    });
    const state =
      p.status === 'waiting_approval'
        ? '🔔 En attente de ta validation'
        : p.status === 'queued' || p.status === 'created'
          ? '⏳ En file d’attente'
          : `▶️ En cours${p.steps.length ? ` · ${p.steps.length} étape(s)` : ''}`;
    return `${base}\n\n📍 Avancement\n${[...steps, state].join('\n')}`;
  };

  /**
   * Comptes rendus, suivi en direct, validations et briefing pour les conversations de ce canal.
   * `approvals` renvoie les validations nouvelles depuis le dernier envoi (curseur propre au canal).
   */
  const deliver = async (
    ctx: ChannelContext,
    t: MessagingTransport,
    approvals: () => Promise<Awaited<ReturnType<typeof approvalsSince>>>,
  ): Promise<void> => {
    const mine = (chatId: string): boolean => channelOfChat(chatId) === t.channel;
    // 1. Suivi en direct (édition du message de lancement).
    if (t.edit) {
      for (const p of await missionsInProgress(db, ctx.orgId)) {
        if (!mine(p.chatId) || ['succeeded', 'failed', 'cancelled'].includes(p.status)) continue;
        const base = (p.lastText ?? '').split('\n\n📍 Avancement')[0]!;
        const text = progressText(base, p);
        if (text === p.lastText) continue;
        await t.edit(p.chatId, p.messageId, text).catch(() => undefined);
        await setThreadProgress(db, p.taskId, { text });
      }
    }
    // 2. Comptes rendus des missions terminées (+ livrables).
    for (const r of await telegramRepliesDue(db, ctx.orgId)) {
      if (!mine(r.chatId)) continue;
      const body = formatMissionOutcome(r);
      const ok = r.status === 'succeeded';
      try {
        await t.send(
          r.chatId,
          body,
          r.status === 'cancelled' ? undefined : outcomeButtons(r.taskId, ok),
        );
      } catch (e) {
        // Fenêtre de 24 h fermée (WhatsApp, Messenger) : le compte rendu reste dans le QG.
        if (!(e instanceof ChannelClosedError)) throw e;
        cfg.log('messagerie : compte rendu non remis (fenêtre fermée)', { taskId: r.taskId });
        await markTelegramReplied(db, r.taskId);
        continue;
      }
      for (const d of ok ? await taskDocuments(db, ctx.orgId, r.taskId) : []) {
        if (t.sendFile) {
          await t
            .sendFile(
              r.chatId,
              {
                name: `${
                  d.title
                    .replace(/[^\p{L}\p{N} _-]+/gu, '')
                    .trim()
                    .slice(0, 60) || 'livrable'
                }.md`,
                mime: 'text/markdown',
                bytes: Buffer.from(`# ${d.title}\n\n${d.content}`, 'utf8'),
              },
              `📄 ${d.title}`,
            )
            .catch(() => undefined);
        } else {
          await t.send(r.chatId, `📄 ${d.title}\n\n${d.content.slice(0, 6000)}`);
        }
      }
      // Fichiers remis par un agent Claude Code (livrables de son environnement).
      const files = await taskFiles(db, ctx.orgId, r.taskId);
      for (const f of files) {
        if (t.sendFile) {
          await t
            .sendFile(
              r.chatId,
              { name: f.name, mime: f.mime, bytes: Buffer.from(f.bytes) },
              `📎 ${f.name}`,
            )
            .catch(() => undefined);
        }
      }
      if (files.length > 0 && !t.sendFile) {
        await t.send(
          r.chatId,
          `📎 ${files.length} fichier(s) livré(s) : ${files.map((f) => f.name).join(', ')} — à télécharger depuis le QG.`,
        );
      }
      await appendTelegramMessage(db, {
        orgId: ctx.orgId,
        chatId: r.chatId,
        role: 'assistant',
        text: body,
      });
      await markTelegramReplied(db, r.taskId);
      const th = await db.telegramThread.findUnique({ where: { taskId: r.taskId } });
      if (t.edit && th?.progressMessageId && th.progressText) {
        const base = th.progressText.split('\n\n📍 Avancement')[0]!;
        await t
          .edit(r.chatId, th.progressMessageId, `${base}\n\n🏁 Terminée — compte rendu ci-dessous.`)
          .catch(() => undefined);
      }
    }
    // 3. Validations demandées (détail complet, secrets masqués).
    for (const a of await approvals()) {
      const preview = a.safePreview as Record<string, unknown>;
      const what =
        a.kind === 'agent_hire'
          ? `Recrutement : ${String(preview['name'] ?? '')} · ${String(preview['title'] ?? '')}`
          : a.toolId === 'workspace'
            ? '💻 Action sensible dans son environnement de travail'
            : `${a.toolId ?? ''} · ${a.action ?? ''}`;
      const details = Object.entries(preview ?? {})
        .filter(([k]) => !['tool', 'action', 'mode'].includes(k))
        .map(([k, v]) => `${PREVIEW_LABELS[k] ?? k} : ${String(v)}`)
        .join('\n');
      await t.send(
        ctx.chatId,
        `🔔 Validation demandée par ${a.agentName}\n${what}\n\n${a.riskReason}${a.kind === 'agent_hire' || !details ? '' : `\n\n${details}`}`,
        [
          [
            { text: '✅ Valider', data: `ap:${a.id}:a` },
            { text: '✖ Refuser', data: `ap:${a.id}:r` },
          ],
        ],
      );
    }
    // 4. Alertes : environnement d'agent hors ligne, seuils de budget (une fois chacune).
    for (const w of await workspacesNewlyOffline(db, ctx.orgId, now())) {
      const agent = await db.agent.findUnique({ where: { id: w.agentId }, select: { name: true } });
      await t.send(
        ctx.chatId,
        `🔴 L’environnement de ${agent?.name ?? 'un agent'} (${w.slot}) ne répond plus. Le serveur le relance automatiquement ; sa mission en cours reprendra là où elle s’était arrêtée. /equipe pour suivre.`,
      );
    }
    for (const a of await budgetAlertsToPush(db, ctx.orgId, ctx.chatId, now())) {
      await t.send(
        ctx.chatId,
        `${a.level === 'critical' ? '⛔' : '⚠️'} ${a.text} /budget pour le détail.`,
      );
    }
    // 5. Briefing du matin.
    for (const b of await briefingsDue(db, ctx.orgId, [ctx.chatId], now())) {
      await updateChatState(db, ctx.orgId, b.chatId, { lastBriefingOn: b.day });
      await sendBriefing(ctx, t);
    }
  };

  return { handle, deliver };
}

export type MessagingCore = ReturnType<typeof createMessagingCore>;
