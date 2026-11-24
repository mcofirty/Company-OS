import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createAgentByAdmin,
  createTask,
  decideApproval,
  DEV_ADMIN,
  initLiveOrg,
  loadSnapshot,
  startNextTask,
  updateReporting,
  deleteAgent,
  proposeSubordinate,
} from '@company-os/db';
import { ToolGateway } from '@company-os/tools';
import { comparable, foldAll, resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { MockProvider } from '@company-os/agents';
import { loadPricing } from '@company-os/policies';
import { createActivities } from './activities';

const db = testDb();
const admin = { kind: 'user', id: DEV_ADMIN.id } as const;
const gateway = new ToolGateway(db, { latencyScale: 0 });
let orgId = '';

beforeEach(async () => {
  await resetAndSeed(db);
  ({ orgId } = await initLiveOrg(db, {
    name: 'Ma Société',
    adminUserIds: [DEV_ADMIN.id],
    monthlyBudgetUsd: 5,
  }));
});
afterAll(() => db.$disconnect());

const hire = (
  name: string,
  role: 'manager' | 'specialist',
  grants: Record<string, string[]>,
  dept = 'sales',
) =>
  createAgentByAdmin(db, {
    orgId,
    actor: admin,
    req: {
      name,
      title: role === 'manager' ? 'Directrice commerciale' : 'Commercial',
      departmentId: `${orgId.slice(0, 8)}-${dept}`,
      role,
      grants,
      goal: 'Développer les ventes',
      instructions: 'Rendre compte chaque semaine avec des chiffres sourcés.',
      monthlyBudgetUsd: 2,
      avatarId: 'avatar-03',
      modelTier: 'quality',
      skills: [],
      routines: [],
    },
  });
/** Démarre une mission de l'agent pour obtenir un run (contexte d'exécution réel). */
const runOf = async (agentId: string) => {
  await createTask(db, {
    orgId,
    kind: 'custom',
    agentId,
    mission: { title: 'Structurer l’équipe', instructions: 'Organise ton équipe commerciale.' },
    requester: admin,
  });
  return (await startNextTask(db, orgId))!.runId;
};
const call = (runId: string, agentId: string, action: string, input: Record<string, string>) =>
  gateway.invoke({
    orgId,
    runId,
    agentId,
    toolId: 'team',
    action,
    input,
    idempotencyKey: `${runId}:${action}:${JSON.stringify(input).length}`,
    causationId: null,
  });

describe('Équipe d’un manager (live)', () => {
  it('outil Équipe réservé aux managers', async () => {
    await expect(hire('Paul', 'specialist', { team: ['list'] })).rejects.toThrow(/managers/);
  });

  it('recrute (validation humaine), puis confie une mission à son subordonné', async () => {
    const { agentId: mgr } = await hire('Inès', 'manager', {
      team: ['list', 'assign', 'recruit'],
      company: ['status'],
      library: ['save_document'],
    });
    const runId = await runOf(mgr);
    // Escalade refusée : droit que la manager ne possède pas, ou l'outil Équipe lui-même.
    const escal = await call(runId, mgr, 'recruit', {
      name: 'Hugo',
      title: 'Commercial',
      goal: 'Relancer les prospects',
      instructions: 'Relancer poliment, sans promesse tarifaire.',
      tools: 'web.search',
      justification: 'Charge de relances',
    });
    expect(escal).toMatchObject({ status: 'failed', errorCode: 'POLICY_DENIED' });
    // L'explication est relayée à l'agent pour qu'il corrige sa demande.
    expect(escal.status === 'failed' && escal.errorMessage).toMatch(/ne possède pas/);
    const proposed = await call(runId, mgr, 'recruit', {
      name: 'Hugo',
      title: 'Commercial',
      goal: 'Relancer les prospects',
      instructions: 'Relancer poliment, sans promesse tarifaire.',
      tools: 'company.status, library.save_document',
      justification: 'Charge de relances trop forte',
    });
    expect(proposed.status).toBe('succeeded');
    // Rien n'est créé avant la décision humaine.
    expect(await db.agent.count({ where: { orgId } })).toBe(1);
    const approval = await db.approvalRequest.findFirstOrThrow({
      where: { orgId, kind: 'agent_hire' },
    });
    expect(approval.safePreview).toMatchObject({ name: 'Hugo', manager: 'Inès' });
    await decideApproval(db, {
      orgId,
      approvalId: approval.id,
      decision: 'approved',
      reviewer: admin,
      reason: 'Besoin confirmé',
    });
    const hugo = await db.agent.findFirstOrThrow({
      where: { orgId, name: 'Hugo' },
      include: { grants: true },
    });
    expect(hugo).toMatchObject({
      managerId: mgr,
      role: 'specialist',
      createdBy: `user:${DEV_ADMIN.id}`,
    });
    expect(Object.fromEntries(hugo.grants.map((g) => [g.toolId, g.actions]))).toEqual({
      company: ['status'],
      library: ['save_document'],
    });

    const assigned = await call(runId, mgr, 'assign', {
      assigneeAgentId: hugo.id,
      title: 'Relancer 3 prospects',
      instructions: 'Rédige trois relances et enregistre-les dans la bibliothèque.',
    });
    expect(assigned.status).toBe('succeeded');
    const sub = await db.task.findFirstOrThrow({ where: { orgId, agentId: hugo.id } });
    expect(sub).toMatchObject({ kind: 'custom', requesterType: 'agent', requesterId: mgr });
    expect(sub.parentTaskId).not.toBeNull();

    const listed = await call(runId, mgr, 'list', { focus: 'tout' });
    expect(listed.status === 'succeeded' && JSON.stringify(listed.output)).toContain('Relancer 3');
    // La projection du QG reflète la hiérarchie (rejeu = état serveur).
    const snap = (await loadSnapshot(db, orgId))!;
    expect(snap.agents.find((a) => a.id === hugo.id)?.managerId).toBe(mgr);
  });

  it('agent rattaché au dirigeant : propose un manager dans un autre pôle ; textes longs raccourcis', async () => {
    const { agentId: top } = await hire('Romain', 'manager', {
      team: ['list', 'assign', 'recruit'],
      company: ['status'],
    });
    const runId = await runOf(top);
    const long = 'Piloter tous les pôles et rendre compte chaque semaine. '.repeat(20); // > 300
    const ok = await call(runId, top, 'recruit', {
      name: 'Iris',
      title: 'Directrice générale',
      goal: long,
      instructions: 'Coordonner les responsables de pôle.',
      tools: 'company.status',
      justification: long,
      department: 'finance',
      role: 'manager',
    });
    expect(ok.status).toBe('succeeded');
    const ap = await db.approvalRequest.findFirstOrThrow({ where: { orgId, kind: 'agent_hire' } });
    expect(ap.safePreview).toMatchObject({ name: 'Iris', department: 'Finance', role: 'Manager' });
    await decideApproval(db, {
      orgId,
      approvalId: ap.id,
      decision: 'approved',
      reviewer: admin,
      reason: 'DG validé',
    });
    const iris = await db.agent.findFirstOrThrow({ where: { orgId, name: 'Iris' } });
    expect(iris).toMatchObject({ role: 'manager', managerId: top });
    expect(iris.departmentId).toBe(`${orgId.slice(0, 8)}-finance`);

    const unknown = await call(runId, top, 'recruit', {
      name: 'Zoé',
      title: 'Analyste',
      goal: 'Analyser',
      instructions: 'Analyser les chiffres.',
      tools: '',
      justification: 'Besoin',
      department: 'Pôle imaginaire',
      role: 'specialist',
    });
    expect(unknown).toMatchObject({ status: 'failed', errorCode: 'VALIDATION_ERROR' });
  });

  it('le DG délègue un recrutement à la RH ; la DRH recrute pour un autre pôle et rattache au DG', async () => {
    const all = ['list', 'assign', 'wait', 'recruit', 'request_hire'];
    const { agentId: boss } = await hire(
      'Romain',
      'manager',
      { team: all, company: ['status'] },
      'direction',
    );
    const { agentId: dg } = await hire(
      'Paul',
      'manager',
      { team: all, company: ['status'] },
      'direction',
    );
    const { agentId: drh } = await hire(
      'Hélène',
      'manager',
      { team: all, company: ['status'], web: ['search'] },
      'rh',
    );
    for (const [agentId, managerId] of [
      [dg, boss],
      [drh, boss],
    ] as const)
      await updateReporting(db, {
        orgId,
        actorId: DEV_ADMIN.id,
        agentId,
        managerId,
        role: 'manager',
      });

    // Le DG demande un recrutement : une mission est confiée à la DRH, rattachée à la sienne.
    const dgRun = await runOf(dg);
    const asked = await call(dgRun, dg, 'request_hire', {
      position: 'Stratège TikTok',
      department: 'Studio / Marketing',
      details: 'Imaginer les vidéos, le calendrier et suivre les résultats.',
      justification: 'Lancement de la promotion musicale',
    });
    expect(asked.status).toBe('succeeded');
    const hrTask = await db.task.findFirstOrThrow({ where: { orgId, agentId: drh } });
    expect(hrTask).toMatchObject({ requesterType: 'agent', requesterId: dg });
    expect(hrTask.parentTaskId).not.toBeNull();

    // La DRH (non rattachée au dirigeant) propose pour un autre pôle, rattaché au DG.
    const hrRun = (await startNextTask(db, orgId))!.runId;
    const proposed = await call(hrRun, drh, 'recruit', {
      name: 'Zoé',
      title: 'Stratège TikTok',
      goal: 'Faire connaître la musique sur TikTok',
      instructions: 'Proposer des idées de vidéos et un calendrier.',
      tools: 'web.search',
      justification: 'Demande du DG',
      department: 'Studio / Marketing',
      role: 'specialist',
      reportsTo: 'Paul',
    });
    expect(proposed.status).toBe('succeeded');
    const ap = await db.approvalRequest.findFirstOrThrow({ where: { orgId, kind: 'agent_hire' } });
    expect(ap.safePreview).toMatchObject({ manager: 'Paul', proposedBy: 'Hélène' });
    await decideApproval(db, {
      orgId,
      approvalId: ap.id,
      decision: 'approved',
      reviewer: admin,
      reason: 'ok',
    });
    const zoe = await db.agent.findFirstOrThrow({ where: { orgId, name: 'Zoé' } });
    expect(zoe.managerId).toBe(dg);
    expect(zoe.departmentId).toBe(`${orgId.slice(0, 8)}-marketing`);
  });

  it('manager non rattaché au dirigeant : ni autre pôle, ni manager', async () => {
    const { agentId: boss } = await hire('Nadia', 'manager', { company: ['status'] });
    const { agentId: mgr } = await hire('Paul', 'manager', {
      team: ['list', 'assign', 'recruit'],
      company: ['status'],
    });
    await updateReporting(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      agentId: mgr,
      managerId: boss,
      role: 'manager',
    });
    const runId = await runOf(mgr);
    const base = {
      title: 'Commercial',
      goal: 'Vendre',
      instructions: 'Relancer les prospects.',
      tools: 'company.status',
      justification: 'Charge',
    };
    const other = await call(runId, mgr, 'recruit', {
      ...base,
      name: 'Léo',
      department: 'Finance',
      role: 'specialist',
    });
    expect(other).toMatchObject({ status: 'failed', errorCode: 'POLICY_DENIED' });
    const manager = await call(runId, mgr, 'recruit', {
      ...base,
      name: 'Lina-Rose',
      department: '',
      role: 'manager',
    });
    expect(manager).toMatchObject({ status: 'failed', errorCode: 'POLICY_DENIED' });
  });

  it('un manager ne pilote que ses subordonnés directs', async () => {
    const { agentId: a } = await hire('Inès', 'manager', { team: ['assign'] });
    const { agentId: other } = await hire('Léo', 'specialist', { company: ['status'] });
    const runId = await runOf(a);
    const r = await call(runId, a, 'assign', {
      assigneeAgentId: other,
      title: 'Hors équipe',
      instructions: 'Ne doit pas être possible.',
    });
    expect(r).toMatchObject({ status: 'failed', errorCode: 'POLICY_DENIED' });
  });

  it('organigramme : pas de cycle, promotion automatique, rétrogradation bloquée', async () => {
    const { agentId: a } = await hire('Inès', 'manager', {});
    const { agentId: b } = await hire('Léo', 'specialist', {});
    const { agentId: c } = await hire('Zoé', 'specialist', {});
    const set = (agentId: string, managerId: string | null, role: 'manager' | 'specialist') =>
      updateReporting(db, { orgId, actorId: DEV_ADMIN.id, agentId, managerId, role });
    await set(b, a, 'specialist');
    // Rattacher Zoé sous Léo (spécialiste) => Léo devient manager.
    await set(c, b, 'specialist');
    expect((await db.agent.findUniqueOrThrow({ where: { id: b } })).role).toBe('manager');
    // Cycle : Inès sous Zoé (qui est sous Léo, sous Inès) => refusé.
    await expect(set(a, c, 'manager')).rejects.toThrow(/fait partie de l'équipe/);
    // Rétrograder Léo alors qu'il encadre Zoé => refusé.
    await expect(set(b, a, 'specialist')).rejects.toThrow(/encadre encore/);
    const events = await db.eventLog.findMany({
      where: { orgId, type: 'agent.reporting.updated' },
    });
    expect(events).toHaveLength(3); // Léo rattaché, Léo promu, Zoé rattachée
  });

  it('suppression : équipe rattachée, tâches en attente annulées, recrutements rejetés', async () => {
    const { agentId: boss } = await hire('Iris', 'manager', {});
    const { agentId: mgr } = await hire('Inès', 'manager', { company: ['status'] });
    const { agentId: sub } = await hire('Hugo', 'specialist', {});
    await updateReporting(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      agentId: mgr,
      managerId: boss,
      role: 'manager',
    });
    await updateReporting(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      agentId: sub,
      managerId: mgr,
      role: 'specialist',
    });
    // Une tâche en file et une proposition de recrutement en attente.
    await createTask(db, {
      orgId,
      kind: 'custom',
      agentId: mgr,
      mission: { title: 'Plus tard', instructions: 'Tâche en file à annuler.' },
      requester: admin,
    });
    await proposeSubordinate(db, {
      orgId,
      managerAgentId: mgr,
      taskId: null,
      name: 'Lou',
      title: 'Assistante',
      goal: 'Aider',
      instructions: 'Aider l’équipe au quotidien.',
      tools: 'company.status',
      justification: 'Charge',
      idempotencyKey: 'hire-lou',
      correlationId: crypto.randomUUID(),
      causationId: null,
    });

    const r = await deleteAgent(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      agentId: mgr,
      reason: 'Réorganisation',
    });
    expect(r).toEqual({ cancelledTasks: 1, reassigned: 1 });
    expect((await db.agent.findUniqueOrThrow({ where: { id: sub } })).managerId).toBe(boss);
    expect(await db.agentToolGrant.count({ where: { agentId: mgr } })).toBe(0);
    expect(
      (await db.approvalRequest.findFirstOrThrow({ where: { orgId, agentId: mgr } })).status,
    ).toBe('rejected');
    // L'historique reste ; l'agent disparaît du QG ; snapshot = rejeu du journal.
    expect(await db.task.count({ where: { orgId, agentId: mgr } })).toBe(1); // historique conservé
    const snap = (await loadSnapshot(db, orgId))!;
    expect(snap.agents.map((a) => a.id)).not.toContain(mgr);
    expect(snap.agents.find((a) => a.id === sub)?.managerId).toBe(boss);
    await expect(
      deleteAgent(db, { orgId, actorId: DEV_ADMIN.id, agentId: mgr, reason: 'Encore' }),
    ).rejects.toThrow(/introuvable/);
  });

  it('suppression en pleine mission : mission arrêtée, l’agent ne fait plus rien', async () => {
    const { agentId } = await hire('Inès', 'manager', { company: ['status'] });
    const runId = await runOf(agentId);
    const acts = createActivities({
      db,
      gateway,
      pricing: loadPricing(),
      liveProvider: new MockProvider([() => ({ content: [] })]),
    });
    const r = await deleteAgent(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      agentId,
      reason: 'Erreur de création',
    });
    expect(r.cancelledTasks).toBe(1);
    const task = await db.task.findFirstOrThrow({ where: { orgId, agentId } });
    expect(task.status).toBe('cancelled');
    expect((await db.agentRun.findUniqueOrThrow({ where: { id: runId } })).status).toBe(
      'cancelled',
    );
    // Le worker relit l'état : plus aucun appel au modèle ni aux outils.
    expect(await acts.modelStep({ runId, step: 1, messages: [] })).toMatchObject({
      kind: 'denied',
      code: 'TASK_CANCELLED',
    });
    expect(
      await acts.toolStep({
        runId,
        step: 1,
        toolUseId: 't1',
        name: 'company__status',
        input: { focus: 'tout' },
        causationId: null,
      }),
    ).toMatchObject({ isError: true });
    expect(await db.toolInvocation.count({ where: { taskId: task.id } })).toBe(0);
    // Clôture tardive du workflow ignorée ; snapshot serveur = rejeu du journal.
    expect(
      await acts.finishRun({
        runId,
        outcome: { status: 'succeeded', result: { summary: 'x' } } as never,
      }),
    ).toEqual({ status: 'cancelled' });
    const snap = (await loadSnapshot(db, orgId))!;
    expect(snap.agents).toHaveLength(0);
    expect(comparable(await foldAll(db, snap))).toEqual(comparable(snap));
  });
});
