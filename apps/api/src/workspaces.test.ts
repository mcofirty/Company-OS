import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTask, DEV_ADMIN, ensureWorkspaces, initLiveOrg, saveTaskFile } from '@company-os/db';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { buildApp } from './app';

/** Agents Claude Code — API du QG : état, mise en place de l'équipe, attribution, fichiers livrés. */
const db = testDb();
const { app } = await buildApp({
  db,
  corsOrigin: 'http://localhost:3000',
  auth: { allowDevPrincipal: true },
});
let orgId = '';
beforeEach(async () => {
  await resetAndSeed(db);
  ({ orgId } = await initLiveOrg(db, {
    name: 'Ma Société',
    adminUserIds: [DEV_ADMIN.id],
    monthlyBudgetUsd: 50,
  }));
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});
const req = (method: 'GET' | 'POST', url: string, opts: { role?: string; payload?: object } = {}) =>
  app.inject({
    method,
    url,
    remoteAddress: '127.0.0.1',
    headers: {
      'x-org-id': orgId,
      ...(opts.role ? { 'x-dev-role': opts.role } : {}),
      ...(method === 'POST' ? { 'idempotency-key': `k-${randomUUID()}` } : {}),
    },
    ...(opts.payload ? { payload: opts.payload } : {}),
  });

describe('Agents Claude Code — API', () => {
  it('état vide, mise en place de l’équipe (aperçu puis création), attribution et retrait', async () => {
    expect((await req('GET', '/v1/workspaces')).json().data).toEqual([]);
    // Environnements absents : la mise en place l'explique au lieu de créer des agents inutilisables.
    expect((await req('POST', '/v1/workspaces/team', { payload: {} })).statusCode).toBe(409);

    await ensureWorkspaces(db, ['ws-1', 'ws-2']);
    const plan = (await req('GET', '/v1/workspaces/team-plan')).json().data;
    expect(plan.creates).toBe(2);
    expect(plan.lines.join('\n')).toContain('Pas d’environnement libre pour : Iris, Orion');
    expect(await db.agent.count({ where: { orgId } })).toBe(0);

    // Réservé à l'administrateur.
    expect(
      (await req('POST', '/v1/workspaces/team', { role: 'viewer', payload: {} })).statusCode,
    ).toBe(403);
    const made = (await req('POST', '/v1/workspaces/team', { payload: {} })).json().data;
    expect(made.report.join('\n')).toContain('Atlas — Développeur : environnement ws-1');
    const rows = made.workspaces as { slot: string; agent: { id: string; name: string } | null }[];
    expect(rows.map((r) => r.agent?.name)).toEqual(['Atlas', 'Nova']);
    expect(await db.agent.count({ where: { orgId } })).toBe(3);

    // Retrait puis attribution à un autre agent (le chef d'orchestre, par exemple).
    const atlas = rows[0]!.agent!.id;
    const after = (
      await req('POST', '/v1/workspaces/unbind', { payload: { agentId: atlas } })
    ).json().data as typeof rows;
    expect(after[0]!.agent).toBeNull();
    const maestro = await db.agent.findFirstOrThrow({ where: { orgId, name: 'Maestro' } });
    const bound = (
      await req('POST', '/v1/workspaces/bind', { payload: { agentId: maestro.id } })
    ).json().data as typeof rows;
    expect(bound[0]!.agent?.name).toBe('Maestro');
    // Plus d'environnement libre.
    expect(
      (await req('POST', '/v1/workspaces/bind', { payload: { agentId: atlas } })).statusCode,
    ).toBe(409);
  });

  it('fichiers livrés : liste et téléchargement en pièce jointe, cloisonnés par entreprise', async () => {
    await ensureWorkspaces(db, ['ws-1']);
    await req('POST', '/v1/workspaces/team', { payload: {} });
    const atlas = await db.agent.findFirstOrThrow({ where: { orgId, name: 'Atlas' } });
    const { task } = await createTask(db, {
      orgId,
      kind: 'custom',
      agentId: atlas.id,
      mission: { title: 'Page d’accueil', instructions: 'Construis la page d’accueil du site.' },
      requester: { kind: 'user', id: DEV_ADMIN.id },
    });
    await saveTaskFile(db, {
      orgId,
      taskId: task.id,
      name: 'index.html',
      mime: 'text/html',
      bytes: Buffer.from('<h1>Bonjour</h1>'),
    });
    const list = (await req('GET', `/v1/tasks/${task.id}/files`)).json().data;
    expect(list).toMatchObject([{ name: 'index.html', size: 16 }]);
    const file = await req('GET', `/v1/tasks/${task.id}/files/${list[0].id}`);
    expect(file.statusCode).toBe(200);
    // Jamais interprété par le navigateur (contenu produit par un agent).
    expect(file.headers['content-type']).toBe('application/octet-stream');
    expect(file.headers['content-disposition']).toContain('attachment');
    expect(file.body).toBe('<h1>Bonjour</h1>');
    // Autre entreprise : rien.
    const other = await initLiveOrg(db, {
      name: 'Autre Société',
      adminUserIds: [DEV_ADMIN.id],
      monthlyBudgetUsd: 5,
    });
    const foreign = await app.inject({
      method: 'GET',
      url: `/v1/tasks/${task.id}/files/${list[0].id}`,
      remoteAddress: '127.0.0.1',
      headers: { 'x-org-id': other.orgId },
    });
    expect(foreign.statusCode).toBe(404);
  });
});
