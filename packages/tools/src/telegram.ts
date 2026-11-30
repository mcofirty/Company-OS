import {
  activeTelegramLinks,
  linkTelegramChat,
  newTelegramApprovals,
  setTelegramOffset,
  type Db,
} from '@company-os/db';
import { openSecret } from '@company-os/policies';
import {
  createMessagingCore,
  MESSAGING_HELP,
  type ApprovalSignal,
  type ChatButton,
  type ChannelContext,
  type MessagingCoreConfig,
  type MessagingTransport,
  type TelegramChat,
} from './messaging';

/**
 * Pont Telegram (sans adresse publique : interrogation getUpdates toutes les quelques secondes).
 * Le transport Telegram (texte découpé, boutons, édition, fichiers, pièces jointes) alimente le
 * cœur de messagerie commun (./messaging) : discussion, propositions validées, comptes rendus,
 * validations, briefing, suivi en direct. Seule la conversation reliée par le code est écoutée ;
 * le jeton n'apparaît jamais dans les logs.
 */
export type TelegramApprovalSignal = ApprovalSignal;

export interface TelegramBridge {
  tick(): Promise<void>;
  /** Appel direct de l'API Telegram (vérification du jeton, message de test). */
  call(token: string, method: string, body: Record<string, unknown>): Promise<unknown>;
}

interface TgMessage {
  chat: { id: number | string };
  message_id?: number;
  text?: string;
  caption?: string;
  photo?: { file_id: string; file_size?: number }[];
  document?: { file_id: string; mime_type?: string; file_name?: string };
  voice?: { file_id: string; mime_type?: string };
  audio?: { file_id: string; mime_type?: string };
}
interface Update {
  update_id: number;
  message?: TgMessage;
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat: { id: number | string }; message_id: number; text?: string };
  };
}

/** Découpe un long texte en messages de 3 900 caractères au plus (limite Telegram : 4 096). */
export const chunkText = (text: string, max = 3900): string[] => {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const cut = Math.max(
      rest.lastIndexOf('\n\n', max),
      rest.lastIndexOf('\n', max),
      rest.lastIndexOf('. ', max),
    );
    const at = cut > max * 0.4 ? cut + 1 : max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out.length ? out : [''];
};

export function createTelegramBridge(
  db: Db,
  cfg: {
    secretKey: Buffer | null;
    log: (msg: string, extra?: Record<string, unknown>) => void;
    fetchImpl?: typeof fetch;
    signalApproval?: TelegramApprovalSignal;
    /** Conversation directe (worker : seul processus qui a accès au modèle). */
    chat?: TelegramChat;
    transcribe?: MessagingCoreConfig['transcribe'];
    claude?: MessagingCoreConfig['claude'];
    mailDigest?: MessagingCoreConfig['mailDigest'];
  },
): TelegramBridge {
  const doFetch = cfg.fetchImpl ?? fetch;
  const core = createMessagingCore(db, {
    log: cfg.log,
    ...(cfg.chat ? { chat: cfg.chat } : {}),
    ...(cfg.claude ? { claude: cfg.claude } : {}),
    ...(cfg.signalApproval ? { signalApproval: cfg.signalApproval } : {}),
    ...(cfg.transcribe ? { transcribe: cfg.transcribe } : {}),
    ...(cfg.mailDigest ? { mailDigest: cfg.mailDigest } : {}),
  });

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

  const keyboard = (buttons?: ChatButton[][]) =>
    buttons?.length
      ? {
          reply_markup: {
            inline_keyboard: buttons.map((row) =>
              row.map((b) => ({ text: b.text, callback_data: b.data.slice(0, 64) })),
            ),
          },
        }
      : {};

  const transport = (token: string): MessagingTransport => ({
    channel: 'telegram',
    async send(chatId, text, buttons) {
      const parts = chunkText(text);
      let last: { message_id?: number } | null = null;
      for (const [i, part] of parts.entries()) {
        last = (await call(token, 'sendMessage', {
          chat_id: chatId,
          text: part,
          disable_web_page_preview: true,
          // Boutons éventuels : sur le dernier morceau seulement.
          ...(i === parts.length - 1 ? keyboard(buttons) : {}),
        })) as { message_id?: number } | null;
      }
      return last?.message_id !== undefined ? String(last.message_id) : null;
    },
    async edit(chatId, messageId, text) {
      await call(token, 'editMessageText', {
        chat_id: chatId,
        message_id: Number(messageId),
        text: text.slice(0, 4000),
        disable_web_page_preview: true,
      });
    },
    async ack(ackId, text) {
      await call(token, 'answerCallbackQuery', {
        callback_query_id: ackId,
        text: text.slice(0, 180),
      });
    },
    async typing(chatId) {
      await call(token, 'sendChatAction', { chat_id: chatId, action: 'typing' });
    },
    async sendFile(chatId, file, caption) {
      const form = new FormData();
      form.append('chat_id', chatId);
      if (caption) form.append('caption', caption.slice(0, 1000));
      form.append(
        'document',
        new Blob([new Uint8Array(file.bytes)], { type: file.mime }),
        file.name,
      );
      const res = await doFetch(`https://api.telegram.org/bot${token}/sendDocument`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        body: form,
      });
      if (!res.ok) throw new Error(`Telegram sendDocument : ${res.status}`);
    },
    async fetchMedia(fileId) {
      const f = (await call(token, 'getFile', { file_id: fileId })) as { file_path?: string };
      if (!f.file_path) throw new Error('fichier introuvable');
      const res = await doFetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`téléchargement ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const ext = f.file_path.split('.').pop()?.toLowerCase() ?? '';
      const mime =
        ext === 'jpg' || ext === 'jpeg'
          ? 'image/jpeg'
          : ext === 'png'
            ? 'image/png'
            : ext === 'webp'
              ? 'image/webp'
              : ext === 'pdf'
                ? 'application/pdf'
                : ext === 'oga' || ext === 'ogg'
                  ? 'audio/ogg'
                  : 'application/octet-stream';
      return { bytes, mime };
    },
  });

  type Link = Awaited<ReturnType<typeof activeTelegramLinks>>[number];
  const contextOf = (link: Link): ChannelContext => ({
    orgId: link.orgId,
    chatId: link.chatId!,
    defaultAgentId: link.agentId,
    adminId: link.updatedBy.replace(/^user:/, ''),
    label: 'Telegram',
  });

  const handleUpdate = async (link: Link, t: MessagingTransport, u: Update): Promise<void> => {
    if (u.callback_query) {
      const q = u.callback_query;
      const chatId = q.message ? String(q.message.chat.id) : '';
      if (!link.chatId || chatId !== link.chatId) {
        await t.ack?.(q.id, 'Action refusée');
        return;
      }
      await core.handle(contextOf(link), t, {
        kind: 'button',
        data: q.data ?? '',
        ackId: q.id,
        ...(q.message
          ? { messageId: String(q.message.message_id), messageText: q.message.text ?? '' }
          : {}),
      });
      return;
    }
    const msg = u.message;
    if (!msg) return;
    const chatId = String(msg.chat.id);
    const text = (msg.text ?? '').trim();
    // Liaison : seul le premier message contenant le code relie la conversation.
    if (!link.chatId) {
      const sent = text.replace(/^\/start\s*/i, '');
      if (sent && (await linkTelegramChat(db, link.orgId, chatId, sent))) {
        link.chatId = chatId;
        await t.send(chatId, `✅ Conversation reliée à ton QG.\n\n${MESSAGING_HELP}`);
      } else {
        await t.send(chatId, 'Envoie le code affiché dans le QG (Réglages › Telegram).');
      }
      return;
    }
    if (chatId !== link.chatId) {
      await t.send(chatId, 'Ce bot est privé.');
      return;
    }
    const ctx = contextOf(link);
    const caption = msg.caption ?? undefined;
    if (msg.voice || msg.audio) {
      const v = (msg.voice ?? msg.audio)!;
      await core.handle(ctx, t, {
        kind: 'media',
        mediaRef: v.file_id,
        mime: v.mime_type ?? 'audio/ogg',
        voice: true,
      });
    } else if (msg.photo?.length) {
      // Plus grande taille raisonnable (la dernière est la plus grande).
      const best = msg.photo[msg.photo.length - 1]!;
      await core.handle(ctx, t, {
        kind: 'media',
        mediaRef: best.file_id,
        mime: 'image/jpeg',
        ...(caption ? { caption } : {}),
      });
    } else if (msg.document) {
      await core.handle(ctx, t, {
        kind: 'media',
        mediaRef: msg.document.file_id,
        mime: msg.document.mime_type ?? 'application/octet-stream',
        ...(msg.document.file_name ? { fileName: msg.document.file_name } : {}),
        ...(caption ? { caption } : {}),
      });
    } else if (text) {
      await core.handle(ctx, t, { kind: 'text', text });
    }
  };

  const tick = async (): Promise<void> => {
    if (!cfg.secretKey) return;
    for (const link of await activeTelegramLinks(db)) {
      try {
        const token = openSecret(link.tokenSealed, cfg.secretKey);
        const t = transport(token);
        // 1. Messages et boutons reçus.
        const updates = (await call(token, 'getUpdates', {
          offset: Number(link.updateOffset) + 1,
          timeout: 0,
          allowed_updates: ['message', 'callback_query'],
        })) as Update[];
        for (const u of updates) {
          try {
            await handleUpdate(link, t, u);
          } finally {
            await setTelegramOffset(db, link.orgId, BigInt(u.update_id));
          }
        }
        if (!link.chatId) continue;
        // 2. Comptes rendus, suivi, validations, briefing.
        await core.deliver(contextOf(link), t, () =>
          newTelegramApprovals(db, link.orgId, link.lastApprovalAt),
        );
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
