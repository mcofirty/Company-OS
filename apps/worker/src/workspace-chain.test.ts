import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bindWorkspace,
  createAgentByAdmin,
  createTask,
  DEV_ADMIN,
  ensureWorkspaces,
  initLiveOrg,
  startNextTask,
} from '@company-os/db';
import { loadPricing } from '@company-os/policies';
import { ToolGateway } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import type { RunnerConfig } from '../../runner/src/config';
import { createGatewayClient } from '../../runner/src/gateway';
import { runJob } from '../../runner/src/job';
import { startMockAnthropic } from '../../runner/src/mock-anthropic';
import { createSdkExecutor } from '../../runner/src/sdk-executor';
import { createActivities } from './activities';
import { runAgentTaskInline } from './inline';
import { createWorkspaceGateway } from './workspaces/gateway';

/**
 * Chaîne complète avec le VRAI Claude Code (SDK Claude Agent) : mission → travail en file →
 * runner → Claude Code → relais de la passerelle (jeton du conteneur remplacé par la clé du
 * serveur, usage mesuré) → fausse API de modèle locale. Aucun appel externe, aucune dépense.
 */
const TOKEN = 'jeton-chaine-ws-1-0123456789abcdef0123';
// CHAIN_DEBUG=1 : affiche les journaux de la passerelle, du runner et de Claude Code.
const debug = (m: string, e?: Record<string, unknown>): void => {
  if (process.env['CHAIN_DEBUG']) console.error(m, JSON.stringify(e ?? {}));
};
const db = testDb();
afterAll(() => db.$disconnect());
// Binaire Claude Code du SDK (dépendance optionnelle selon la plateforme).
const sdkDir = path.resolve(
  import.meta.dirname,
  '../../runner/node_modules/@anthropic-ai/claude-agent-sdk',
);
const hasSdk = existsSync(sdkDir);

describe.skipIf(!hasSdk)('agent Claude Code — chaîne complète avec le vrai SDK', () => {
  it('Claude Code travaille à travers la passerelle : commande exécutée, coût mesuré, mission réussie', async () => {
    await resetAndSeed(db);
    const { orgId } = await initLiveOrg(db, {
      name: 'Ma Société',
      adminUserIds: [DEV_ADMIN.id],
      monthlyBudgetUsd: 50,
    });
    const { agentId } = await createAgentByAdmin(db, {
      orgId,
      actor: { kind: 'user', id: DEV_ADMIN.id },
      req: {
        name: 'Atlas',
        title: 'Développeur',
        departmentId: `${orgId.slice(0, 8)}-direction`,
        role: 'specialist',
        grants: { comms: ['directory'] },
        goal: 'Développer',
        instructions: 'Travailler proprement.',
        monthlyBudgetUsd: 20,
        avatarId: 'avatar-01',
        modelTier: 'quality',
        skills: [],
        routines: [],
      },
    });
    await ensureWorkspaces(db, ['ws-1']);
    await bindWorkspace(db, { orgId, agentId });

    const mock = await startMockAnthropic();
    const pricing = loadPricing();
    const acts = createActivities({
      db,
      gateway: new ToolGateway(db, { latencyScale: 0 }),
      pricing,
      liveProvider: null,
    });
    const server = await createWorkspaceGateway({
      db,
      activities: acts,
      pricing,
      apiKey: 'sk-ant-cle-du-serveur',
      tokens: new Map([['ws-1', TOKEN]]),
      log: debug,
      upstreamUrl: mock.url,
    }).listen(0, '127.0.0.1');
    const dir = await mkdtemp(path.join(tmpdir(), 'ws-chain-'));
    const cfg: RunnerConfig = {
      gatewayUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      slot: 'ws-1',
      token: TOKEN,
      workDir: path.join(dir, 'work'),
      sharedDir: path.join(dir, 'shared'),
      egressProxy: null,
      pollMs: 20,
      heartbeatMs: 200,
      approvalPollMs: 100,
      tasksPollMs: 100,
    };
    // Dossiers propres au test pour Claude Code (sessions, configuration).
    process.env['HOME'] = path.join(dir, 'home');
    process.env['CLAUDE_CONFIG_DIR'] = path.join(dir, 'claude');

    const { task } = await createTask(db, {
      orgId,
      kind: 'custom',
      agentId,
      mission: {
        title: 'Écrire une preuve',
        instructions: 'Écris un fichier de preuve puis termine.',
      },
      requester: { kind: 'user', id: DEV_ADMIN.id },
    });
    const started = (await startNextTask(db, orgId))!;
    const inline = runAgentTaskInline(acts, started.runId, 50);
    const gw = createGatewayClient(cfg);
    let job = null;
    while (!job) {
      ({ job } = await gw.claim({ runnerVersion: 'chain', sdkVersion: 'chain' }));
      if (!job) await new Promise((r) => setTimeout(r, 30));
    }
    await runJob(job, {
      cfg,
      gw,
      executor: createSdkExecutor((l) => debug('claude', { l })),
      log: debug,
    });
    const outcome = await inline;
    server.close();
    mock.close();

    expect(outcome.status).toBe('succeeded');
    const done = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(done.status).toBe('succeeded');
    expect(done.resultText).toBe('Fichier de preuve écrit.');
    // La commande du « modèle » a réellement tourné dans le dossier de travail de l'agent.
    expect((await readFile(path.join(cfg.workDir, 'preuve.txt'), 'utf8')).trim()).toBe('bonjour');
    // La fausse API n'a vu que la clé du serveur, jamais le jeton du conteneur.
    const main = mock.calls.filter((c) => c.tools.includes('mcp__hq__submit_result'));
    expect(main.length).toBe(3);
    expect(mock.calls.every((c) => c.key === 'sk-ant-cle-du-serveur')).toBe(true);
    expect(main[0]!.system).toContain('Tu es Atlas, Développeur');
    expect(main[0]!.tools).toContain('mcp__hq__comms__directory');
    expect(main[0]!.model).toBe('claude-opus-5-5');
    // Usage mesuré par la passerelle : 3 appels × (100 entrée × 4 + 30 sortie × 20) = 3 000 µ$.
    const run = await db.agentRun.findUniqueOrThrow({ where: { id: started.runId } });
    expect(run.llmCalls).toBe(3);
    expect(run.outputTokens).toBe(90);
    expect(run.costMicros).toBe(3000);
    const job2 = await db.workspaceJob.findUniqueOrThrow({ where: { runId: started.runId } });
    expect(job2.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(job2.progress)).toContain('Écrit un fichier de preuve');
  }, 90_000);
});
