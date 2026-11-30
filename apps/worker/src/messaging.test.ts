import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MockProvider } from '@company-os/agents';
import { createAgentByAdmin, DEV_ADMIN, initLiveOrg, saveTelegram } from '@company-os/db';
import { loadPricing, sealSecret } from '@company-os/policies';
import { createTelegramBridge, type Transcriber } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { createClaudeChat } from './claude-chat';
import { createTelegramChat } from './telegram-chat';

/**
 * Bot de messagerie (via Telegram) : commandes, choix de l'agent, boutons des comptes rendus,
 * modification d'une proposition, suivi en direct, récurrentes, photo/PDF, vocal, briefing.
 */
const KEY = Buffer.alloc(32, 5);
const TOKEN = `123456789:${'D'.repeat(35)}`;
let queue: Record<string, unknown>[] = [];
const sent: { method: string; body: Record<string, unknown> }[] = [];
let nextUpdate = 1;
let msgId = 100;
const fakeTelegram = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (u.includes('/file/bot')) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]));
  const method = /\/(\w+)$/.exec(u)?.[1] ?? '';
  const body =
    typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  if (method === 'getUpdates') {
    const out = queue;
    queue = [];
    return Response.json({ ok: true, result: out });
  }
  if (method === 'getFile') return Response.json({ ok: true, result: { file_path: 'p/x.jpg' } });
  sent.push({ method, body });
  return Response.json({ ok: true, result: { message_id: msgId++ } });
}) as typeof fetch;
const say = (text: string): void => {
  queue.push({ update_id: nextUpdate++, message: { chat: { id: 42 }, text } });
};
const press = (data: string, text = ''): void => {
  queue.push({
    update_id: nextUpdate++,
    callback_query: {
      id: `cb${nextUpdate}`,
      data,
      message: { message_id: 7, chat: { id: 42 }, text },
    },
  });
};
const texts = (): string[] =>
  sent.filter((s) => s.method === 'sendMessage').map((s) => String(s.body['text']));
const lastMarkup = (): string =>
  JSON.stringify(sent.filter((s) => s.method === 'sendMessage').at(-1)?.body['reply_markup']);
const buttonOf = (prefix: string): string => {
  for (const s of [...sent].reverse()) {
    const m = new RegExp(`"(${prefix}[^"]*)"`).exec(JSON.stringify(s.body['reply_markup'] ?? ''));
    if (m) return m[1]!;
  }
  throw new Error(`bouton ${prefix} introuvable`);
};

const db = testDb();
let orgId = '';
let agentId = '';
let dgId = '';
const newAgent = async (name: string, title: string) =>
  (
    await createAgentByAdmin(db, {
      orgId,
      actor: { kind: 'user', id: DEV_ADMIN.id },
      req: {
        name,
        title,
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
    })
  ).agentId;

beforeEach(async () => {
  await resetAndSeed(db);
  ({ orgId } = await initLiveOrg(db, {
    name: 'Ma Société',
    adminUserIds: [DEV_ADMIN.id],
    monthlyBudgetUsd: 5,
  }));
  agentId = await newAgent('Padawan', 'Assistant personnel');
  dgId = await newAgent('Sylvie Martin', 'Directrice générale');
  await saveTelegram(db, {
    orgId,
    actorId: DEV_ADMIN.id,
    tokenSealed: sealSecret(TOKEN, KEY),
    botName: '@test_bot',
    agentId,
    enabled: true,
  });
  await db.telegramLink.update({ where: { orgId }, data: { chatId: '42' } });
  queue = [];
  sent.length = 0;
});
afterAll(() => db.$disconnect());

const bridgeWith = (
  provider: MockProvider | null,
  transcribe: Transcriber | null = null,
  mailDigest?: (orgId: string) => Promise<string | null>,
) =>
  createTelegramBridge(db, {
    secretKey: KEY,
    log: (m, e) => {
      if (process.env['DEBUG_MSG']) console.log('LOG', m, JSON.stringify(e));
    },
    fetchImpl: fakeTelegram,
    ...(provider
      ? {
          chat: createTelegramChat({ db, provider, pricing: loadPricing() }),
          claude: createClaudeChat({ db, provider, pricing: loadPricing() }),
        }
      : {}),
    transcribe,
    ...(mailDigest ? { mailDigest } : {}),
  });
const reply = (text: string) => () => ({ content: [{ type: 'text' as const, text }] });

describe('messagerie — commandes et interlocuteur', () => {
  it('/agents, @Nom, /budget, /missions (arrêt), /pause puis /reprendre', async () => {
    const provider = new MockProvider([reply('Bonjour, ici Sylvie.')]);
    const bridge = bridgeWith(provider);

    say('/agents');
    await bridge.tick();
    expect(texts().at(-1)).toContain('À qui veux-tu parler ?');
    expect(lastMarkup()).toContain(`ag:${dgId}`);
    press(`ag:${dgId}`);
    await bridge.tick();
    expect(texts().at(-1)).toContain('Tu parles maintenant à Sylvie Martin');

    // « @Padawan … » : retour à l'assistant puis réponse de l'agent courant.
    say('@padawan salut');
    await bridge.tick();
    expect(texts()).toContain('👤 Tu parles maintenant à Padawan (Assistant personnel).');
    expect(provider.requests[0]!.system).toContain('Tu es Padawan');

    say('/budget');
    await bridge.tick();
    expect(texts().at(-1)).toContain('💶 BUDGET DU MOIS');

    // Mission en cours puis arrêt par bouton.
    const { createTask } = await import('@company-os/db');
    const { task } = await createTask(db, {
      orgId,
      kind: 'custom',
      agentId,
      mission: { title: 'Veille longue', instructions: 'Faire une veille complète du marché.' },
      requester: { kind: 'user', id: DEV_ADMIN.id },
      idempotencyKey: 'veille-1',
    });
    say('/missions');
    await bridge.tick();
    expect(texts().at(-1)).toContain('1. ');
    expect(texts().at(-1)).toContain('Veille longue');
    press(buttonOf('cx:'));
    await bridge.tick();
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('cancelled');

    say('/pause');
    await bridge.tick();
    press('ps:on');
    await bridge.tick();
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).killSwitch).toBe(
      true,
    );
    say('/reprendre');
    await bridge.tick();
    press('ps:off');
    await bridge.tick();
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).killSwitch).toBe(
      false,
    );
  });
});

describe('messagerie — propositions, suivi et comptes rendus', () => {
  it('✏️ Modifier, suivi en direct, boutons Suite / Document / 👍 / 👎, livrable en fichier', async () => {
    const provider = new MockProvider([
      reply('Je prépare ça.\nMISSION: Point hebdo | Faire le point de la semaine sur les ventes.'),
    ]);
    const bridge = bridgeWith(provider);
    say('fais le point de la semaine');
    await bridge.tick();
    expect(texts().at(-1)).toContain('Mission proposée : Point hebdo');
    expect(lastMarkup()).toContain(':e"');

    // ✏️ Modifier : la consigne corrigée remplace l'ancienne, nouvelle proposition.
    press(buttonOf('ms:[^"]*:e'));
    await bridge.tick();
    expect(texts().at(-1)).toContain('Envoie la consigne corrigée');
    say('Faire le point de la semaine sur les ventes ET les dépenses.');
    await bridge.tick();
    expect(texts().at(-1)).toContain('(modifiée)');
    expect(texts().at(-1)).toContain('ET les dépenses');
    expect(provider.requests).toHaveLength(1); // la correction ne repasse pas par le modèle

    press(buttonOf('ms:[^"]*:a'));
    await bridge.tick();
    expect(texts().at(-1)).toContain('🚀 MISSION LANCÉE');
    const task = await db.task.findFirstOrThrow({ where: { orgId, title: 'Point hebdo' } });
    expect(JSON.stringify(task)).toContain('ET les dépenses');
    const th = await db.telegramThread.findUniqueOrThrow({ where: { taskId: task.id } });
    expect(th.progressMessageId).toBeTruthy();

    // Suivi en direct : le message de lancement est complété.
    await db.task.update({
      where: { id: task.id },
      data: { status: 'running', startedAt: new Date() },
    });
    await bridge.tick();
    const edit = sent.filter((s) => s.method === 'editMessageText').at(-1)!;
    expect(String(edit.body['text'])).toContain('📍 Avancement');
    expect(String(edit.body['text'])).toContain('▶️ En cours');

    // Compte rendu + livrable envoyé en fichier.
    await db.document.create({
      data: {
        id: '00000000-0000-4000-8000-0000000000d1',
        orgId,
        agentId,
        taskId: task.id,
        title: 'Point de la semaine',
        content: 'Ventes : +12 %.',
        createdAt: new Date(),
      },
    });
    await db.task.update({
      where: { id: task.id },
      data: { status: 'succeeded', endedAt: new Date(), resultText: 'Ventes en hausse de 12 %.' },
    });
    await bridge.tick();
    const outcome = texts().find((t) => t.startsWith('✅ MISSION RÉUSSIE'))!;
    expect(outcome).toContain('Ventes en hausse de 12 %.');
    expect(sent.some((s) => s.method === 'sendDocument')).toBe(true);
    for (const b of ['su:', 'dc:', 'up:', 'dn:']) expect(buttonOf(b)).toContain(task.id);

    press(`dc:${task.id}`);
    await bridge.tick();
    expect(texts().at(-1)).toContain('enregistré dans les livrables');
    expect(await db.document.count({ where: { orgId, taskId: task.id } })).toBe(2);

    press(`up:${task.id}`);
    await bridge.tick();
    press(`dn:${task.id}`);
    await bridge.tick();
    say('Ajoute les chiffres de mars.');
    await bridge.tick();
    const fb = await db.agentFeedback.findMany({ where: { orgId, taskId: task.id } });
    expect(fb.map((f) => f.kind).sort()).toEqual(['bravo', 'correction']);
    expect(texts().at(-1)).toContain('Remarque enregistrée');

    // 🔁 Suite : la prochaine phrase devient une proposition de suite (validée avant lancement).
    press(`su:${task.id}`);
    await bridge.tick();
    say('Compare avec le mois dernier');
    await bridge.tick();
    expect(texts().at(-1)).toContain('Suite de mission proposée');
    expect(texts().at(-1)).toContain('Compare avec le mois dernier');
  });

  it('mission récurrente proposée depuis la discussion, planifiée après validation', async () => {
    const provider = new MockProvider([
      reply(
        'Je te propose un résumé chaque lundi.\nRECURRENCE: hebdo:1 09:00 | Résumé des emails | Lister les emails non lus et résumer les importants.',
      ),
    ]);
    const bridge = bridgeWith(provider);
    say('chaque lundi fais-moi un point des ventes');
    await bridge.tick();
    expect(texts()).toContain('Je te propose un résumé chaque lundi.');
    expect(texts().at(-1)).toContain('🔁 Mission récurrente proposée : Résumé des emails');
    expect(texts().at(-1)).toContain('chaque lundi à 09:00');
    press(buttonOf('ms:[^"]*:a'));
    await bridge.tick();
    expect(texts().at(-1)).toContain('MISSION RÉCURRENTE PLANIFIÉE');
    const s = await db.schedule.findFirstOrThrow({ where: { orgId } });
    expect(s).toMatchObject({ title: 'Résumé des emails', agentId });
  });
});

describe('messagerie — pièces jointes, vocal, briefing', () => {
  it('photo lue par le modèle ; vocal refusé sans transcription puis transcrit', async () => {
    const provider = new MockProvider([
      reply('C’est une facture de 120 €.'),
      reply('Bien reçu, je note.'),
    ]);
    let bridge = bridgeWith(provider);
    queue.push({
      update_id: nextUpdate++,
      message: {
        chat: { id: 42 },
        caption: 'Combien ?',
        photo: [{ file_id: 'a' }, { file_id: 'b' }],
      },
    });
    await bridge.tick();
    expect(texts().at(-1)).toBe('C’est une facture de 120 €.');
    const content = provider.requests[0]!.messages.at(-1)!.content;
    expect(JSON.stringify(content)).toContain('"type":"image"');
    expect(JSON.stringify(content)).toContain('Combien ?');

    queue.push({ update_id: nextUpdate++, message: { chat: { id: 42 }, voice: { file_id: 'v' } } });
    await bridge.tick();
    expect(texts().at(-1)).toContain('pas encore activés');

    bridge = bridgeWith(provider, async () => 'note que la réunion est à 15 h');
    queue.push({ update_id: nextUpdate++, message: { chat: { id: 42 }, voice: { file_id: 'v' } } });
    await bridge.tick();
    expect(texts()).toContain('🎙 « note que la réunion est à 15 h »');
    expect(texts().at(-1)).toBe('Bien reçu, je note.');
  });

  it('briefing du matin : une fois par jour, avec les emails non lus', async () => {
    const bridge = bridgeWith(null, null, async () => '   • Alice — Devis');
    say('/aide'); // crée l'état de la conversation
    await bridge.tick();
    expect(texts().some((t) => t.includes('☀️'))).toBe(false); // pas d'envoi le jour de la liaison
    await db.chatState.update({
      where: { chatId: '42' },
      data: { briefingHour: 0, lastBriefingOn: '2000-01-01' },
    });
    await bridge.tick();
    const b = texts().at(-1)!;
    expect(b).toContain('☀️ BRIEFING DU MATIN');
    expect(b).toContain('Alice — Devis');
    await bridge.tick();
    expect(texts().filter((t) => t.includes('☀️ BRIEFING')).length).toBe(1);
    say('/briefing off');
    await bridge.tick();
    expect((await db.chatState.findUniqueOrThrow({ where: { chatId: '42' } })).briefingHour).toBe(
      null,
    );
  });
});

describe('messagerie — actions d’administration (validées par le dirigeant)', () => {
  it('« vire tous les employés » : proposition détaillée, rien avant « Exécuter », puis exécution', async () => {
    const provider = new MockProvider([
      reply(
        'Compris, je prépare le renvoi de toute l’équipe.\nACTION: {"type":"deactivate_agents","agents":["tous"]}',
      ),
      reply(
        'Je prépare ces changements.\nACTION: {"type":"create_agent","name":"Léa","title":"Juriste","department":"Direction","goal":"Sécuriser les contrats","instructions":"Relire chaque contrat et signaler les risques juridiques.","tools":["library"],"monthlyBudgetUsd":3}\nACTION: {"type":"grant_tools","agent":"Padawan","tools":["*"]}\nACTION: {"type":"set_budget","agent":"Padawan","monthlyUsd":12}\nACTION: {"type":"delete_agents","agents":["Inconnu"]}',
      ),
    ]);
    const bridge = bridgeWith(provider);
    say('vire tous les employés');
    await bridge.tick();
    const ask = texts().at(-1)!;
    expect(ask).toContain('🛠 ACTION PROPOSÉE');
    expect(ask).toContain('Sylvie Martin');
    expect(ask).not.toContain('Padawan'); // « tous » n'inclut pas l'agent qui parle
    expect(provider.requests[0]!.system).toContain('ACTION: {"type":"deactivate_agents"');
    expect((await db.agent.findUniqueOrThrow({ where: { id: dgId } })).status).toBe('active');
    press(buttonOf('ms:[^"]*:a'));
    await bridge.tick();
    expect(texts().at(-1)).toContain('✅ ACTION EXÉCUTÉE');
    expect((await db.agent.findUniqueOrThrow({ where: { id: dgId } })).status).toBe('deactivated');

    say('recrute une juriste, donne-toi tous les droits et 12 $ de budget');
    await bridge.tick();
    expect(texts().some((t) => t.includes('Action impossible') && t.includes('Inconnu'))).toBe(
      true,
    );
    const proposals = sent
      .filter((s) => String(s.body['text']).includes('🛠 ACTION PROPOSÉE'))
      .slice(-3)
      .map((s) => JSON.stringify(s.body['reply_markup']).match(/ms:[^"]*:a/)![0]);
    expect(proposals).toHaveLength(3);
    for (const p of proposals) press(p);
    await bridge.tick();
    expect(await db.agent.count({ where: { orgId, name: 'Léa', deletedAt: null } })).toBe(1);
    const grants = await db.agentToolGrant.findMany({ where: { agentId } });
    expect(grants.map((g) => g.toolId)).toEqual(
      expect.arrayContaining(['gmail', 'web', 'library']),
    );
    const budget = await db.budget.findFirstOrThrow({
      where: { orgId, scopeType: 'agent', scopeId: agentId },
    });
    expect(budget.limitMicros).toBe(12_000_000);
  });
});

describe('messagerie — conversation directe avec Claude', () => {
  it('/claude ouvre une conversation séparée, /modele change de modèle, /fin revient à l’agent', async () => {
    const provider = new MockProvider([
      reply('Bonjour, ici Padawan.'),
      reply('Paris est la capitale de la France.'),
      reply('Environ 2,1 millions d’habitants.'),
      reply('Re-bonjour, ici Padawan.'),
    ]);
    const bridge = bridgeWith(provider);
    say('salut');
    await bridge.tick();
    say('/claude quelle est la capitale de la France ?');
    await bridge.tick();
    expect(texts()).toContain('Paris est la capitale de la France.');
    const first = provider.requests[1]!;
    expect(first.system).toContain('Tu es Claude');
    expect(first.model).toBe('claude-opus-5-5');
    expect(first.webTools).toEqual({ search: true, fetch: true });
    // Historique séparé : rien de la conversation avec l'agent.
    expect(JSON.stringify(first.messages)).not.toContain('salut');

    say('/modele sonnet');
    await bridge.tick();
    say('et sa population ?');
    await bridge.tick();
    const second = provider.requests[2]!;
    expect(second.model).toBe('claude-sonnet-5-5');
    expect(JSON.stringify(second.messages)).toContain('capitale de la France');
    expect(texts().at(-1)).toBe('Environ 2,1 millions d’habitants.');

    say('/fin');
    await bridge.tick();
    expect(texts().at(-1)).toContain('Tu parles de nouveau à Padawan');
    say('re');
    await bridge.tick();
    expect(provider.requests[3]!.system).toContain('Tu es Padawan');
    expect(texts().at(-1)).toBe('Re-bonjour, ici Padawan.');
  });
});
