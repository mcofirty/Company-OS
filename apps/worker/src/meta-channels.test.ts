import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MockProvider } from '@company-os/agents';
import {
  createAgentByAdmin,
  DEV_ADMIN,
  enqueueChannelPayload,
  initLiveOrg,
  saveChannelLink,
} from '@company-os/db';
import { loadPricing, sealSecret } from '@company-os/policies';
import { createMetaBridge, parseMetaPayload } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { createTelegramChat } from './telegram-chat';

/** WhatsApp et Messenger traités par le worker avec le même cœur que Telegram. */
const KEY = Buffer.alloc(32, 6);
const posts: { url: string; body: Record<string, unknown> }[] = [];
let closed = false;
const fakeGraph = (async (url: string | URL, init?: RequestInit) => {
  const body =
    typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  posts.push({ url: String(url), body });
  if (closed)
    return Response.json(
      { error: { code: 131047, message: 'Re-engagement message' } },
      { status: 400 },
    );
  return Response.json({ messages: [{ id: 'wamid.1' }], message_id: 'm_1' });
}) as typeof fetch;
const waText = (from: string, text: string) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            metadata: { phone_number_id: '1098765432' },
            messages: [{ from, id: 'x', type: 'text', text: { body: text } }],
          },
        },
      ],
    },
  ],
});
const waButton = (from: string, id: string) => ({
  entry: [
    {
      changes: [
        {
          value: {
            metadata: { phone_number_id: '1098765432' },
            messages: [
              { from, type: 'interactive', interactive: { button_reply: { id, title: 'x' } } },
            ],
          },
        },
      ],
    },
  ],
});
const sentTexts = (): string[] =>
  posts.map((p) => {
    const b = p.body as {
      text?: { body?: string };
      interactive?: { body?: { text?: string } };
      message?: { text?: string };
    };
    return b.text?.body ?? b.interactive?.body?.text ?? b.message?.text ?? '';
  });

const db = testDb();
let orgId = '';
let agentId = '';
beforeEach(async () => {
  await resetAndSeed(db);
  ({ orgId } = await initLiveOrg(db, {
    name: 'Ma Société',
    adminUserIds: [DEV_ADMIN.id],
    monthlyBudgetUsd: 5,
  }));
  ({ agentId } = await createAgentByAdmin(db, {
    orgId,
    actor: { kind: 'user', id: DEV_ADMIN.id },
    req: {
      name: 'Padawan',
      title: 'Assistant',
      departmentId: `${orgId.slice(0, 8)}-direction`,
      role: 'specialist',
      grants: { company: ['status'] },
      goal: 'Aider',
      instructions: 'Répondre clairement.',
      monthlyBudgetUsd: 2,
      avatarId: 'avatar-01',
      modelTier: 'auto',
      skills: [],
      routines: [],
    },
  }));
  posts.length = 0;
  closed = false;
});
afterAll(() => db.$disconnect());

describe('WhatsApp / Messenger — worker', () => {
  it('WhatsApp : liaison par code, discussion, mission validée par bouton, compte rendu', async () => {
    const view = await saveChannelLink(db, {
      orgId,
      channel: 'whatsapp',
      actorId: DEV_ADMIN.id,
      accountId: '1098765432',
      configSealed: sealSecret(JSON.stringify({ accessToken: 'tok', appSecret: 's' }), KEY),
      agentId,
      enabled: true,
    });
    const provider = new MockProvider([
      () => ({ content: [{ type: 'text', text: 'Salut !' }] }),
      () => ({
        content: [
          {
            type: 'text',
            text: 'Je m’en charge.\nMISSION: Veille | Analyser trois concurrents du marché.',
          },
        ],
      }),
    ]);
    const bridge = createMetaBridge(db, {
      secretKey: KEY,
      log: () => undefined,
      fetchImpl: fakeGraph,
      chat: createTelegramChat({ db, provider, pricing: loadPricing() }),
    });
    await enqueueChannelPayload(db, {
      orgId,
      channel: 'whatsapp',
      payload: waText('33600000000', 'bonjour'),
    });
    await bridge.tick();
    expect(sentTexts().at(-1)).toContain('Envoie le code');
    await enqueueChannelPayload(db, {
      orgId,
      channel: 'whatsapp',
      payload: waText('33600000000', view.linkCode!),
    });
    await bridge.tick();
    expect(sentTexts().at(-1)).toContain('Conversation reliée');
    expect(posts.at(-1)!.url).toContain('/1098765432/messages');
    // Un inconnu est refusé.
    await enqueueChannelPayload(db, {
      orgId,
      channel: 'whatsapp',
      payload: waText('33700000000', 'salut'),
    });
    await bridge.tick();
    expect(sentTexts().at(-1)).toBe('Ce compte est privé.');

    await enqueueChannelPayload(db, {
      orgId,
      channel: 'whatsapp',
      payload: waText('33600000000', 'ça va ?'),
    });
    await bridge.tick();
    expect(sentTexts().at(-1)).toBe('Salut !');
    await enqueueChannelPayload(db, {
      orgId,
      channel: 'whatsapp',
      payload: waText('33600000000', 'fais une veille'),
    });
    await bridge.tick();
    // Proposition : message interactif avec boutons (≤ 3, titres ≤ 20 caractères).
    const ask = posts.at(-1)!.body as {
      interactive: {
        type: string;
        action: { buttons: { reply: { id: string; title: string } }[] };
      };
    };
    expect(ask.interactive.type).toBe('button');
    const launch = ask.interactive.action.buttons.find((b) => b.reply.id.endsWith(':a'))!;
    expect(launch.reply.title.length).toBeLessThanOrEqual(20);
    expect(await db.task.count({ where: { orgId } })).toBe(0);
    await enqueueChannelPayload(db, {
      orgId,
      channel: 'whatsapp',
      payload: waButton('33600000000', launch.reply.id),
    });
    await bridge.tick();
    expect(sentTexts().some((t) => t.startsWith('🚀 MISSION LANCÉE'))).toBe(true);
    const task = await db.task.findFirstOrThrow({ where: { orgId } });

    // Compte rendu : 4 boutons → liste WhatsApp.
    await db.task.update({
      where: { id: task.id },
      data: { status: 'succeeded', endedAt: new Date(), resultText: 'Trois concurrents analysés.' },
    });
    await bridge.tick();
    const outcome = posts.find((p) => JSON.stringify(p.body).includes('MISSION RÉUSSIE'))!;
    expect(JSON.stringify(outcome.body)).toContain('"type":"list"');
  });

  it('fenêtre de 24 h fermée : compte rendu non réessayé en boucle', async () => {
    await saveChannelLink(db, {
      orgId,
      channel: 'messenger',
      actorId: DEV_ADMIN.id,
      accountId: '1234567890',
      configSealed: sealSecret(JSON.stringify({ accessToken: 'tok', appSecret: 's' }), KEY),
      agentId,
      enabled: true,
    });
    await db.channelLink.updateMany({ where: { orgId }, data: { chatId: 'fb:555' } });
    const { createTask, recordTelegramThread } = await import('@company-os/db');
    const { task } = await createTask(db, {
      orgId,
      kind: 'custom',
      agentId,
      mission: { title: 'Veille', instructions: 'Analyser trois concurrents du marché.' },
      requester: { kind: 'user', id: DEV_ADMIN.id },
      idempotencyKey: 'v1',
    });
    await recordTelegramThread(db, { orgId, taskId: task.id, chatId: 'fb:555' });
    await db.task.update({
      where: { id: task.id },
      data: { status: 'succeeded', endedAt: new Date() },
    });
    const bridge = createMetaBridge(db, {
      secretKey: KEY,
      log: () => undefined,
      fetchImpl: fakeGraph,
    });
    closed = true;
    await bridge.tick();
    expect(
      (await db.telegramThread.findUniqueOrThrow({ where: { taskId: task.id } })).repliedAt,
    ).not.toBeNull();
    const n = posts.length;
    await bridge.tick();
    expect(posts.length).toBe(n);
  });

  it('Messenger : texte, réponse rapide et pièce jointe normalisés', () => {
    const ev = parseMetaPayload('messenger', {
      entry: [
        {
          id: '1234567890',
          messaging: [
            { sender: { id: '555' }, recipient: { id: '1234567890' }, message: { text: 'salut' } },
            {
              sender: { id: '555' },
              recipient: { id: '1234567890' },
              message: { text: '✅ Lancer', quick_reply: { payload: 'ms:x:a' } },
            },
            {
              sender: { id: '555' },
              recipient: { id: '1234567890' },
              message: {
                attachments: [{ type: 'image', payload: { url: 'https://cdn.example/x.jpg' } }],
              },
            },
            {
              sender: { id: '1234567890' },
              recipient: { id: '555' },
              message: { is_echo: true, text: 'écho' },
            },
          ],
        },
      ],
    });
    expect(ev.map((e) => e.inbound.kind)).toEqual(['text', 'button', 'media']);
    expect(ev[1]!.inbound).toMatchObject({ data: 'ms:x:a' });
  });
});
