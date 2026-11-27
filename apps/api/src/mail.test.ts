import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DEV_ADMIN, initLiveOrg } from '@company-os/db';
import { ToolError, type MailClient } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { buildApp } from './app';

const PASSWORD = 'abcd efgh ijkl mnop';
const fakeMail = {
  verify: async (a: { email: string; password: string }) => {
    if (a.password !== 'abcdefghijklmnop')
      throw new ToolError('AUTH_FAILED', false, 'Gmail a refusé la connexion');
  },
} as unknown as MailClient;

const db = testDb();
const { app } = await buildApp({
  db,
  corsOrigin: 'https://hq.example.com',
  auth: { allowDevPrincipal: true },
  connectors: { secretKey: Buffer.alloc(32, 8), allowPrivateNetwork: true },
  mailClient: fakeMail,
});
let orgId = '';
beforeEach(async () => {
  await resetAndSeed(db);
  ({ orgId } = await initLiveOrg(db, {
    name: 'Ma Société',
    adminUserIds: [DEV_ADMIN.id],
    monthlyBudgetUsd: 5,
  }));
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});
const post = (payload: object) =>
  app.inject({
    method: 'POST',
    url: '/v1/mail',
    remoteAddress: '127.0.0.1',
    headers: { 'x-org-id': orgId, 'idempotency-key': `k-${randomUUID()}` },
    payload,
  });

describe('réglages Gmail', () => {
  it('connexion vérifiée avant enregistrement ; secret chiffré et jamais renvoyé', async () => {
    const bad = await post({ email: 'moi@gmail.com', appPassword: 'zzzz zzzz zzzz zzzz' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toContain('refusé');
    const short = await post({ email: 'moi@gmail.com', appPassword: 'trop court' });
    expect(short.statusCode).toBe(400);
    const ok = await post({ email: 'Moi@Gmail.com', appPassword: PASSWORD });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ configured: true, email: 'moi@gmail.com' });
    expect(ok.body).not.toContain('abcdefgh');
    const row = await db.mailAccount.findUniqueOrThrow({ where: { orgId } });
    expect(row.passwordSealed).not.toContain('abcdefgh');
  });
});
