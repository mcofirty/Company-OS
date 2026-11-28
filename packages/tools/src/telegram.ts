import {
  activeTelegramLinks,
  appendTelegramMessage,
  createFollowUp,
  createTask,
  decideApproval,
  DomainError,
  lastTelegramTask,
  addAgentCatalogTool,
  decideTelegramMission,
  linkTelegramChat,
  proposeTelegramMission,
  validateGrants,
  markTelegramReplied,
  newTelegramApprovals,
  recordTelegramThread,
  setTelegramOffset,
  telegramRepliesDue,
  telegramStatus,
  type Db,
} from '@company-os/db';
import { openSecret } from '@company-os/policies';
import { formatMissionLaunch, formatMissionOutcome } from './telegram-format';

/**
 * Pont Telegram (sans adresse publique : interrogation getUpdates toutes les quelques secondes).
 * - Message de la conversation reliée -> réponse de l'agent ; une mission (ou suite) est seulement
 *   PROPOSÉE avec « ✅ Lancer / ✖ Annuler » et ne démarre qu'après validation du dirigeant.
 * - Mission terminée -> réponse dans la conversation.
 * - Validation demandée -> message avec boutons « Valider / Refuser » (décision au nom de
 *   l'administrateur qui a configuré le canal, comme les boutons de notification).
 * Seule la conversation reliée par le code est écoutée ; le jeton n'apparaît jamais dans les logs.
 */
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
};

/** Signal d'une décision au workflow en attente (facultatif : le workflow interroge aussi). */
export type TelegramApprovalSignal = (
  workflowId: string,
  approvalId: string,
  decision: 'approved' | 'rejected',
) => Promise<void>;

/**
 * Réponse directe de l'agent (quelques secondes) ; `mission` quand la demande exige un vrai
 * travail (recherche, document, délégation…) : une mission est alors lancée.
 */
export type TelegramChat = (input: {
  orgId: string;
  agentId: string;
  chatId: string;
  text: string;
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
  model?: string | null;
  costMicros?: number | null;
  /** Gmail absent des outils de l'agent : proposer le bouton « Donner Gmail » au dirigeant. */
  offerGmail?: boolean;
}>;

export interface TelegramBridge {
  tick(): Promise<void>;
  /** Appel direct de l'API Telegram (vérification du jeton, message de test). */
  call(token: string, method: string, body: Record<string, unknown>): Promise<unknown>;
}

interface Update {
  update_id: number;
  message?: { chat: { id: number | string }; text?: string };
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat: { id: number | string }; message_id: number; text?: string };
  };
}

const HELP = [
  'Écris simplement ta demande : je la transmets à ton agent et je te réponds ici quand c’est fait.',
  '',
  '/statut — état de l’entreprise',
  '/nouveau — repartir sur une nouvelle mission (sinon, ton message continue la précédente)',
  '/aide — cette aide',
].join('\n');
/** Au-delà, un message lance une nouvelle mission plutôt qu'une suite. */
const THREAD_WINDOW_MS = 2 * 3600_000;

export function createTelegramBridge(
  db: Db,
  cfg: {
    secretKey: Buffer | null;
    log: (msg: string, extra?: Record<string, unknown>) => void;
    fetchImpl?: typeof fetch;
    signalApproval?: TelegramApprovalSignal;
    /** Conversation directe (worker : seul processus qui a accès au modèle). */
    chat?: TelegramChat;
  },
): TelegramBridge {
  const doFetch = cfg.fetchImpl ?? fetch;
  /** Conversations qui ont demandé « /nouveau » : prochain message = nouvelle mission. */
  const fresh = new Set<string>();

  const call = async (
    token: string,
    method: string,
    body: Record<string, unknown>,
  ): Promise<unknown> => {
    const res = await doFetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as {
      ok?: boolean;
      result?: unknown;
      description?: string;
    } | null;
    if (!res.ok || !json?.ok) {
      throw new Error(`Telegram ${method} : ${json?.description ?? res.status}`.slice(0, 160));
    }
    return json.result;
  };

  /** Découpe un long texte en messages de 3 900 caractères au plus (limite Telegram : 4 096). */
  const chunks = (text: string): string[] => {
    const out: string[] = [];
    let rest = text.trim();
    while (rest.length > 3900) {
      const cut = Math.max(
        rest.lastIndexOf('\n\n', 3900),
        rest.lastIndexOf('\n', 3900),
        rest.lastIndexOf('. ', 3900),
      );
      const at = cut > 1500 ? cut + 1 : 3900;
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) out.push(rest);
    return out.length ? out : [''];
  };
  const send = async (
    token: string,
    chatId: string,
    text: string,
    extra: Record<string, unknown> = {},
  ): Promise<unknown> => {
    const parts = chunks(text);
    let last: unknown = null;
    for (const [i, part] of parts.entries()) {
      last = await call(token, 'sendMessage', {
        chat_id: chatId,
        text: part,
        disable_web_page_preview: true,
        // Boutons éventuels : sur le dernier morceau seulement.
        ...(i === parts.length - 1 ? extra : {}),
      });
    }
    return last;
  };

  const handleMessage = async (
    link: Awaited<ReturnType<typeof activeTelegramLinks>>[number],
    token: string,
    u: Update,
  ): Promise<void> => {
    const chatId = String(u.message!.chat.id);
    const text = (u.message!.text ?? '').trim();
    if (!text) return;
    // Liaison : seul le premier message contenant le code relie la conversation.
    if (!link.chatId) {
      const sent = text.replace(/^\/start\s*/i, '');
      if (sent && (await linkTelegramChat(db, link.orgId, chatId, sent))) {
        link.chatId = chatId;
        await send(token, chatId, `✅ Conversation reliée à ton QG.\n\n${HELP}`);
      } else {
        await send(token, chatId, 'Envoie le code affiché dans le QG (Réglages › Telegram).');
      }
      return;
    }
    if (chatId !== link.chatId) {
      await send(token, chatId, 'Ce bot est privé.');
      return;
    }
    const cmd = text.toLowerCase();
    if (cmd === '/aide' || cmd === '/help' || cmd === '/start') {
      await send(token, chatId, HELP);
      return;
    }
    if (cmd === '/statut' || cmd === '/status') {
      await send(token, chatId, await telegramStatus(db, link.orgId));
      return;
    }
    if (cmd === '/nouveau' || cmd === '/new') {
      fresh.add(chatId);
      await appendTelegramMessage(db, {
        orgId: link.orgId,
        chatId,
        role: 'reset',
        text: '/nouveau',
      });
      await send(token, chatId, 'D’accord, on repart de zéro.');
      return;
    }
    if (!link.agentId) {
      await send(
        token,
        chatId,
        'Choisis d’abord l’agent qui te répond (QG › Réglages › Telegram).',
      );
      return;
    }
    // Conversation directe : l'agent répond en quelques secondes ; il lance une mission seulement
    // quand la demande exige un vrai travail. Repli sur le mode mission si le modèle est absent.
    if (cfg.chat) {
      const typing = (): Promise<unknown> =>
        call(token, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => null);
      void typing();
      const keepTyping = setInterval(() => void typing(), 4500);
      let answer: Awaited<ReturnType<TelegramChat>> | null = null;
      try {
        await appendTelegramMessage(db, { orgId: link.orgId, chatId, role: 'user', text });
        answer = await cfg.chat({ orgId: link.orgId, agentId: link.agentId, chatId, text });
      } catch (err) {
        cfg.log('telegram : réponse directe impossible', { err: String(err).slice(0, 120) });
      } finally {
        clearInterval(keepTyping);
      }
      if (answer) {
        await appendTelegramMessage(db, {
          orgId: link.orgId,
          chatId,
          role: 'assistant',
          text: answer.reply,
          model: answer.model ?? null,
          costMicros: answer.costMicros ?? null,
        });
        if (answer.reply.trim()) {
          await send(
            token,
            chatId,
            answer.reply,
            answer.offerGmail
              ? {
                  reply_markup: {
                    inline_keyboard: [
                      [{ text: '✅ Donner Gmail à cet agent', callback_data: 'gm:grant' }],
                    ],
                  },
                }
              : {},
          );
        }
        if (answer.mission) {
          await propose({
            link,
            token,
            chatId,
            agentId: link.agentId,
            title: answer.mission.title,
            instructions: `${answer.mission.instructions.slice(0, 3800)}\n\n(Demande du dirigeant sur Telegram : « ${text.slice(0, 300)} ». Résultat concis, adapté à une messagerie.)`,
            costCapMicros: answer.mission.costCapMicros ?? null,
            estimateMicros: answer.mission.estimateMicros ?? null,
            estimate: answer.mission.estimate ?? null,
            followUpOf: null,
          });
        }
        return;
      }
    }
    // Sans modèle de conversation : la demande devient une proposition de mission (ou la suite de
    // la dernière mission terminée), lancée seulement après validation.
    const prev = fresh.has(chatId) ? null : await lastTelegramTask(db, link.orgId, chatId);
    fresh.delete(chatId);
    const recent =
      prev &&
      prev.agentId === link.agentId &&
      prev.status === 'succeeded' &&
      prev.endedAt &&
      Date.now() - prev.endedAt.getTime() < THREAD_WINDOW_MS;
    await propose({
      link,
      token,
      chatId,
      agentId: link.agentId,
      title: recent
        ? `Suite : ${prev.title}`
        : `Telegram : ${text.replace(/\s+/g, ' ').slice(0, 70)}`,
      instructions: recent
        ? text.slice(0, 2500)
        : `Message reçu du dirigeant sur Telegram (réponds de façon concise, adaptée à une messagerie) :\n${text.slice(0, 3500)}`,
      costCapMicros: null,
      estimateMicros: null,
      estimate: null,
      followUpOf: recent ? prev.id : null,
    });
  };

  /** Proposition de mission : rien n'est lancé avant « ✅ Lancer » dans la conversation reliée. */
  const propose = async (p: {
    link: Awaited<ReturnType<typeof activeTelegramLinks>>[number];
    token: string;
    chatId: string;
    agentId: string;
    title: string;
    instructions: string;
    costCapMicros: number | null;
    estimateMicros: number | null;
    estimate: string | null;
    followUpOf: string | null;
  }): Promise<void> => {
    const id = await proposeTelegramMission(db, {
      orgId: p.link.orgId,
      chatId: p.chatId,
      agentId: p.agentId,
      title: p.title,
      instructions: p.instructions,
      costCapMicros: p.costCapMicros,
      estimateMicros: p.estimateMicros,
      followUpOf: p.followUpOf,
    });
    const brief = p.instructions.split('\n\n(Demande du dirigeant')[0]!.replace(/\s+/g, ' ').trim();
    await send(
      p.token,
      p.chatId,
      [
        `📝 ${p.followUpOf ? 'Suite de mission proposée' : 'Mission proposée'} : ${p.title}`,
        `🎯 Consigne : ${brief}`,
        p.estimate ?? '',
        'Je la lance ?',
      ]
        .filter(Boolean)
        .join('\n'),
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Lancer', callback_data: `ms:${id}:a` },
              { text: '✖ Annuler', callback_data: `ms:${id}:r` },
            ],
          ],
        },
      },
    );
  };

  /** « ✅ Lancer » / « ✖ Annuler » sur une proposition de mission. */
  const decideMission = async (
    link: Awaited<ReturnType<typeof activeTelegramLinks>>[number],
    token: string,
    q: NonNullable<Update['callback_query']>,
    id: string,
    launch: boolean,
  ): Promise<void> => {
    const chatId = String(q.message!.chat.id);
    const r = await decideTelegramMission(db, { orgId: link.orgId, chatId, id, launch });
    const mark = async (suffix: string): Promise<void> => {
      await call(token, 'editMessageText', {
        chat_id: chatId,
        message_id: q.message!.message_id,
        text: `${q.message!.text ?? ''}\n\n${suffix}`.slice(0, 4000),
      }).catch(() => null);
    };
    if (!r.decided) {
      const label = r.status === 'expired' ? 'Proposition expirée' : `Déjà traitée (${r.status})`;
      await call(token, 'answerCallbackQuery', { callback_query_id: q.id, text: label });
      await mark(r.status === 'expired' ? '⌛ Expirée : redemande-moi si besoin.' : `ℹ️ ${label}`);
      return;
    }
    if (!launch) {
      await call(token, 'answerCallbackQuery', { callback_query_id: q.id, text: '✖ Annulée' });
      await mark('✖ Annulée : rien n’a été lancé.');
      return;
    }
    const m = r.mission;
    const actor = { kind: 'user' as const, id: link.updatedBy.replace(/^user:/, '') };
    try {
      const task = m.followUpOf
        ? await createFollowUp(db, {
            orgId: link.orgId,
            taskId: m.followUpOf,
            instructions: m.instructions,
            actor,
            idempotencyKey: `tgm:${m.id}`,
          })
        : (
            await createTask(db, {
              orgId: link.orgId,
              kind: 'custom',
              agentId: m.agentId,
              mission: { title: m.title, instructions: m.instructions },
              requester: actor,
              idempotencyKey: `tgm:${m.id}`,
              ...(m.costCapMicros ? { costCapMicros: m.costCapMicros } : {}),
            })
          ).task;
      await recordTelegramThread(db, { orgId: link.orgId, taskId: task.id, chatId });
      await call(token, 'answerCallbackQuery', { callback_query_id: q.id, text: '🚀 Lancée' });
      await mark('✅ Validée');
      const agent = await db.agent.findFirst({
        where: { id: task.agentId ?? m.agentId, orgId: link.orgId },
        select: { name: true },
      });
      await send(
        token,
        chatId,
        formatMissionLaunch({
          taskId: task.id,
          title: task.title,
          agentName: agent?.name ?? 'L’agent',
          brief: m.instructions.split('\n\n(Demande du dirigeant')[0]!,
          followUp: !!m.followUpOf,
          estimateMicros: m.estimateMicros,
          capMicros: m.costCapMicros,
        }),
      );
    } catch (e) {
      const msg = e instanceof DomainError ? e.message : 'erreur inattendue';
      await call(token, 'answerCallbackQuery', { callback_query_id: q.id, text: 'Non lancée' });
      await send(token, chatId, `⚠️ Mission non lancée : ${msg}`);
    }
  };

  const handleCallback = async (
    link: Awaited<ReturnType<typeof activeTelegramLinks>>[number],
    token: string,
    u: Update,
  ): Promise<void> => {
    const q = u.callback_query!;
    const chatId = q.message ? String(q.message.chat.id) : '';
    if (q.data === 'gm:grant' && chatId === link.chatId && link.agentId) {
      // Décision du dirigeant (conversation reliée par code) : l'agent ne s'accorde rien lui-même.
      try {
        await addAgentCatalogTool(db, {
          orgId: link.orgId,
          actorId: link.updatedBy.replace(/^user:/, ''),
          agentId: link.agentId,
          toolId: 'gmail',
          actions: ['list_inbox', 'read_email', 'draft_email', 'send_email'],
          validateCatalog: (g, allowDemoTools, role) => validateGrants(g, { allowDemoTools, role }),
        });
        await call(token, 'answerCallbackQuery', {
          callback_query_id: q.id,
          text: '✅ Gmail ajouté',
        });
        await send(
          token,
          chatId,
          '✅ Gmail ajouté à mes outils (lister, lire, brouillon ; chaque envoi te sera demandé avant de partir). Redemande-moi ce que tu veux faire avec tes emails.',
        );
      } catch (e) {
        const msg = e instanceof DomainError ? e.message : 'erreur';
        await call(token, 'answerCallbackQuery', {
          callback_query_id: q.id,
          text: msg.slice(0, 180),
        });
      }
      return;
    }
    const ms = /^ms:([0-9a-f-]{36}):(a|r)$/.exec(q.data ?? '');
    if (ms && q.message && chatId === link.chatId) {
      await decideMission(link, token, q, ms[1]!, ms[2] === 'a');
      return;
    }
    const m = /^ap:([0-9a-f-]{36}):(a|r)$/.exec(q.data ?? '');
    if (!m || chatId !== link.chatId) {
      await call(token, 'answerCallbackQuery', { callback_query_id: q.id, text: 'Action refusée' });
      return;
    }
    const decision = m[2] === 'a' ? 'approved' : 'rejected';
    try {
      const r = await decideApproval(db, {
        orgId: link.orgId,
        approvalId: m[1]!,
        decision,
        reviewer: { kind: 'user', id: link.updatedBy.replace(/^user:/, '') },
        reason: decision === 'approved' ? 'Validé depuis Telegram' : 'Refusé depuis Telegram',
      });
      if (r.workflowId && cfg.signalApproval) {
        await cfg.signalApproval(r.workflowId, m[1]!, decision).catch(() => undefined);
      }
      const label = decision === 'approved' ? '✅ Validé' : '✖ Refusé';
      await call(token, 'answerCallbackQuery', { callback_query_id: q.id, text: label });
      if (q.message)
        await call(token, 'editMessageText', {
          chat_id: chatId,
          message_id: q.message.message_id,
          text: `${q.message.text ?? ''}\n\n${r.changed ? label : `Déjà traité (${r.approval.status})`}`.slice(
            0,
            4000,
          ),
        });
    } catch (e) {
      const msg = e instanceof DomainError ? e.message : 'erreur';
      await call(token, 'answerCallbackQuery', {
        callback_query_id: q.id,
        text: msg.slice(0, 180),
      });
    }
  };

  const tick = async (): Promise<void> => {
    if (!cfg.secretKey) return;
    for (const link of await activeTelegramLinks(db)) {
      try {
        const token = openSecret(link.tokenSealed, cfg.secretKey);
        // 1. Messages et boutons reçus.
        const updates = (await call(token, 'getUpdates', {
          offset: Number(link.updateOffset) + 1,
          timeout: 0,
          allowed_updates: ['message', 'callback_query'],
        })) as Update[];
        for (const u of updates) {
          if (u.message) await handleMessage(link, token, u);
          else if (u.callback_query) await handleCallback(link, token, u);
          await setTelegramOffset(db, link.orgId, BigInt(u.update_id));
        }
        if (!link.chatId) continue;
        // 2. Réponses des missions terminées.
        for (const r of await telegramRepliesDue(db, link.orgId)) {
          const body = formatMissionOutcome(r);
          await send(token, r.chatId, body);
          await appendTelegramMessage(db, {
            orgId: link.orgId,
            chatId: r.chatId,
            role: 'assistant',
            text: body,
          });
          await markTelegramReplied(db, r.taskId);
        }
        // 3. Validations demandées.
        for (const a of await newTelegramApprovals(db, link.orgId, link.lastApprovalAt)) {
          const what =
            a.kind === 'agent_hire'
              ? `Recrutement : ${String((a.safePreview as Record<string, unknown>)['name'] ?? '')} · ${String((a.safePreview as Record<string, unknown>)['title'] ?? '')}`
              : `${a.toolId ?? ''} · ${a.action ?? ''}`;
          // Détail complet de ce qui sera fait (destinataire, objet, texte…), secrets masqués.
          const preview = Object.entries((a.safePreview ?? {}) as Record<string, unknown>)
            .filter(([k]) => !['tool', 'action', 'mode'].includes(k))
            .map(([k, v]) => `${PREVIEW_LABELS[k] ?? k} : ${String(v)}`)
            .join('\n');
          await send(
            token,
            link.chatId,
            `🔔 Validation demandée par ${a.agentName}\n${what}\n\n${a.riskReason}${a.kind === 'agent_hire' || !preview ? '' : `\n\n${preview}`}`,
            {
              reply_markup: {
                inline_keyboard: [
                  [
                    { text: '✅ Valider', callback_data: `ap:${a.id}:a` },
                    { text: '✖ Refuser', callback_data: `ap:${a.id}:r` },
                  ],
                ],
              },
            },
          );
        }
      } catch (err) {
        // Jeton masqué au cas où une erreur réseau contiendrait l'adresse appelée.
        const err2 = String(err)
          .replace(/bot\d+:[\w-]+/g, 'bot***')
          .slice(0, 160);
        cfg.log('telegram : échec du cycle', { orgId: link.orgId, err: err2 });
      }
    }
  };

  return { tick, call };
}
