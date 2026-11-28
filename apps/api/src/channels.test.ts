import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAgentByAdmin, DEV_ADMIN, initLiveOrg } from '@company-os/db';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { buildApp } from './app';

/** WhatsApp / Messenger : réglages vérifiés auprès de Meta, webhooks signés stockés pour le worker. */
const SECRET = 'a'.repeat(32);
const TOKEN = 'EAAG' + 'x'.repeat(60);
const graphCalls: string[] = [];
const fakeGraph = (async (url: string | URL, init?: RequestInit) => {
  graphCalls.push(String(url));
  const auth = new Headers(init?.headers).get('authorization');
  if (auth !== `Bearer ${TOKEN}`)
    return Response.json({ error: { message: 'bad' } }, { status: 401 });
  if (String(url).includes('/me?')) return Response.json({ id: '1234567890', name: 'Ma Page' });
  return Response.json({ display_phone_number: '+33 6 00 00 00 00' });
}) as typeof fetch;

const db = testDb();
const { app } = await buildApp({
  db,
  corsOrigin: 'https://hq.example.com',
  auth: { allowDevPrincipal: true },
  connectors: { secretKey: Buffer.alloc(32, 8), allowPrivateNetwork: true },
  metaFetch: fakeGraph,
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
  graphCalls.length = 0;
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});
const api = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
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

describe('WhatsApp / Messenger', () => {
  it('réglages : jeton vérifié auprès de Meta, secrets jamais renvoyés', async () => {
    const bad = await api('POST', '/v1/channels/whatsapp', {
      accountId: '1098765432',
      accessToken: 'EAAG' + 'y'.repeat(60),
      appSecret: SECRET,
      agentId,
      enabled: true,
    });
    expect(bad.statusCode).toBe(400);
    const ok = await api('POST', '/v1/channels/whatsapp', {
      accountId: '1098765432',
      accessToken: TOKEN,
      appSecret: SECRET,
      agentId,
      enabled: true,
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body.data).toMatchObject({ channel: 'whatsapp', linked: false, agentId });
    expect(body.meta.webhookPath).toBe(`/hooks/meta/whatsapp/${orgId}`);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(JSON.stringify(body)).not.toContain(SECRET);
    // Changer l'agent sans redonner les secrets.
    const again = await api('POST', '/v1/channels/whatsapp', {
      accountId: '1098765432',
      agentId: null,
      enabled: true,
    });
    expect(again.json()).toMatchObject({ data: { agentId: null } });
    // Messenger : le jeton doit appartenir à la page indiquée.
    const wrong = await api('POST', '/v1/channels/messenger', {
      accountId: '999999',
      accessToken: TOKEN,
      appSecret: SECRET,
      agentId,
      enabled: true,
    });
    expect(wrong.statusCode).toBe(400);
    const page = await api('POST', '/v1/channels/messenger', {
      accountId: '1234567890',
      accessToken: TOKEN,
      appSecret: SECRET,
      agentId,
      enabled: true,
    });
    expect(page.statusCode).toBe(200);
  });

  it('webhook : vérification Meta, signature obligatoire, message mis en file', async () => {
    const saved = (
      await api('POST', '/v1/channels/whatsapp', {
        accountId: '1098765432',
        accessToken: TOKEN,
        appSecret: SECRET,
        agentId,
        enabled: true,
      })
    ).json().data;
    const path = `/hooks/meta/whatsapp/${orgId}`;
    const verify = await app.inject({
      method: 'GET',
      url: `${path}?hub.mode=subscribe&hub.verify_token=${saved.verifyToken}&hub.challenge=42abc`,
    });
    expect(verify.statusCode).toBe(200);
    expect(verify.body).toBe('42abc');
    const refused = await app.inject({
      method: 'GET',
      url: `${path}?hub.mode=subscribe&hub.verify_token=faux&hub.challenge=1`,
    });
    expect(refused.statusCode).toBe(403);

    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const unsigned = await app.inject({
      method: 'POST',
      url: path,
      headers: { 'content-type': 'application/json' },
      payload,
    });
    expect(unsigned.statusCode).toBe(401);
    const sig = `sha256=${createHmac('sha256', SECRET).update(payload).digest('hex')}`;
    const signed = await app.inject({
      method: 'POST',
      url: path,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
      payload,
    });
    expect(signed.statusCode).toBe(200);
    expect(await db.channelInbox.count({ where: { orgId, channel: 'whatsapp' } })).toBe(1);
  });
});
