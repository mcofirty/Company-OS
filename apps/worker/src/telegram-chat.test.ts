import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MockProvider } from '@company-os/agents';
import {
  createAgentByAdmin,
  DEV_ADMIN,
  initLiveOrg,
  saveMailAccount,
  saveTelegram,
} from '@company-os/db';
import { loadPricing, sealSecret } from '@company-os/policies';
import { createTelegramBridge } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { createTelegramChat } from './telegram-chat';
import { CAP_MARGIN_MICROS } from './mission-estimate';

/** Conversation directe : réponse en quelques secondes, mission seulement pour un vrai travail. */
const KEY = Buffer.alloc(32, 3);
const TOKEN = `123456789:${'C'.repeat(35)}`;
let queue: Record<string, unknown>[] = [];
const sent: { method: string; body: Record<string, unknown> }[] = [];
let nextUpdate = 1;
const fakeTelegram = (async (url: string | URL, init?: RequestInit) => {
  const method = /\/(\w+)$/.exec(String(url))?.[1] ?? '';
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  if (method === 'getUpdates') {
    const out = queue;
    queue = [];
    return Response.json({ ok: true, result: out });
  }
  sent.push({ method, body });
  return Response.json({ ok: true, result: { message_id: 1 } });
}) as typeof fetch;
const say = (text: string): void => {
  queue.push({ update_id: nextUpdate++, message: { chat: { id: 42 }, text } });
};
const texts = (): string[] =>
  sent.filter((s) => s.method === 'sendMessage').map((s) => String(s.body['text']));
/** Appui sur « Lancer » (a) / « Annuler » (r) de la dernière proposition de mission. */
const press = (which: 'a' | 'r'): void => {
  const msg = [...sent].reverse().find((x) => String(x.body['text']).includes('proposée'))!;
  const kb = (msg.body['reply_markup'] as { inline_keyboard: { callback_data: string }[][] })
    .inline_keyboard[0]!;
  queue.push({
    update_id: nextUpdate++,
    callback_query: {
      id: `cb${nextUpdate}`,
      data: kb.find((b) => b.callback_data.endsWith(`:${which}`))!.callback_data,
      message: { message_id: 3, chat: { id: 42 }, text: 'Mission proposée' },
    },
  });
};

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
      name: 'Romain',
      title: 'Assistant personnel',
      departmentId: `${orgId.slice(0, 8)}-direction`,
      role: 'specialist',
      grants: { company: ['status'] },
      goal: 'Aider le dirigeant',
      instructions: 'Répondre clairement.',
      monthlyBudgetUsd: 2,
      avatarId: 'avatar-01',
      modelTier: 'auto',
      skills: [],
      routines: [],
    },
  }));
  const view = await saveTelegram(db, {
    orgId,
    actorId: DEV_ADMIN.id,
    tokenSealed: sealSecret(TOKEN, KEY),
    botName: '@test_bot',
    agentId,
    enabled: true,
  });
  await db.telegramLink.update({ where: { orgId }, data: { chatId: '42' } });
  expect(view.linkCode).toBeTruthy();
  queue = [];
  sent.length = 0;
});
afterAll(() => db.$disconnect());

describe('Telegram — conversation directe', () => {
  it('répond directement, garde le fil, et lance une mission pour un vrai travail', async () => {
    const provider = new MockProvider([
      () => ({ content: [{ type: 'text', text: 'Salut ! Tout roule, aucune mission en cours.' }] }),
      () => ({
        content: [
          {
            type: 'text',
            text: 'Je lance une veille complète.\nMISSION: Veille TikTok | Analyser 5 artistes comparables et leurs formats.',
          },
        ],
      }),
    ]);
    const bridge = createTelegramBridge(db, {
      secretKey: KEY,
      log: () => undefined,
      fetchImpl: fakeTelegram,
      chat: createTelegramChat({ db, provider, pricing: loadPricing() }),
    });
    say('salut ça va ?');
    await bridge.tick();
    expect(texts()).toEqual(['Salut ! Tout roule, aucune mission en cours.']);
    expect(sent.some((s) => s.method === 'sendChatAction')).toBe(true);
    expect(await db.task.count({ where: { orgId } })).toBe(0);
    // Identité de l'agent et état réel de l'entreprise dans le contexte, modèle léger.
    expect(provider.requests[0]!.system).toContain('Tu es Romain, Assistant personnel');
    expect(provider.requests[0]!.model).toBe('claude-sonnet-5-5');
    // Il connaît ses outils et l'état de Gmail (pour lancer une mission plutôt que refuser).
    expect(provider.requests[0]!.system).toContain('Tes droits');
    expect(provider.requests[0]!.system).toContain('Entreprise (cockpit)');
    expect(provider.requests[0]!.system).toContain('Gmail : pas dans tes outils');

    say('fais une veille sur les artistes comparables');
    await bridge.tick();
    // Historique : la question précédente et la réponse sont transmises.
    expect(provider.requests[1]!.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(texts()).toContain('Je lance une veille complète.');
    // Proposition avec estimation ; rien n'est lancé avant « Lancer ».
    const launched = texts().at(-1)!;
    expect(launched).toContain('Mission proposée : Veille TikTok');
    expect(await db.task.count({ where: { orgId } })).toBe(0);
    press('a');
    await bridge.tick();
    expect(texts().at(-1)).toContain('🚀 MISSION LANCÉE');
    expect(texts().at(-1)).toContain('📌 Veille TikTok');
    expect(texts().at(-1)).toContain('🛑 Limite');
    // Estimation annoncée (jetons, coût) et plafond = estimation + 1 €.
    expect(launched).toMatch(/Estimation : ≈ [\d\s\u202f]+ tokens/);
    expect(launched).toContain('Limite fixée');
    const task = await db.task.findFirstOrThrow({ where: { orgId, agentId } });
    expect(task.title).toBe('Veille TikTok');
    expect(task.costCapMicros).toBeGreaterThan(CAP_MARGIN_MICROS);
    expect(task.costCapMicros! - CAP_MARGIN_MICROS).toBeLessThan(3_000_000);
    // Coût imputé au budget de l'agent.
    const budget = await db.budget.findFirstOrThrow({
      where: { orgId, scopeType: 'agent', scopeId: agentId },
    });
    expect(budget.usedMicros).toBeGreaterThan(0);
  });

  it('réponse longue : le modèle continue s’il est coupé, puis découpage en plusieurs messages', async () => {
    const a = 'Première partie. '.repeat(200); // ~3 400 caractères
    const b = 'Seconde partie. '.repeat(150); // ~2 400 caractères
    const provider = new MockProvider([
      () => ({ content: [{ type: 'text', text: a }], stopReason: 'max_tokens' }),
      () => ({ content: [{ type: 'text', text: b }], stopReason: 'end_turn' }),
    ]);
    const bridge = createTelegramBridge(db, {
      secretKey: KEY,
      log: () => undefined,
      fetchImpl: fakeTelegram,
      chat: createTelegramChat({ db, provider, pricing: loadPricing() }),
    });
    say('raconte-moi tout en détail');
    await bridge.tick();
    expect(provider.requests).toHaveLength(2);
    expect(JSON.stringify(provider.requests[1]!.messages.at(-1))).toContain('Continue exactement');
    const parts = texts();
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.every((p) => p.length <= 3900)).toBe(true);
    const all = parts.join(' ');
    expect(all).toContain('Première partie.');
    expect(all.trim().endsWith('Seconde partie.')).toBe(true);
  });

  it('emails : dit exactement quoi activer, puis lance une mission une fois Gmail prêt', async () => {
    const provider = new MockProvider([
      () => ({
        content: [
          {
            type: 'text',
            text: 'Je regarde tes emails.\nMISSION: Tri des emails | Lister les non lus et résumer les importants.',
          },
        ],
      }),
    ]);
    const bridge = createTelegramBridge(db, {
      secretKey: KEY,
      log: () => undefined,
      fetchImpl: fakeTelegram,
      chat: createTelegramChat({ db, provider, pricing: loadPricing() }),
    });
    say('trie mes mails non lus');
    await bridge.tick();
    // Ni outil ni boîte : les deux étapes, sans appel au modèle.
    expect(provider.requests).toHaveLength(0);
    expect(texts().at(-1)).toContain('Réglages › Gmail');
    expect(texts().at(-1)).toContain('bouton ci-dessous');
    const offer = sent.filter((x) => x.method === 'sendMessage').at(-1)!;
    expect(JSON.stringify(offer.body['reply_markup'])).toContain('gm:grant');

    // Le dirigeant appuie sur « Donner Gmail » : droit ajouté, les autres conservés.
    queue.push({
      update_id: nextUpdate++,
      callback_query: { id: 'cb1', data: 'gm:grant', message: { message_id: 5, chat: { id: 42 } } },
    });
    await bridge.tick();
    const grants = await db.agentToolGrant.findMany({ where: { agentId } });
    expect(grants.map((g) => g.toolId).sort()).toEqual(['company', 'gmail']);
    expect(grants.find((g) => g.toolId === 'gmail')!.actions).toContain('read_email');
    expect(texts().at(-1)).toContain('Gmail ajouté');
    await saveMailAccount(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      email: 'moi@gmail.com',
      passwordSealed: sealSecret('abcdabcdabcdabcd', KEY),
    });
    say('trie mes mails non lus');
    await bridge.tick();
    // Gmail prêt : rappel explicite au modèle, qui lance la mission.
    expect(JSON.stringify(provider.requests[0]!.messages.at(-1))).toContain('Gmail est relié');
    expect(provider.requests[0]!.system).toContain('Gmail : relié');
    expect(texts().at(-1)).toContain('Mission proposée : Tri des emails');
    // « Annuler » : aucune mission.
    press('r');
    await bridge.tick();
    expect(await db.task.count({ where: { orgId } })).toBe(0);
    expect(JSON.stringify(sent.at(-1)!.body)).toContain('Annulée');
  });

  it('sans modèle disponible : repli sur une mission', async () => {
    const bridge = createTelegramBridge(db, {
      secretKey: KEY,
      log: () => undefined,
      fetchImpl: fakeTelegram,
      chat: createTelegramChat({ db, provider: null, pricing: loadPricing() }),
    });
    say('prépare le point de la semaine');
    await bridge.tick();
    expect(texts().at(-1)).toContain('Mission proposée');
    expect(await db.task.count({ where: { orgId } })).toBe(0);
    press('a');
    await bridge.tick();
    expect(await db.task.count({ where: { orgId } })).toBe(1);
  });
});

describe('Telegram — l’agent agit pendant la conversation', () => {
  it('consulte ses outils de lecture (missions) puis répond, sans proposer de mission', async () => {
    const { createTask } = await import('@company-os/db');
    await createTask(db, {
      orgId,
      kind: 'custom',
      agentId,
      mission: { title: 'Étude de prix', instructions: 'Comparer les prix de trois concurrents.' },
      requester: { kind: 'user', id: DEV_ADMIN.id },
      idempotencyKey: 'prix-1',
    });
    const provider = new MockProvider([
      () => ({
        content: [
          { type: 'text', text: 'Je regarde.' },
          { type: 'tool_use', id: 't1', name: 'missions', input: { filtre: 'en_cours' } },
        ],
        stopReason: 'tool_use',
      }),
      (req) => {
        const result = JSON.stringify(req.messages.at(-1));
        return {
          content: [
            {
              type: 'text',
              text: result.includes('Étude de prix')
                ? '1 mission en cours : Étude de prix.'
                : 'Rien trouvé.',
            },
          ],
          stopReason: 'end_turn',
        };
      },
    ]);
    const bridge = createTelegramBridge(db, {
      secretKey: KEY,
      log: () => undefined,
      fetchImpl: fakeTelegram,
      chat: createTelegramChat({ db, provider, pricing: loadPricing() }),
    });
    say('où en sont les missions ?');
    await bridge.tick();
    expect(texts()).toEqual(['1 mission en cours : Étude de prix.']);
    expect(provider.requests[0]!.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['etat_entreprise', 'missions', 'mission_detail', 'equipe']),
    );
    expect(await db.telegramPendingMission.count({ where: { orgId } })).toBe(0);
  });
});
