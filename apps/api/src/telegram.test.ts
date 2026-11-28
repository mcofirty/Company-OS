import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAgentByAdmin, DEV_ADMIN, initLiveOrg, proposeSubordinate } from '@company-os/db';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { buildApp } from './app';

/** Faux serveur Telegram : file d'updates, messages envoyés, réponses aux boutons. */
const TOKEN = `123456789:${'A'.repeat(35)}`;
let queue: Record<string, unknown>[] = [];
const sent: { method: string; body: Record<string, unknown> }[] = [];
let nextUpdate = 1;
const push = (u: Record<string, unknown>): void => {
  queue.push({ update_id: nextUpdate++, ...u });
};
const fakeTelegram = (async (url: string | URL, init?: RequestInit) => {
  const m = /\/bot([^/]+)\/(\w+)$/.exec(String(url));
  const method = m?.[2] ?? '';
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  if (m?.[1] !== TOKEN)
    return Response.json({ ok: false, description: 'Unauthorized' }, { status: 401 });
  if (method === 'getMe') return Response.json({ ok: true, result: { username: 'mon_qg_bot' } });
  if (method === 'getUpdates') {
    const offset = Number(body['offset'] ?? 0);
    const out = queue.filter((u) => Number(u['update_id']) >= offset);
    queue = [];
    return Response.json({ ok: true, result: out });
  }
  sent.push({ method, body });
  return Response.json({ ok: true, result: { message_id: 1 } });
}) as typeof fetch;

const db = testDb();
const { app, telegram } = await buildApp({
  db,
  corsOrigin: 'https://hq.example.com',
  auth: { allowDevPrincipal: true },
  connectors: { secretKey: Buffer.alloc(32, 7), allowPrivateNetwork: true },
  telegramFetch: fakeTelegram,
});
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
      name: 'Romain',
      title: 'Assistant',
      departmentId: `${orgId.slice(0, 8)}-direction`,
      role: 'manager',
      grants: { team: ['recruit'], company: ['status'] },
      goal: 'Aider le dirigeant',
      instructions: 'Répondre clairement.',
      monthlyBudgetUsd: 2,
      avatarId: 'avatar-01',
      modelTier: 'auto',
      skills: [],
      routines: [],
    },
  }));
  queue = [];
  sent.length = 0;
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});
const api = (method: 'GET' | 'POST', url: string, payload?: object) =>
  app.inject({
    method,
    url,
    remoteAddress: '127.0.0.1',
    headers: {
      'x-org-id': orgId,
      ...(method === 'POST' ? { 'idempotency-key': `k-${randomUUID()}` } : {}),
    },
    ...(payload ? { payload } : {}),
  });
const texts = (): string[] =>
  sent.filter((s) => s.method === 'sendMessage').map((s) => String(s.body['text']));
/** Bouton « Lancer » (a) ou « Annuler » (r) de la dernière proposition de mission. */
const lastButton = (which: 'a' | 'r'): string => {
  const msg = [...sent].reverse().find((x) => String(x.body['text']).includes('proposée'))!;
  const kb = (msg.body['reply_markup'] as { inline_keyboard: { callback_data: string }[][] })
    .inline_keyboard[0]!;
  return kb.find((b) => b.callback_data.endsWith(`:${which}`))!.callback_data;
};
let cbId = 0;
const click = async (data: string): Promise<void> => {
  push({
    callback_query: {
      id: `c${cbId++}`,
      data,
      message: { chat: { id: 111 }, message_id: 7, text: 'Mission proposée' },
    },
  });
  await telegram.tick();
};

describe('canal Telegram', () => {
  it('jeton vérifié et chiffré, conversation reliée par le code, bot privé', async () => {
    const bad = await api('POST', '/v1/telegram', {
      token: `123456789:${'B'.repeat(35)}`,
      agentId,
      enabled: true,
    });
    expect(bad.statusCode).toBe(400);
    const r = await api('POST', '/v1/telegram', { token: TOKEN, agentId, enabled: true });
    expect(r.statusCode).toBe(200);
    const view = r.json().data;
    expect(view).toMatchObject({ botName: '@mon_qg_bot', linked: false, agentId });
    expect(JSON.stringify(view)).not.toContain(TOKEN);
    expect(
      (await db.telegramLink.findUniqueOrThrow({ where: { orgId } })).tokenSealed,
    ).not.toContain('AAAA');

    push({ message: { chat: { id: 111 }, text: '/start FAUX' } });
    push({ message: { chat: { id: 111 }, text: `/start ${view.linkCode}` } });
    push({ message: { chat: { id: 222 }, text: 'je suis un inconnu' } });
    await telegram.tick();
    expect(texts()[0]).toContain('Envoie le code');
    expect(texts()[1]).toContain('Conversation reliée');
    expect(texts()[2]).toBe('Ce bot est privé.');
    expect((await api('GET', '/v1/telegram')).json().data).toMatchObject({
      linked: true,
      linkCode: null,
    });
    expect(await db.task.count({ where: { orgId } })).toBe(0);
  });

  it('message -> mission de l’agent ; mission terminée -> réponse ; validation par bouton', async () => {
    const view = (
      await api('POST', '/v1/telegram', { token: TOKEN, agentId, enabled: true })
    ).json().data;
    push({ message: { chat: { id: 111 }, text: view.linkCode } });
    push({ message: { chat: { id: 111 }, text: 'Prépare-moi le point de la semaine' } });
    await telegram.tick();
    // Rien n'est lancé avant la validation du dirigeant.
    expect(texts().at(-1)).toContain('Mission proposée');
    expect(await db.task.count({ where: { orgId } })).toBe(0);
    // Un autre chat ne peut pas valider ; « Lancer » dans la conversation reliée lance la mission.
    const cb = lastButton('a');
    push({ callback_query: { id: 'x', data: cb, message: { chat: { id: 222 }, message_id: 3 } } });
    await telegram.tick();
    expect(await db.task.count({ where: { orgId } })).toBe(0);
    await click(cb);
    await click(cb); // double appui : une seule mission
    const task = await db.task.findFirstOrThrow({ where: { orgId, agentId } });
    expect(task).toMatchObject({ kind: 'custom', requesterType: 'user' });
    expect(await db.task.count({ where: { orgId } })).toBe(1);
    expect(texts().some((t) => t.startsWith('🚀 MISSION LANCÉE'))).toBe(true);

    // Rejeu du même update (offset non avancé) : pas de doublon.
    await db.task.update({
      where: { id: task.id },
      data: {
        status: 'succeeded',
        endedAt: new Date(),
        resultSummary: 'Semaine : 3 missions réussies.',
      },
    });
    await telegram.tick();
    expect(texts().at(-1)).toContain('✅ MISSION RÉUSSIE');
    expect(texts().at(-1)).toContain('Semaine : 3 missions réussies.');
    expect(await db.task.count({ where: { orgId } })).toBe(1);

    // Message suivant : suite de la mission (même agent, résultat fourni).
    push({ message: { chat: { id: 111 }, text: 'Détaille les coûts' } });
    await telegram.tick();
    expect(texts().at(-1)).toContain('Suite de mission proposée');
    await click(lastButton('a'));
    const follow = await db.task.findFirstOrThrow({ where: { orgId, followUpOf: task.id } });
    expect(follow.agentId).toBe(agentId);

    // Validation : message avec boutons, puis décision depuis Telegram.
    await proposeSubordinate(db, {
      orgId,
      managerAgentId: agentId,
      taskId: null,
      name: 'Iris',
      title: 'Analyste',
      goal: 'Analyser',
      instructions: 'Analyser les chiffres.',
      tools: 'company.status',
      justification: 'Charge',
      idempotencyKey: 'hire-iris',
      correlationId: randomUUID(),
      causationId: null,
    });
    await telegram.tick();
    const ask = sent.find((s) => String(s.body['text']).includes('Validation demandée'))!;
    const markup = ask.body['reply_markup'] as {
      inline_keyboard: { callback_data: string }[][];
    };
    const approve = markup.inline_keyboard[0]![0]!.callback_data;
    push({
      callback_query: {
        id: 'cb1',
        data: approve,
        message: { chat: { id: 111 }, message_id: 9, text: 'Validation demandée' },
      },
    });
    await telegram.tick();
    // Envoi d'email : le message de validation montre destinataire, objet et texte complet.
    await db.approvalRequest.create({
      data: {
        id: randomUUID(),
        orgId,
        kind: 'tool_action',
        agentId,
        toolId: 'gmail',
        action: 'send_email',
        riskReason: 'Action externe : validation humaine requise.',
        safePreview: {
          tool: 'gmail',
          action: 'send_email',
          to: 'client@exemple.fr',
          subject: 'Devis',
          body: 'Bonjour, ' + 'voici le détail. '.repeat(60) + 'FIN',
        },
        payload: {},
        idempotencyKey: 'ap-mail',
        requestedAt: new Date(),
        deadlineAt: new Date(Date.now() + 3600_000),
      },
    });
    await telegram.tick();
    const mail = texts().find((t) => t.includes('📧 À : client@exemple.fr'))!;
    expect(mail).toContain('📝 Objet : Devis');
    expect(mail).toContain('FIN');

    const ap = await db.approvalRequest.findFirstOrThrow({ where: { orgId, kind: 'agent_hire' } });
    expect(ap).toMatchObject({ status: 'approved', decisionReason: 'Validé depuis Telegram' });
    expect(await db.agent.count({ where: { orgId, name: 'Iris' } })).toBe(1);
  });
});
