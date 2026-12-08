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
  type InboundMedia,
  type MediaHint,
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
 *
 * Tous les contenus sont lus (ADR-088) : texte, photos et albums, documents, vocaux, fichiers
 * audio, vidéos, messages vidéo, GIF, stickers, lieux, contacts, sondages, messages transférés.
 * Répondre à un fichier déjà envoyé le fait relire avec la nouvelle question.
 */
export type TelegramApprovalSignal = ApprovalSignal;

export interface TelegramBridge {
  tick(): Promise<void>;
  /** Appel direct de l'API Telegram (vérification du jeton, message de test). */
  call(token: string, method: string, body: Record<string, unknown>): Promise<unknown>;
}

interface TgFile {
  file_id: string;
  file_size?: number;
  mime_type?: string;
  file_name?: string;
  duration?: number;
  thumbnail?: { file_id: string };
}
interface TgLocation {
  latitude: number;
  longitude: number;
}
interface TgUser {
  first_name?: string;
  last_name?: string;
}
export interface TgMessage {
  chat: { id: number | string };
  message_id?: number;
  /** Identifiant commun aux pièces d'un même album. */
  media_group_id?: string;
  text?: string;
  caption?: string;
  photo?: { file_id: string; file_size?: number }[];
  document?: TgFile;
  voice?: TgFile;
  audio?: TgFile & { title?: string; performer?: string };
  video?: TgFile;
  video_note?: TgFile;
  animation?: TgFile;
  sticker?: {
    file_id: string;
    file_size?: number;
    emoji?: string;
    is_animated?: boolean;
    is_video?: boolean;
    thumbnail?: { file_id: string };
  };
  location?: TgLocation;
  venue?: { location: TgLocation; title?: string; address?: string };
  contact?: { phone_number?: string; first_name?: string; last_name?: string };
  poll?: { question?: string; options?: { text?: string }[] };
  dice?: { emoji?: string; value?: number };
  forward_origin?: {
    sender_user?: TgUser;
    sender_user_name?: string;
    chat?: { title?: string };
    sender_chat?: { title?: string };
  };
  reply_to_message?: TgMessage;
  quote?: { text?: string };
  story?: unknown;
  game?: unknown;
  invoice?: unknown;
  paid_media?: unknown;
  giveaway?: unknown;
  checklist?: unknown;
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

/** Texte venu d'un tiers (nom, titre, citation) : une seule ligne, longueur bornée. */
const clean = (s: string | undefined, max: number): string =>
  (s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const fileOf = (f: TgFile, hint: MediaHint, mime: string, name?: string): InboundMedia => {
  const fileName = clean(f.file_name ?? name, 160);
  return {
    mediaRef: f.file_id,
    mime: f.mime_type ?? mime,
    hint,
    ...(fileName ? { fileName } : {}),
    ...(f.file_size ? { size: f.file_size } : {}),
    ...(f.duration ? { duration: f.duration } : {}),
    ...(f.thumbnail ? { thumbRef: f.thumbnail.file_id } : {}),
  };
};

/** Pièce jointe d'un message Telegram, quel que soit son type (null : aucune). */
export function telegramMedia(m: TgMessage): InboundMedia | null {
  // Un GIF arrive à la fois comme `animation` et comme `document` : l'animation prime.
  if (m.animation) return fileOf(m.animation, 'animation', 'video/mp4');
  if (m.voice) return fileOf(m.voice, 'voice', 'audio/ogg');
  if (m.audio) {
    const title = [m.audio.performer, m.audio.title].filter(Boolean).join(' - ');
    return fileOf(m.audio, 'audio', 'audio/mpeg', title);
  }
  if (m.video) return fileOf(m.video, 'video', 'video/mp4');
  if (m.video_note) return fileOf(m.video_note, 'video_note', 'video/mp4');
  if (m.photo?.length) {
    // La dernière taille est la plus grande.
    const best = m.photo[m.photo.length - 1]!;
    return {
      mediaRef: best.file_id,
      mime: 'image/jpeg',
      hint: 'photo',
      ...(best.file_size ? { size: best.file_size } : {}),
    };
  }
  if (m.sticker) {
    const st = m.sticker;
    // Sticker animé ou vidéo : son image fixe suffit pour comprendre ce qu'il montre.
    const still = !st.is_animated && !st.is_video;
    return {
      mediaRef: still ? st.file_id : (st.thumbnail?.file_id ?? st.file_id),
      mime: still || st.thumbnail ? 'image/webp' : 'application/octet-stream',
      hint: 'sticker',
      ...(st.emoji ? { emoji: clean(st.emoji, 8) } : {}),
    };
  }
  if (m.document) return fileOf(m.document, 'document', 'application/octet-stream');
  return null;
}

/** Contenus sans fichier (lieu, contact, sondage, dé) : décrits en une ligne pour l'agent. */
export function telegramSharedText(m: TgMessage): string | null {
  const loc = m.venue?.location ?? m.location;
  if (loc && Number.isFinite(loc.latitude) && Number.isFinite(loc.longitude)) {
    const name = m.venue
      ? [clean(m.venue.title, 120), clean(m.venue.address, 200)].filter(Boolean).join(', ')
      : '';
    return `📍 Lieu partagé${name ? ` : ${name}` : ''} (coordonnées ${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)} · https://www.google.com/maps?q=${loc.latitude},${loc.longitude})`;
  }
  if (m.contact) {
    const name = clean([m.contact.first_name, m.contact.last_name].filter(Boolean).join(' '), 120);
    const phone = clean(m.contact.phone_number, 40);
    return `👤 Contact partagé : ${[name, phone].filter(Boolean).join(', ') || 'sans détail'}`;
  }
  if (m.poll) {
    const options = (m.poll.options ?? [])
      .map((o) => clean(o.text, 100))
      .filter(Boolean)
      .slice(0, 12);
    return `📊 Sondage : « ${clean(m.poll.question, 300)} »${options.length ? ` — choix : ${options.join(' · ')}` : ''}`;
  }
  if (m.dice) return `🎲 ${clean(m.dice.emoji, 8) || 'Dé'} : ${m.dice.value ?? '?'}`;
  return null;
}

const forwardedFrom = (o: NonNullable<TgMessage['forward_origin']>): string => {
  const name = clean(
    o.sender_user
      ? [o.sender_user.first_name, o.sender_user.last_name].filter(Boolean).join(' ')
      : (o.sender_user_name ?? o.chat?.title ?? o.sender_chat?.title),
    80,
  );
  return name ? `Message transféré de ${name}` : 'Message transféré';
};

/** Types que le bot reçoit sans pouvoir en lire le contenu. */
const UNREADABLE = ['story', 'game', 'invoice', 'paid_media', 'giveaway', 'checklist'] as const;

/** Type annoncé d'après l'extension, quand Telegram n'en donne pas (le contenu est revérifié). */
const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
};
/** Limite de téléchargement d'un fichier par un bot Telegram. */
const TELEGRAM_MAX_FILE = 20 * 1024 * 1024;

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
    media?: MessagingCoreConfig['media'];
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
    ...(cfg.media ? { media: cfg.media } : {}),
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
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`téléchargement ${res.status}`);
      if (Number(res.headers.get('content-length') ?? 0) > TELEGRAM_MAX_FILE) {
        throw new Error('file is too big');
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      const ext = f.file_path.split('.').pop()?.toLowerCase() ?? '';
      return { bytes, mime: EXT_MIME[ext] ?? 'application/octet-stream' };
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

  /** `album` : autres messages du même envoi groupé (photos ou fichiers envoyés ensemble). */
  const handleUpdate = async (
    link: Link,
    t: MessagingTransport,
    u: Update,
    album: TgMessage[] = [],
  ): Promise<void> => {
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
    const forwarded = msg.forward_origin ? forwardedFrom(msg.forward_origin) : null;
    const all = [msg, ...album];
    const [first, ...more] = all.flatMap((m) => {
      const item = telegramMedia(m);
      return item ? [item] : [];
    });
    if (first) {
      const said = all.map((m) => m.caption?.trim()).find(Boolean);
      const caption = said ? (forwarded ? `[${forwarded}] ${said}` : said) : undefined;
      await core.handle(ctx, t, {
        kind: 'media',
        ...first,
        // Un vocal transféré n'est pas une demande dictée : c'est un enregistrement à analyser.
        ...(forwarded && first.hint === 'voice' ? { hint: 'audio' as const } : {}),
        ...(caption ? { caption } : {}),
        ...(more.length ? { more } : {}),
      });
      return;
    }
    const shared = telegramSharedText(msg);
    if (shared) {
      await core.handle(ctx, t, {
        kind: 'text',
        text: forwarded ? `${forwarded} :\n${shared}` : shared,
      });
      return;
    }
    if (!text) {
      if (UNREADABLE.some((k) => msg[k] !== undefined)) {
        await t.send(
          chatId,
          '📎 Je ne peux pas lire ce type de message. Envoie-moi plutôt un texte, une photo, un document, un enregistrement audio ou une vidéo.',
        );
      }
      return;
    }
    // Message transféré : un contenu à lire, jamais une commande.
    if (forwarded) {
      await core.handle(ctx, t, { kind: 'text', text: `${forwarded} :\n${text}` });
      return;
    }
    const reply = msg.reply_to_message;
    if (reply && !/^[/@]/.test(text)) {
      // Réponse à un fichier déjà envoyé : il est relu avec cette nouvelle question.
      const replied = telegramMedia(reply);
      if (replied) {
        await core.handle(ctx, t, { kind: 'media', ...replied, caption: text });
        return;
      }
      const quoted = clean(
        msg.quote?.text ?? reply.text ?? reply.caption ?? telegramSharedText(reply) ?? '',
        600,
      );
      if (quoted) {
        await core.handle(ctx, t, {
          kind: 'text',
          text,
          context: `[En réponse à ce message : « ${quoted} »]`,
        });
        return;
      }
    }
    await core.handle(ctx, t, { kind: 'text', text });
  };

  /** Albums vus en fin de lot : traités au cycle suivant, le reste de l'envoi arrive peut-être. */
  const pendingAlbums = new Set<string>();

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
        let i = 0;
        while (i < updates.length) {
          const u = updates[i]!;
          // Un album arrive en plusieurs messages à la suite : ils sont lus comme un seul envoi.
          const group = u.message?.media_group_id;
          let end = i + 1;
          if (group) {
            while (end < updates.length && updates[end]!.message?.media_group_id === group) end++;
            const key = `${link.orgId}:${group}`;
            if (end === updates.length && !pendingAlbums.has(key)) {
              if (pendingAlbums.size > 200) pendingAlbums.clear();
              pendingAlbums.add(key);
              break;
            }
            pendingAlbums.delete(key);
          }
          const album = updates.slice(i + 1, end).flatMap((x) => (x.message ? [x.message] : []));
          try {
            await handleUpdate(link, t, u, album);
          } finally {
            await setTelegramOffset(db, link.orgId, BigInt(updates[end - 1]!.update_id));
          }
          i = end;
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
