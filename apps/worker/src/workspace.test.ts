import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bindWorkspace,
  cancelTask,
  createAgentByAdmin,
  createTask,
  decideApproval,
  DEV_ADMIN,
  ensureWorkspaces,
  initLiveOrg,
  listWorkspaces,
  reapWorkspaceJobs,
  startNextTask,
  workspaceJobByRun,
} from '@company-os/db';
import { loadPricing } from '@company-os/policies';
import { ToolGateway } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import type { RunnerConfig } from '../../runner/src/config';
import type { AgentExecutor, ExecRequest, ExecResult } from '../../runner/src/executor';
import { createGatewayClient } from '../../runner/src/gateway';
import { runJob } from '../../runner/src/job';
import { createActivities } from './activities';
import { runAgentTaskInline } from './inline';
import { createWorkspaceGateway } from './workspaces/gateway';

/**
 * Agent Claude Code de bout en bout : vraie passerelle HTTP, vrai code du runner, exécuteur
 * scripté à la place de Claude Code et fausse API de modèle (aucun appel externe).
 */
const TOKEN = 'jeton-de-test-ws-1-0123456789abcdef';
const db = testDb();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Fausse API Messages (flux SSE avec usage), pour vérifier le relais et la mesure. */
const upstreamCalls: { url: string; key: string | null }[] = [];
const sse = (model: string, input: number, output: number): string =>
  [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 500, output_tokens: 1 } } })}\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: output } })}\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n`,
  ].join('\n');
const upstream = (async (url: string | URL, init?: RequestInit) => {
  upstreamCalls.push({ url: String(url), key: new Headers(init?.headers).get('x-api-key') });
  return new Response(sse('claude-opus-5-5', 100_000, 20_000), {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'request-id': 'req_1' },
  });
}) as typeof fetch;

const pricing = loadPricing();
const acts = createActivities({
  db,
  gateway: new ToolGateway(db, { latencyScale: 0 }),
  pricing,
  liveProvider: null,
});
let cfg: RunnerConfig;
let close: () => void = () => undefined;
beforeAll(async () => {
  const server = await createWorkspaceGateway({
    db,
    activities: acts,
    pricing,
    apiKey: 'sk-ant-vraie-cle-du-serveur',
    tokens: new Map([['ws-1', TOKEN]]),
    log: () => undefined,
    fetchImpl: upstream,
  }).listen(0, '127.0.0.1');
  close = () => server.close();
  const dir = await mkdtemp(path.join(tmpdir(), 'ws-test-'));
  cfg = {
    gatewayUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    slot: 'ws-1',
    token: TOKEN,
    workDir: path.join(dir, 'work'),
    sharedDir: path.join(dir, 'shared'),
    egressProxy: null,
    pollMs: 15,
    heartbeatMs: 30,
    approvalPollMs: 25,
    tasksPollMs: 25,
  };
});
afterAll(async () => {
  close();
  await db.$disconnect();
});

let orgId = '';
let agentId = '';
beforeEach(async () => {
  await resetAndSeed(db);
  ({ orgId } = await initLiveOrg(db, {
    name: 'Ma Société',
    adminUserIds: [DEV_ADMIN.id],
    monthlyBudgetUsd: 50,
  }));
  ({ agentId } = await createAgentByAdmin(db, {
    orgId,
    actor: { kind: 'user', id: DEV_ADMIN.id },
    req: {
      name: 'Atlas',
      title: 'Développeur',
      departmentId: `${orgId.slice(0, 8)}-direction`,
      role: 'specialist',
      grants: { comms: ['send', 'inbox', 'directory'], library: ['list_documents'] },
      goal: 'Développer et tester',
      instructions: 'Travailler proprement, tester avant de livrer.',
      monthlyBudgetUsd: 20,
      avatarId: 'avatar-01',
      modelTier: 'quality',
      skills: [],
      routines: [],
    },
  }));
  await ensureWorkspaces(db, ['ws-1']);
  await bindWorkspace(db, { orgId, agentId });
  upstreamCalls.length = 0;
});

type Script = (req: ExecRequest, attempt: number) => Promise<Partial<ExecResult>>;
const scripted = (script: Script): AgentExecutor & { runs: ExecRequest[] } => {
  const runs: ExecRequest[] = [];
  return {
    version: 'test',
    runs,
    async run(req) {
      runs.push(req);
      const r = await script(req, runs.length);
      return {
        ok: true,
        subtype: 'success',
        text: '',
        sessionId: 'sess-1',
        turns: 3,
        errors: [],
        ...r,
        ...(req.signal.aborted ? { ok: false, subtype: 'aborted' } : {}),
      };
    },
  };
};
const tool = (req: ExecRequest, name: string) => req.tools.find((t) => t.name === name)!;
/** Appel au modèle tel que le ferait Claude Code : vers la passerelle, avec le jeton du conteneur. */
const callModel = (req: ExecRequest): Promise<Response> =>
  fetch(`${req.env['ANTHROPIC_BASE_URL']}/v1/messages?beta=true`, {
    method: 'POST',
    headers: {
      'x-api-key': req.env['ANTHROPIC_API_KEY']!,
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-opus-5-5',
      max_tokens: 1000,
      stream: true,
      messages: [],
    }),
  });

/** Lance une mission pour l'agent, avec un runner qui sert les travaux jusqu'à la fin du run. */
async function mission(
  script: Script,
  opts: {
    costCapMicros?: number;
    during?: (ids: { taskId: string; runId: string }) => Promise<void>;
  } = {},
) {
  const { task } = await createTask(db, {
    orgId,
    kind: 'custom',
    agentId,
    mission: { title: 'Corriger le bug #12', instructions: 'Corrige le bug et lance les tests.' },
    requester: { kind: 'user', id: DEV_ADMIN.id },
    ...(opts.costCapMicros ? { costCapMicros: opts.costCapMicros } : {}),
  });
  const started = (await startNextTask(db, orgId))!;
  const executor = scripted(script);
  const gw = createGatewayClient(cfg);
  let finished = false;
  const inline = runAgentTaskInline(acts, started.runId, 20).finally(() => {
    finished = true;
  });
  const runner = (async () => {
    while (!finished) {
      const { job } = await gw.claim({ runnerVersion: 't', sdkVersion: 't' });
      if (job) await runJob(job, { cfg, gw, executor, log: () => undefined });
      else await sleep(15);
    }
  })();
  const side = opts.during?.({ taskId: task.id, runId: started.runId });
  const outcome = await inline;
  await runner;
  await side;
  return { outcome, taskId: task.id, runId: started.runId, executor };
}

describe('agent Claude Code — mission dans son environnement', () => {
  it('exécute, mesure les appels au modèle, remet compte rendu et livrable', async () => {
    const r = await mission(async (req) => {
      req.onEvent({ type: 'session', sessionId: 'sess-1' });
      req.onEvent({
        type: 'tool',
        name: 'Bash',
        input: { command: 'npm test', description: 'Lance les tests' },
      });
      expect(await req.canUseTool('Bash', { command: 'npm test' }, 'tu1')).toEqual({ allow: true });
      expect((await callModel(req)).status).toBe(200);
      // Outil du QG accordé à l'agent (messagerie d'équipe) : passe par la passerelle d'outils.
      const dir = await tool(req, 'comms__directory').handler({ focus: 'tout' });
      expect(dir.isError).toBe(false);
      expect(dir.content).toContain('Atlas');
      await writeFile(path.join(req.cwd, 'rapport.md'), '# Rapport\n\nBug corrigé.');
      const done = await tool(req, 'submit_result').handler({
        status: 'completed',
        summary: 'Bug #12 corrigé, 14 tests passent.',
        deliverables: 'rapport.md, ../../etc/passwd',
      });
      expect(done.isError).toBe(false);
      return {};
    });
    expect(r.outcome.status).toBe('succeeded');
    const task = await db.task.findUniqueOrThrow({ where: { id: r.taskId } });
    expect(task.status).toBe('succeeded');
    expect(task.resultText).toContain('Bug #12 corrigé, 14 tests passent.');
    // Fichier hors du dossier de travail : jamais remis.
    expect(task.resultText).toContain('non remis');
    const docs = await db.document.findMany({ where: { orgId, taskId: r.taskId } });
    expect(docs.map((d) => d.title)).toEqual(['rapport.md']);

    // Le conteneur n'a jamais la vraie clé : la passerelle l'ajoute et mesure l'usage.
    const req = r.executor.runs[0]!;
    expect(req.env['ANTHROPIC_API_KEY']).toBe(TOKEN);
    expect(req.env['WORKSPACE_TOKEN']).toBeUndefined();
    expect(upstreamCalls).toEqual([
      {
        url: 'https://api.anthropic.com/v1/messages?beta=true',
        key: 'sk-ant-vraie-cle-du-serveur',
      },
    ]);
    const run = await db.agentRun.findUniqueOrThrow({ where: { id: r.runId } });
    expect(run.llmCalls).toBe(1);
    expect(run.outputTokens).toBe(20_000);
    // 100 000 × 4 + 20 000 × 20 + 500 × 0,2 = 800 100 micro-dollars.
    expect(run.costMicros).toBe(800_100);
    const budget = await db.budget.findFirstOrThrow({
      where: { orgId, scopeType: 'agent', scopeId: agentId },
    });
    expect(budget.usedMicros).toBe(800_100);
    expect(budget.reservedMicros).toBe(0);

    const job = (await workspaceJobByRun(db, r.runId))!;
    expect(job.sessionId).toBe('sess-1');
    expect(JSON.stringify(job.progress)).toContain('Lance les tests');
    expect(req.systemAppend).toContain('Tu es Atlas, Développeur');
    expect(req.prompt).toContain('Corrige le bug et lance les tests.');
    expect(await readFile(path.join(cfg.workDir, 'MEMORY.md'), 'utf8')).toContain(
      'Mémoire de Atlas',
    );
    const ws = (await listWorkspaces(db, orgId)).find((w) => w.slot === 'ws-1')!;
    expect(ws).toMatchObject({ online: true, agent: { name: 'Atlas' } });
    expect(ws.stats).toMatchObject({ missions: 1, succeeded: 1, costMicros: 800_100 });
  });

  it('commande sensible : validation du dirigeant ; commande interdite : refus immédiat', async () => {
    let pushed: unknown;
    let refused: unknown;
    let denied: unknown;
    const r = await mission(
      async (req) => {
        denied = await req.canUseTool('Bash', { command: 'sudo rm -rf /var' }, 'tu0');
        pushed = await req.canUseTool('Bash', { command: 'git push origin main' }, 'tu1');
        refused = await req.canUseTool('Bash', { command: 'npm publish' }, 'tu2');
        await tool(req, 'submit_result').handler({
          status: 'completed',
          summary: 'Code publié après validation.',
        });
        return {};
      },
      {
        during: async () => {
          // Le dirigeant valide la première demande, refuse la seconde.
          for (const decision of ['approved', 'rejected'] as const) {
            let ap = null;
            while (!ap) {
              ap = await db.approvalRequest.findFirst({ where: { orgId, status: 'pending' } });
              if (!ap) await sleep(20);
            }
            expect(ap).toMatchObject({ kind: 'tool_action', toolId: 'workspace', action: 'bash' });
            expect(JSON.stringify(ap.safePreview)).toContain(
              decision === 'approved' ? 'git push origin main' : 'npm publish',
            );
            await decideApproval(db, {
              orgId,
              approvalId: ap.id,
              decision,
              reviewer: { kind: 'user', id: DEV_ADMIN.id },
              reason: 'test',
            });
          }
        },
      },
    );
    expect(denied).toMatchObject({ allow: false });
    expect(JSON.stringify(denied)).toContain('interdite');
    expect(pushed).toEqual({ allow: true });
    expect(refused).toMatchObject({ allow: false });
    expect(JSON.stringify(refused)).toContain('refusé');
    expect(r.outcome.status).toBe('succeeded');
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId } })).activity).not.toBe(
      'waiting_approval',
    );
  });

  it('mission arrêtée par le dirigeant : l’agent s’arrête au battement suivant', async () => {
    const r = await mission(
      async (req) => {
        req.onEvent({ type: 'session', sessionId: 'sess-1' });
        while (!req.signal.aborted) await sleep(10);
        return { text: 'interrompu' };
      },
      {
        during: async ({ taskId }) => {
          await sleep(120);
          await cancelTask(db, {
            orgId,
            taskId,
            reason: 'Arrêt demandé',
            actor: { kind: 'user', id: DEV_ADMIN.id },
          });
        },
      },
    );
    expect((await db.task.findUniqueOrThrow({ where: { id: r.taskId } })).status).toBe('cancelled');
    expect((await workspaceJobByRun(db, r.runId))!.status).toBe('cancelled');
  });

  it('plafond de coût de la mission : appels au modèle refusés, mission bloquée', async () => {
    const statuses: number[] = [];
    const r = await mission(
      async (req) => {
        const first = await callModel(req); // 0,80 $ : dépasse le plafond de 0,50 $
        await first.text();
        statuses.push(first.status);
        statuses.push((await callModel(req)).status);
        while (!req.signal.aborted) await sleep(10);
        return {};
      },
      { costCapMicros: 500_000 },
    );
    expect(statuses).toEqual([200, 400]);
    expect(r.outcome).toMatchObject({ status: 'blocked', reasonCode: 'RUN_BUDGET_EXCEEDED' });
    expect(upstreamCalls).toHaveLength(1);
    const task = await db.task.findUniqueOrThrow({ where: { id: r.taskId } });
    expect(task).toMatchObject({ status: 'blocked', failureCode: 'RUN_BUDGET_EXCEEDED' });
  });

  it('auto-réparation : échec technique de l’agent → nouvelle tentative dans la même session', async () => {
    const r = await mission(async (req, attempt) => {
      req.onEvent({ type: 'session', sessionId: 'sess-1' });
      if (attempt === 1) {
        return { ok: false, subtype: 'error_during_execution', errors: ['processus interrompu'] };
      }
      expect(req.resumeSessionId).toBe('sess-1');
      expect(req.prompt).toContain("n'a pas abouti");
      expect(req.prompt).toContain('processus interrompu');
      await tool(req, 'submit_result').handler({
        status: 'completed',
        summary: 'Corrigé au second essai.',
      });
      return {};
    });
    expect(r.executor.runs).toHaveLength(2);
    expect(r.outcome.status).toBe('succeeded');
    const job = (await workspaceJobByRun(db, r.runId))!;
    expect(job.healAttempts).toBe(1);
    expect(JSON.stringify(job.progress)).toContain('Nouvelle tentative automatique 1/2');
  });

  it('blocage déclaré par l’agent : pas de nouvelle tentative, le dirigeant décide', async () => {
    const r = await mission(async (req) => {
      await tool(req, 'submit_result').handler({
        status: 'blocked',
        summary: 'Il me faut un accès au dépôt privé pour continuer.',
      });
      return {};
    });
    expect(r.executor.runs).toHaveLength(1);
    expect(r.outcome).toMatchObject({ status: 'blocked', reasonCode: 'AGENT_BLOCKED' });
    expect((await db.task.findUniqueOrThrow({ where: { id: r.taskId } })).resultText).toContain(
      'accès au dépôt privé',
    );
  });
});

describe('agent Claude Code — persistance', () => {
  it('runner redémarré en plein travail : même travail repris avec sa session', async () => {
    await createTask(db, {
      orgId,
      kind: 'custom',
      agentId,
      mission: { title: 'Longue mission', instructions: 'Travail long de plusieurs étapes.' },
      requester: { kind: 'user', id: DEV_ADMIN.id },
    });
    const started = (await startNextTask(db, orgId))!;
    await acts.startWorkspaceJob({ runId: started.runId });
    const gw = createGatewayClient(cfg);
    const first = (await gw.claim({})).job!;
    expect(first).toMatchObject({ attempt: 1, resumeSessionId: null });
    await gw.heartbeat(first.id, { progress: [], sessionId: 'sess-42', turns: 5 });
    // Le conteneur redémarre : le runner redemande du travail sans avoir rien déclaré.
    const again = (await gw.claim({})).job!;
    expect(again).toMatchObject({ id: first.id, attempt: 2, resumeSessionId: 'sess-42' });
    expect(await acts.checkWorkspaceJob({ runId: started.runId })).toEqual({ done: false });

    // Serveur arrêté sans préavis : plus de battement → remis en file par la surveillance.
    await db.workspaceJob.update({
      where: { id: first.id },
      data: { heartbeatAt: new Date(Date.now() - 5 * 60_000) },
    });
    expect(await reapWorkspaceJobs(db)).toEqual({ requeued: 1, lost: 0 });
    const third = (await gw.claim({})).job!;
    expect(third).toMatchObject({ id: first.id, attempt: 3, resumeSessionId: 'sess-42' });
    // Trop d'interruptions : abandon, puis nouvel essai automatique de la mission plus tard.
    await db.workspaceJob.update({
      where: { id: first.id },
      data: { heartbeatAt: new Date(Date.now() - 5 * 60_000) },
    });
    expect(await reapWorkspaceJobs(db)).toEqual({ requeued: 0, lost: 1 });
    const check = await acts.checkWorkspaceJob({ runId: started.runId });
    expect(check).toMatchObject({
      done: true,
      outcome: { status: 'failed', reasonCode: 'WORKSPACE_LOST' },
    });
    if (check.done) await acts.finishRun({ runId: started.runId, outcome: check.outcome });
    const task = await db.task.findUniqueOrThrow({ where: { id: started.task.id } });
    expect(task).toMatchObject({ status: 'queued', autoRetries: 1 });
  });

  it('un environnement ne peut agir que sur ses propres travaux', async () => {
    const res = await fetch(`${cfg.gatewayUrl}/ws/claim`, {
      method: 'POST',
      headers: { authorization: 'Bearer faux-jeton' },
    });
    expect(res.status).toBe(401);
    const gw = createGatewayClient(cfg);
    await expect(
      gw.heartbeat('00000000-0000-4000-8000-000000000000', {
        progress: [],
        sessionId: null,
        turns: 0,
      }),
    ).resolves.toMatchObject({ cancel: true });
    // Appel au modèle sans travail en cours : refusé, rien n'est transmis.
    const idle = await fetch(`${cfg.gatewayUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': TOKEN, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(idle.status).toBe(403);
    const other = await fetch(`${cfg.gatewayUrl}/v1/models`, { headers: { 'x-api-key': TOKEN } });
    expect(other.status).toBe(404);
    expect(upstreamCalls).toHaveLength(0);
  });
});
