import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MockProvider, SUBMIT_RESULT, type LlmContentBlock } from '@company-os/agents';
import {
  agentInbox,
  cancelTask,
  createAgentByAdmin,
  createTask,
  DEV_ADMIN,
  enqueueWorkspaceJob,
  ensureWorkspaces,
  inboxForMission,
  initLiveOrg,
  listWorkspaces,
  planForReports,
  runDueSchedules,
  saveSchedule,
  saveTaskFile,
  saveTelegram,
  sendAgentMessage,
  startNextTask,
  updateReporting,
  workspaceOfAgent,
} from '@company-os/db';
import { loadPricing, sealSecret } from '@company-os/policies';
import { createTelegramBridge, ToolGateway, workspaceStatusText } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { createActivities } from './activities';
import { runAgentTaskInline } from './inline';
import { estimateMission } from './mission-estimate';
import { createTelegramChat } from './telegram-chat';

/**
 * Équipe d'agents Claude Code pilotée depuis la messagerie : mise en place validée, état
 * (/equipe), plan de l'orchestrateur avec dépendances, messages entre agents, suivi en direct,
 * fichiers livrés, alertes, comptes rendus des missions récurrentes.
 */
const KEY = Buffer.alloc(32, 7);
const TOKEN = `123456789:${'E'.repeat(35)}`;
let queue: Record<string, unknown>[] = [];
const sent: { method: string; body: Record<string, unknown> }[] = [];
let nextUpdate = 1;
let msgId = 500;
const fakeTelegram = (async (url: string | URL, init?: RequestInit) => {
  const method = /\/(\w+)$/.exec(String(url))?.[1] ?? '';
  if (method === 'getUpdates') {
    const out = queue;
    queue = [];
    return Response.json({ ok: true, result: out });
  }
  // sendDocument part en multipart : seul le nom de la méthode est conservé.
  const body =
    typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  sent.push({ method, body });
  return Response.json({ ok: true, result: { message_id: msgId++ } });
}) as typeof fetch;
const say = (text: string): void => {
  queue.push({ update_id: nextUpdate++, message: { chat: { id: 42 }, text } });
};
const press = (data: string): void => {
  queue.push({
    update_id: nextUpdate++,
    callback_query: {
      id: `cb${nextUpdate}`,
      data,
      message: { message_id: 7, chat: { id: 42 }, text: '' },
    },
  });
};
const texts = (): string[] =>
  sent
    .filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText')
    .map((s) => String(s.body['text']));
const buttonOf = (prefix: string): string => {
  for (const s of [...sent].reverse()) {
    const m = new RegExp(`"(${prefix}[^"]*)"`).exec(JSON.stringify(s.body['reply_markup'] ?? ''));
    if (m) return m[1]!;
  }
  throw new Error(`bouton ${prefix} introuvable`);
};

const db = testDb();
const admin = { kind: 'user', id: DEV_ADMIN.id } as const;
let orgId = '';
let assistantId = '';
const hire = async (
  name: string,
  role: 'manager' | 'specialist',
  grants: Record<string, string[]>,
  title = role === 'manager' ? 'Chef d’orchestre' : 'Spécialiste',
) =>
  (
    await createAgentByAdmin(db, {
      orgId,
      actor: admin,
      req: {
        name,
        title,
        departmentId: `${orgId.slice(0, 8)}-direction`,
        role,
        grants,
        goal: 'Aider le dirigeant',
        instructions: 'Être factuel et concis dans chaque rapport.',
        monthlyBudgetUsd: 5,
        avatarId: 'avatar-01',
        modelTier: 'balanced',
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
    monthlyBudgetUsd: 100,
  }));
  assistantId = await hire('Padawan', 'specialist', { company: ['status'] }, 'Assistant');
  await saveTelegram(db, {
    orgId,
    actorId: DEV_ADMIN.id,
    tokenSealed: sealSecret(TOKEN, KEY),
    botName: '@test_bot',
    agentId: assistantId,
    enabled: true,
  });
  await db.telegramLink.update({ where: { orgId }, data: { chatId: '42' } });
  queue = [];
  sent.length = 0;
});
afterAll(() => db.$disconnect());

const bridge = (provider: MockProvider | null = null) =>
  createTelegramBridge(db, {
    secretKey: KEY,
    log: () => undefined,
    fetchImpl: fakeTelegram,
    ...(provider ? { chat: createTelegramChat({ db, provider, pricing: loadPricing() }) } : {}),
  });
const use = (id: string, name: string, input: Record<string, unknown>): LlmContentBlock => ({
  type: 'tool_use',
  id,
  name,
  input,
});
const submit = (summary: string) =>
  use('s', SUBMIT_RESULT, {
    status: 'completed',
    summary,
    verifiedFacts: [],
    followUpTasks: [],
    uncertainty: [],
  });
const acts = (llm: MockProvider) =>
  createActivities({
    db,
    gateway: new ToolGateway(db, { latencyScale: 0 }),
    pricing: loadPricing(),
    liveProvider: llm,
  });
const online = () => db.workspace.updateMany({ data: { lastSeenAt: new Date() } });

describe('équipe Claude Code — mise en place et état depuis la messagerie', () => {
  it('/equipe sans environnement installé : explication, aucun bouton', async () => {
    const b = bridge();
    say('/equipe');
    await b.tick();
    expect(texts().at(-1)).toContain('ne sont pas encore installés');
    expect(JSON.stringify(sent.at(-1)!.body['reply_markup'] ?? '')).not.toContain('ct:setup');
  });

  it('bouton → proposition → ✅ Exécuter : chef d’orchestre + 4 agents avec leur environnement (idempotent)', async () => {
    await ensureWorkspaces(db, ['ws-1', 'ws-2', 'ws-3', 'ws-4']);
    await online();
    const b = bridge();
    say('/equipe');
    await b.tick();
    expect(texts().at(-1)).toContain('ws-1 — libre');
    expect(texts().at(-1)).toContain('Aucun agent Claude Code pour l’instant');
    press(buttonOf('ct:setup'));
    await b.tick();
    // Rien n'est créé avant la validation.
    expect(texts().at(-1)).toContain('ACTION PROPOSÉE');
    expect(texts().at(-1)).toContain('Maestro — Chef d’orchestre');
    expect(texts().at(-1)).toContain('Atlas — Développeur');
    expect(await db.agent.count({ where: { orgId, name: 'Maestro' } })).toBe(0);

    press(buttonOf('ms:'));
    await b.tick();
    expect(texts().at(-1)).toContain('ACTION EXÉCUTÉE');
    const maestro = await db.agent.findFirstOrThrow({ where: { orgId, name: 'Maestro' } });
    expect(maestro.role).toBe('manager');
    const team = await db.agent.findMany({
      where: { orgId, managerId: maestro.id },
      orderBy: { name: 'asc' },
    });
    expect(team.map((a) => a.name)).toEqual(['Atlas', 'Iris', 'Nova', 'Orion']);
    for (const a of team) expect(await workspaceOfAgent(db, a.id)).toMatch(/^ws-[1-4]$/);
    // Le chef d'orchestre planifie et délègue ; il n'a pas d'environnement et pas de droit de recruter.
    expect(await workspaceOfAgent(db, maestro.id)).toBeNull();
    const grants = await db.agentToolGrant.findMany({ where: { agentId: maestro.id } });
    expect(grants.find((g) => g.toolId === 'team')!.actions.sort()).toEqual([
      'assign',
      'list',
      'plan',
      'wait',
    ]);

    say('/equipe');
    await b.tick();
    expect(texts().at(-1)).toContain('Atlas — Développeur (ws-');
    expect(texts().at(-1)).toContain('💤 Disponible');
    expect(JSON.stringify(sent.at(-1)!.body['reply_markup'] ?? '')).not.toContain('ct:setup');

    // Seconde mise en place : rien n'est dupliqué, plus aucun environnement libre.
    const { setupClaudeTeam } = await import('@company-os/tools');
    const again = await setupClaudeTeam(db, { orgId, adminId: DEV_ADMIN.id, reason: 'test' });
    expect([...again.agentIds].sort()).toEqual(team.map((a) => a.id).sort());
    expect(again.orchestratorId).toBe(maestro.id);
    expect(await db.agent.count({ where: { orgId, name: 'Atlas' } })).toBe(1);
  });

  it('l’agent de conversation propose les actions : environnement donné à un agent, modèle changé', async () => {
    await ensureWorkspaces(db, ['ws-1']);
    const provider = new MockProvider([
      () => ({
        content: [
          {
            type: 'text' as const,
            text: 'Je m’en occupe.\nACTION: {"type":"assign_workspace","agent":"Padawan"}\nACTION: {"type":"set_model","agent":"Padawan","model":"quality"}',
          },
        ],
      }),
    ]);
    const b = bridge(provider);
    say('donne-toi un environnement claude code et passe sur le meilleur modèle');
    await b.tick();
    expect(provider.requests[0]!.system).toContain('setup_claude_team');
    const proposals = texts().filter((t) => t.includes('ACTION PROPOSÉE'));
    expect(proposals).toHaveLength(2);
    expect(await workspaceOfAgent(db, assistantId)).toBeNull();
    // Chaque action a sa propre validation.
    const ids = sent
      .map((s) => /"(ms:[^"]*:a)"/.exec(JSON.stringify(s.body['reply_markup'] ?? ''))?.[1])
      .filter((x): x is string => !!x);
    for (const id of ids) {
      press(id);
      await b.tick();
    }
    expect(await workspaceOfAgent(db, assistantId)).toBe('ws-1');
    const v = await db.agentVersion.findFirstOrThrow({
      where: { agentId: assistantId },
      orderBy: { version: 'desc' },
    });
    expect((v.modelPolicy as { model: string }).model).toBe('claude-opus-5-5');
    // Estimation et plafond adaptés à un agent Claude Code (bien au-delà d'une mission classique).
    const est = await estimateMission(db, loadPricing(), {
      orgId,
      agentId: assistantId,
      title: 'Corriger le script',
      instructions: 'Corrige le script de sauvegarde et teste-le.',
    });
    expect(est.basis).toContain('Claude Code');
    expect(est.costMicros).toBeGreaterThan(500_000);
    expect(est.capMicros).toBeGreaterThanOrEqual(est.costMicros * 2);
  });
});

describe('orchestrateur — plan avec dépendances', () => {
  it('une étape attend son prérequis, reçoit son résultat ; un prérequis annulé annule ses dépendants', async () => {
    const boss = await hire('Maestro', 'manager', { team: ['list', 'assign', 'plan', 'wait'] });
    const dev = await hire('Atlas', 'specialist', { company: ['status'] });
    const writer = await hire('Iris', 'specialist', { company: ['status'] });
    for (const id of [dev, writer]) {
      await updateReporting(db, {
        orgId,
        actorId: DEV_ADMIN.id,
        agentId: id,
        managerId: boss,
        role: 'specialist',
      });
    }
    await createTask(db, {
      orgId,
      kind: 'custom',
      agentId: boss,
      mission: {
        title: 'Lancer le site',
        instructions: 'Fais construire puis documenter le site.',
      },
      requester: admin,
    });
    const bossRun = (await startNextTask(db, orgId))!.runId;
    const bossLlm = new MockProvider([
      () => ({
        content: [
          use('p', 'team__plan', {
            steps: JSON.stringify([
              {
                key: 'doc',
                assignee: 'Iris',
                title: 'Documentation',
                instructions: 'Rédige la documentation du site à partir du travail d’Atlas.',
                dependsOn: ['site'],
              },
              {
                key: 'site',
                assignee: 'Atlas',
                title: 'Construire le site',
                instructions: 'Construis la page d’accueil et note les choix techniques.',
              },
            ]),
          }),
        ],
      }),
      () => ({ content: [use('w', 'team__wait', { taskIds: 'toutes' })] }),
      () => ({ content: [submit('Site construit et documenté.')] }),
    ]);
    const bossDone = runAgentTaskInline(acts(bossLlm), bossRun, 20);

    let site = null;
    for (let i = 0; i < 100 && !site; i++) {
      site = await db.task.findFirst({ where: { orgId, agentId: dev } });
      if (!site) await new Promise((r) => setTimeout(r, 50));
    }
    const doc = await db.task.findFirstOrThrow({ where: { orgId, agentId: writer } });
    expect(doc.dependsOn).toEqual([site!.id]);

    // Seule l'étape sans prérequis démarre ; la documentation attend.
    const first = (await startNextTask(db, orgId))!;
    expect(first.task.id).toBe(site!.id);
    expect(await startNextTask(db, orgId)).toBeNull();
    await runAgentTaskInline(
      acts(
        new MockProvider([
          () => ({ content: [submit('Page en ligne, pile : Astro + Tailwind.')] }),
        ]),
      ),
      first.runId,
    );
    // Prérequis réussi : l'étape suivante démarre et reçoit son résultat.
    const second = (await startNextTask(db, orgId))!;
    expect(second.task.id).toBe(doc.id);
    const writerLlm = new MockProvider([() => ({ content: [submit('Documentation rédigée.')] })]);
    await runAgentTaskInline(acts(writerLlm), second.runId);
    expect(JSON.stringify(writerLlm.requests[0]!.messages)).toContain('Astro + Tailwind');

    expect(await bossDone).toMatchObject({ status: 'succeeded' });
    expect(JSON.stringify(bossLlm.requests[2]!.messages.at(-1))).toContain('Documentation rédigée');

    // Prérequis annulé → dépendant annulé (jamais lancé à vide).
    const plan = await planForReports(db, {
      orgId,
      managerId: boss,
      parentTaskId: null,
      idempotencyKey: 'plan-2',
      causationId: null,
      steps: [
        {
          key: 'a',
          assignee: 'Atlas',
          title: 'A',
          instructions: 'Faire la partie A.',
          dependsOn: [],
        },
        {
          key: 'b',
          assignee: 'Iris',
          title: 'B',
          instructions: 'Faire B après A.',
          dependsOn: ['a'],
        },
      ],
    });
    await cancelTask(db, { orgId, taskId: plan[0]!.taskId, reason: 'test', actor: admin });
    expect(await startNextTask(db, orgId)).toBeNull();
    expect((await db.task.findUniqueOrThrow({ where: { id: plan[1]!.taskId } })).status).toBe(
      'cancelled',
    );
    // Cycle et subordonné inconnu refusés.
    await expect(
      planForReports(db, {
        orgId,
        managerId: boss,
        parentTaskId: null,
        idempotencyKey: 'plan-3',
        causationId: null,
        steps: [
          {
            key: 'a',
            assignee: 'Atlas',
            title: 'A',
            instructions: 'Faire la partie A.',
            dependsOn: ['b'],
          },
          {
            key: 'b',
            assignee: 'Iris',
            title: 'B',
            instructions: 'Faire la partie B.',
            dependsOn: ['a'],
          },
        ],
      }),
    ).rejects.toThrow('circulaires');
    await expect(
      planForReports(db, {
        orgId,
        managerId: boss,
        parentTaskId: null,
        idempotencyKey: 'plan-4',
        causationId: null,
        steps: [
          {
            key: 'a',
            assignee: 'Padawan',
            title: 'A',
            instructions: 'Faire la partie A.',
            dependsOn: [],
          },
        ],
      }),
    ).rejects.toThrow('équipe directe');
  });
});

describe('communication entre agents', () => {
  it('message à un collègue : reçu une fois, rappelé au début de sa mission', async () => {
    const a = await hire('Atlas', 'specialist', { comms: ['directory', 'inbox', 'send'] });
    const b = await hire('Iris', 'specialist', { comms: ['directory', 'inbox', 'send'] });
    await sendAgentMessage(db, {
      orgId,
      fromAgentId: a,
      to: 'iris',
      text: 'Le site est prêt : fichiers dans /shared/site.',
      taskId: null,
    });
    expect(await inboxForMission(db, orgId, b)).toContain('/shared/site');
    // Rappelé une fois (marqué lu), toujours consultable dans la boîte de réception.
    const all = await agentInbox(db, { orgId, agentId: b, unreadOnly: false, markRead: false });
    expect(all).toMatchObject([{ from: 'Atlas', unread: false }]);
    expect(await agentInbox(db, { orgId, agentId: b, unreadOnly: true, markRead: false })).toEqual(
      [],
    );
    // Lu : n'est plus rappelé ; l'expéditeur ne reçoit pas son propre message.
    expect(await inboxForMission(db, orgId, b)).toBe('');
    expect(await inboxForMission(db, orgId, a)).toBe('');
    await expect(
      sendAgentMessage(db, { orgId, fromAgentId: a, to: 'Inconnu', text: 'Bonjour', taskId: null }),
    ).rejects.toThrow();
  });
});

describe('suivi, fichiers, alertes et récurrentes', () => {
  it('suivi en direct d’un agent Claude Code, fichier livré, alerte hors ligne (une fois), budget', async () => {
    await ensureWorkspaces(db, ['ws-1']);
    await online();
    const provider = new MockProvider([
      () => ({
        content: [
          {
            type: 'text' as const,
            text: 'Je lance.\nMISSION: Script de sauvegarde | Écris le script de sauvegarde et teste-le.',
          },
        ],
      }),
    ]);
    const { bindWorkspace } = await import('@company-os/db');
    await bindWorkspace(db, { orgId, agentId: assistantId });
    const b = bridge(provider);
    say('écris le script de sauvegarde');
    await b.tick();
    press(buttonOf('ms:'));
    await b.tick();
    const task = await db.task.findFirstOrThrow({ where: { orgId, agentId: assistantId } });
    const started = (await startNextTask(db, orgId))!;
    const job = await enqueueWorkspaceJob(db, {
      orgId,
      slot: 'ws-1',
      agentId: assistantId,
      taskId: task.id,
      runId: started.runId,
      prompt: 'x',
      systemAppend: 'x',
      model: null,
      effort: null,
      limits: { maxTurns: 10, maxDurationMs: 60_000, maxCostMicros: 1_000_000 },
      resumeSessionId: null,
    });
    await db.workspaceJob.update({
      where: { id: job.id },
      data: {
        status: 'running',
        claimedAt: new Date(),
        turns: 3,
        progress: [
          { at: new Date().toISOString(), kind: 'tool', label: 'Commande : npm test' },
          { at: new Date().toISOString(), kind: 'tool', label: 'Fichier écrit : backup.sh' },
        ],
      },
    });
    await b.tick();
    const live = texts().findLast((t) => t.includes('📍 Avancement'))!;
    expect(live).toContain('✔ Commande : npm test');
    expect(live).toContain('▶️ Fichier écrit : backup.sh');

    // État détaillé dans /equipe.
    const view = workspaceStatusText(await listWorkspaces(db, orgId), new Date());
    expect(view).toContain('🟢 Padawan');
    expect(view).toContain('« Script de sauvegarde »');
    expect(view).toContain('↳ Fichier écrit : backup.sh');

    // Fichier livré par l'agent : remis en pièce jointe avec le compte rendu.
    await saveTaskFile(db, {
      orgId,
      taskId: task.id,
      name: 'backup.sh',
      mime: 'text/x-shellscript',
      bytes: Buffer.from('#!/bin/sh\necho ok\n'),
    });
    await db.workspaceJob.update({ where: { id: job.id }, data: { status: 'succeeded' } });
    await db.task.update({
      where: { id: task.id },
      data: { status: 'succeeded', resultSummary: 'Script écrit et testé.', endedAt: new Date() },
    });
    sent.length = 0;
    await b.tick();
    expect(texts().some((t) => t.includes('MISSION RÉUSSIE'))).toBe(true);
    expect(sent.filter((s) => s.method === 'sendDocument')).toHaveLength(1);

    // Environnement muet depuis plus de 3 minutes : alerte poussée une seule fois.
    await db.workspace.update({
      where: { slot: 'ws-1' },
      data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) },
    });
    sent.length = 0;
    await b.tick();
    await b.tick();
    expect(texts().filter((t) => t.includes('ne répond plus'))).toHaveLength(1);

    // Seuil de budget atteint : prévenu une fois, avec le nom de l'agent.
    await db.alert.create({
      data: {
        id: randomUUID(),
        orgId,
        level: 'warning',
        title: `Budget ${assistantId} à 80 %`,
        resourceType: 'agent',
        resourceId: assistantId,
        eventSeq: 9999n,
        createdAt: new Date(),
      },
    });
    sent.length = 0;
    await b.tick();
    await b.tick();
    expect(texts().filter((t) => t.includes('Budget de Padawan consommé à 80 %'))).toHaveLength(1);
    expect(workspaceStatusText(await listWorkspaces(db, orgId), new Date())).toContain(
      '🔴 Padawan',
    );
  });

  it('mission récurrente créée depuis la messagerie : chaque exécution rend compte dans la conversation', async () => {
    const s = await saveSchedule(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      notifyChatId: '42',
      req: {
        agentId: assistantId,
        title: 'Point du matin',
        instructions: 'Fais le point des ventes de la veille.',
        frequency: 'daily',
        hour: 8,
        minute: 0,
        timezone: 'Europe/Paris',
        maxCostUsd: 1,
        enabled: true,
      },
    });
    expect(await runDueSchedules(db, new Date(), { only: s.id, runNow: true })).toMatchObject({
      triggered: 1,
    });
    const task = await db.task.findFirstOrThrow({ where: { orgId, scheduleId: s.id } });
    expect(await db.telegramThread.findUnique({ where: { taskId: task.id } })).toMatchObject({
      chatId: '42',
    });
    await db.task.update({
      where: { id: task.id },
      data: { status: 'succeeded', resultSummary: 'Ventes : 12 commandes.', endedAt: new Date() },
    });
    const b = bridge();
    await b.tick();
    expect(texts().some((t) => t.includes('Ventes : 12 commandes.'))).toBe(true);
  });
});
