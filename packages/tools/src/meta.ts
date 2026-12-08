import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  activeChannelLinks,
  approvalsSince,
  claimChannelPayload,
  linkChannelChat,
  pendingChannelPayloads,
  setChannelApprovalCursor,
  type Db,
  type MetaChannel,
} from '@company-os/db';
import { openSecret } from '@company-os/policies';
import {
  ChannelClosedError,
  createMessagingCore,
  MESSAGING_HELP,
  type ChatButton,
  type ChannelContext,
  type Inbound,
  type MessagingCoreConfig,
  type MessagingTransport,
} from './messaging';
import { MAX_ITEM_BYTES } from './media-intake';
import { chunkText } from './telegram';

/**
 * WhatsApp (Cloud API) et Messenger (Send API) via la Graph API de Meta. Les webhooks arrivent à
 * l'API (signature vérifiée, stockés dans `channel_inbox`) ; le worker les traite ici avec le même
 * cœur que Telegram. Seule la conversation reliée par le code du QG est servie. Les jetons sont
 * déchiffrés le temps de l'appel et jamais journalisés.
 */
export const GRAPH = 'https://graph.facebook.com/v21.0';

export interface MetaConfig {
  accessToken: string;
  appSecret: string;
}

/** Signature X-Hub-Signature-256 d'un webhook Meta (corps brut, clé secrète de l'application). */
export function verifyMetaSignature(
  raw: Buffer,
  header: string | undefined,
  appSecret: string,
): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', appSecret).update(raw).digest();
  const got = Buffer.from(header.slice(7), 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const prefixOf = (c: MetaChannel): string => (c === 'whatsapp' ? 'wa:' : 'fb:');
const labelOf = (c: MetaChannel): string => (c === 'whatsapp' ? 'WhatsApp' : 'Messenger');

/** Hors de la fenêtre de 24 h (ou destinataire injoignable) : inutile de réessayer. */
const isWindowError = (code: number | undefined): boolean =>
  code === 131047 || code === 131026 || code === 10 || code === 551 || code === 2018278;

async function graph(
  doFetch: typeof fetch,
  token: string,
  path: string,
  init: { method?: string; json?: unknown; form?: FormData } = {},
): Promise<Record<string, unknown>> {
  const res = await doFetch(`${GRAPH}/${path}`, {
    method: init.method ?? (init.json || init.form ? 'POST' : 'GET'),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.json ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.json ? { body: JSON.stringify(init.json) } : init.form ? { body: init.form } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = (json['error'] ?? {}) as { message?: string; code?: number };
    if (isWindowError(err.code)) throw new ChannelClosedError(err.message ?? 'fenêtre fermée');
    throw new Error(`Meta ${res.status} : ${String(err.message ?? '').slice(0, 120)}`);
  }
  return json;
}

const short = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Fichier annoncé trop lourd : refusé avant d'être chargé en mémoire. */
const refuseTooBig = (res: Response): void => {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_ITEM_BYTES) {
    throw new Error('file is too big');
  }
};

export function whatsappTransport(
  doFetch: typeof fetch,
  phoneNumberId: string,
  token: string,
): MessagingTransport {
  const to = (chatId: string): string => chatId.replace(/^wa:/, '');
  const post = (json: Record<string, unknown>) =>
    graph(doFetch, token, `${phoneNumberId}/messages`, {
      json: { messaging_product: 'whatsapp', recipient_type: 'individual', ...json },
    });
  const idOf = (r: Record<string, unknown>): string | null =>
    ((r['messages'] as { id?: string }[] | undefined)?.[0]?.id as string | undefined) ?? null;
  return {
    channel: 'whatsapp',
    async send(chatId, text, buttons) {
      const parts = chunkText(text, 3900);
      const flat = (buttons ?? []).flat().slice(0, 10);
      let last: string | null = null;
      // Boutons : message interactif (corps ≤ 1 024 caractères) ; sinon texte puis boutons.
      const withButtons = flat.length > 0 && parts[parts.length - 1]!.length <= 1000;
      for (const [i, part] of parts.entries()) {
        if (withButtons && i === parts.length - 1) break;
        last = idOf(
          await post({ to: to(chatId), type: 'text', text: { body: part, preview_url: false } }),
        );
      }
      if (flat.length > 0) {
        const body = withButtons ? parts[parts.length - 1]! : 'Que veux-tu faire ?';
        const interactive =
          flat.length <= 3
            ? {
                type: 'button',
                body: { text: body },
                action: {
                  buttons: flat.map((b) => ({
                    type: 'reply',
                    reply: { id: b.data, title: short(b.text, 20) },
                  })),
                },
              }
            : {
                type: 'list',
                body: { text: body },
                action: {
                  button: 'Choisir',
                  sections: [
                    {
                      title: 'Actions',
                      rows: flat.map((b) => ({ id: b.data, title: short(b.text, 24) })),
                    },
                  ],
                },
              };
        last = idOf(await post({ to: to(chatId), type: 'interactive', interactive }));
      }
      return last;
    },
    async sendFile(chatId, file, caption) {
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', file.mime);
      form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.name);
      const up = await graph(doFetch, token, `${phoneNumberId}/media`, { form });
      await post({
        to: to(chatId),
        type: 'document',
        document: { id: up['id'], filename: file.name, ...(caption ? { caption } : {}) },
      });
    },
    async fetchMedia(mediaId) {
      const info = await graph(doFetch, token, mediaId);
      const url = String(info['url'] ?? '');
      if (!url.startsWith('https://')) throw new Error('média introuvable');
      const res = await doFetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`téléchargement ${res.status}`);
      refuseTooBig(res);
      return {
        bytes: Buffer.from(await res.arrayBuffer()),
        mime: String(info['mime_type'] ?? 'application/octet-stream').split(';')[0]!,
      };
    },
  };
}

export function messengerTransport(doFetch: typeof fetch, token: string): MessagingTransport {
  const to = (chatId: string): string => chatId.replace(/^fb:/, '');
  return {
    channel: 'messenger',
    async send(chatId, text, buttons) {
      const parts = chunkText(text, 1900);
      const flat = (buttons ?? []).flat().slice(0, 13);
      let last: string | null = null;
      for (const [i, part] of parts.entries()) {
        const quick =
          i === parts.length - 1 && flat.length
            ? {
                quick_replies: flat.map((b) => ({
                  content_type: 'text',
                  title: short(b.text, 20),
                  payload: b.data,
                })),
              }
            : {};
        const r = await graph(doFetch, token, 'me/messages', {
          json: {
            recipient: { id: to(chatId) },
            messaging_type: 'RESPONSE',
            message: { text: part, ...quick },
          },
        });
        last = (r['message_id'] as string | undefined) ?? null;
      }
      return last;
    },
    async typing(chatId) {
      await graph(doFetch, token, 'me/messages', {
        json: { recipient: { id: to(chatId) }, sender_action: 'typing_on' },
      });
    },
    async sendFile(chatId, file) {
      const form = new FormData();
      form.append('recipient', JSON.stringify({ id: to(chatId) }));
      form.append('messaging_type', 'RESPONSE');
      form.append(
        'message',
        JSON.stringify({ attachment: { type: 'file', payload: { is_reusable: false } } }),
      );
      form.append(
        'filedata',
        new Blob([new Uint8Array(file.bytes)], { type: file.mime }),
        file.name,
      );
      await graph(doFetch, token, 'me/messages', { form });
    },
    async fetchMedia(url) {
      if (!url.startsWith('https://')) throw new Error('pièce jointe invalide');
      const res = await doFetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`téléchargement ${res.status}`);
      refuseTooBig(res);
      return {
        bytes: Buffer.from(await res.arrayBuffer()),
        mime: (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!,
      };
    },
  };
}

/** Événements utiles d'un webhook : expéditeur, compte destinataire et contenu normalisé. */
export interface MetaEvent {
  from: string;
  accountId: string;
  inbound: Inbound;
}

export function parseMetaPayload(channel: MetaChannel, payload: unknown): MetaEvent[] {
  const out: MetaEvent[] = [];
  const p = payload as { entry?: unknown[] };
  for (const entry of p.entry ?? []) {
    if (channel === 'whatsapp') {
      const changes = (entry as { changes?: { value?: Record<string, unknown> }[] }).changes ?? [];
      for (const ch of changes) {
        const v = ch.value ?? {};
        const accountId = String(
          (v['metadata'] as { phone_number_id?: string })?.phone_number_id ?? '',
        );
        for (const m of (v['messages'] as Record<string, unknown>[] | undefined) ?? []) {
          const from = String(m['from'] ?? '');
          const type = String(m['type'] ?? '');
          const media = (k: string) =>
            m[k] as {
              id: string;
              mime_type?: string;
              caption?: string;
              filename?: string;
              voice?: boolean;
            };
          let inbound: Inbound | null = null;
          if (type === 'text')
            inbound = { kind: 'text', text: String((m['text'] as { body?: string })?.body ?? '') };
          else if (type === 'interactive') {
            const it = m['interactive'] as {
              button_reply?: { id: string };
              list_reply?: { id: string };
            };
            const id = it.button_reply?.id ?? it.list_reply?.id;
            if (id) inbound = { kind: 'button', data: id };
          } else if (type === 'button') {
            inbound = {
              kind: 'button',
              data: String((m['button'] as { payload?: string })?.payload ?? ''),
            };
          } else if (
            type === 'image' ||
            type === 'document' ||
            type === 'video' ||
            type === 'sticker'
          ) {
            const x = media(type);
            inbound = {
              kind: 'media',
              mediaRef: x.id,
              mime:
                x.mime_type ??
                (type === 'image'
                  ? 'image/jpeg'
                  : type === 'video'
                    ? 'video/mp4'
                    : type === 'sticker'
                      ? 'image/webp'
                      : 'application/octet-stream'),
              hint: type === 'image' ? 'photo' : type,
              ...(x.caption ? { caption: x.caption } : {}),
              ...(x.filename ? { fileName: x.filename } : {}),
            };
          } else if (type === 'audio') {
            const x = media('audio');
            inbound = {
              kind: 'media',
              mediaRef: x.id,
              mime: x.mime_type ?? 'audio/ogg',
              voice: true,
            };
          }
          if (inbound && from) out.push({ from, accountId, inbound });
        }
      }
    } else {
      const e = entry as { id?: string; messaging?: Record<string, unknown>[] };
      for (const ev of e.messaging ?? []) {
        const from = String((ev['sender'] as { id?: string })?.id ?? '');
        const accountId = String((ev['recipient'] as { id?: string })?.id ?? e.id ?? '');
        const msg = ev['message'] as
          | {
              is_echo?: boolean;
              text?: string;
              quick_reply?: { payload?: string };
              attachments?: { type: string; payload?: { url?: string } }[];
            }
          | undefined;
        const postback = ev['postback'] as { payload?: string } | undefined;
        let inbound: Inbound | null = null;
        if (postback?.payload) inbound = { kind: 'button', data: postback.payload };
        else if (msg && !msg.is_echo) {
          if (msg.quick_reply?.payload) inbound = { kind: 'button', data: msg.quick_reply.payload };
          else if (msg.attachments?.length) {
            const a = msg.attachments[0]!;
            const url = a.payload?.url ?? '';
            if (url)
              inbound = {
                kind: 'media',
                mediaRef: url,
                // Type annoncé seulement : le contenu réel est vérifié à la lecture.
                mime:
                  a.type === 'image'
                    ? 'image/jpeg'
                    : a.type === 'audio'
                      ? 'audio/mp4'
                      : a.type === 'video'
                        ? 'video/mp4'
                        : 'application/octet-stream',
                ...(a.type === 'audio' ? { voice: true } : {}),
                ...(a.type === 'video' ? { hint: 'video' as const } : {}),
              };
          } else if (msg.text) inbound = { kind: 'text', text: msg.text };
        }
        if (inbound && from) out.push({ from, accountId, inbound });
      }
    }
  }
  return out;
}

export interface MetaBridge {
  tick(): Promise<void>;
}

export function createMetaBridge(
  db: Db,
  cfg: {
    secretKey: Buffer | null;
    log: (msg: string, extra?: Record<string, unknown>) => void;
    fetchImpl?: typeof fetch;
  } & Omit<MessagingCoreConfig, 'log'>,
): MetaBridge {
  const doFetch = cfg.fetchImpl ?? fetch;
  const core = createMessagingCore(db, cfg);
  type Link = Awaited<ReturnType<typeof activeChannelLinks>>[number];

  const open = (link: Link): { t: MessagingTransport; conf: MetaConfig } => {
    const conf = JSON.parse(openSecret(link.configSealed, cfg.secretKey!)) as MetaConfig;
    const channel = link.channel as MetaChannel;
    return {
      conf,
      t:
        channel === 'whatsapp'
          ? whatsappTransport(doFetch, link.accountId, conf.accessToken)
          : messengerTransport(doFetch, conf.accessToken),
    };
  };
  const contextOf = (link: Link): ChannelContext => ({
    orgId: link.orgId,
    chatId: link.chatId!,
    defaultAgentId: link.agentId,
    adminId: link.updatedBy.replace(/^user:/, ''),
    label: labelOf(link.channel as MetaChannel),
  });

  const tick = async (): Promise<void> => {
    if (!cfg.secretKey) return;
    const links = await activeChannelLinks(db);
    // 1. Messages reçus (webhooks déjà authentifiés par l'API).
    for (const row of await pendingChannelPayloads(db)) {
      if (!(await claimChannelPayload(db, row.id))) continue;
      const link = links.find((l) => l.orgId === row.orgId && l.channel === row.channel);
      if (!link) continue;
      try {
        const { t } = open(link);
        for (const ev of parseMetaPayload(link.channel as MetaChannel, row.payload)) {
          if (ev.accountId && ev.accountId !== link.accountId) continue;
          const chatId = `${prefixOf(link.channel as MetaChannel)}${ev.from}`;
          if (!link.chatId) {
            const text = ev.inbound.kind === 'text' ? ev.inbound.text.trim() : '';
            if (text && (await linkChannelChat(db, link.id, chatId, text))) {
              link.chatId = chatId;
              await t.send(chatId, `✅ Conversation reliée à ton QG.\n\n${MESSAGING_HELP}`);
            } else {
              await t.send(
                chatId,
                `Envoie le code affiché dans le QG (Réglages › ${labelOf(link.channel as MetaChannel)}).`,
              );
            }
            continue;
          }
          if (chatId !== link.chatId) {
            await t.send(chatId, 'Ce compte est privé.').catch(() => undefined);
            continue;
          }
          await core.handle(contextOf(link), t, ev.inbound);
        }
      } catch (err) {
        cfg.log('meta : message non traité', {
          channel: row.channel,
          err: String(err).slice(0, 160),
        });
      }
    }
    // 2. Comptes rendus, validations, briefing.
    for (const link of links) {
      if (!link.chatId) continue;
      try {
        const { t } = open(link);
        await core.deliver(contextOf(link), t, async () => {
          const list = await approvalsSince(db, link.orgId, link.lastApprovalAt);
          const last = list.at(-1);
          if (last) {
            await setChannelApprovalCursor(db, link.id, last.requestedAt);
            link.lastApprovalAt = last.requestedAt;
          }
          return list;
        });
      } catch (err) {
        cfg.log('meta : échec du cycle', { channel: link.channel, err: String(err).slice(0, 160) });
      }
    }
  };
  return { tick };
}

export type { ChatButton };
