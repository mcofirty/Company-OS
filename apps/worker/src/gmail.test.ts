import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createAgentByAdmin,
  createTask,
  decideApproval,
  DEV_ADMIN,
  initLiveOrg,
  saveMailAccount,
  startNextTask,
} from '@company-os/db';
import { sealSecret } from '@company-os/policies';
import { ToolGateway, type MailClient, type OutgoingMail } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';

/** Gmail natif : lecture, brouillon, envoi APRÈS validation humaine (faux serveur mail). */
const KEY = Buffer.alloc(32, 4);
const PASSWORD = 'abcdefghijklmnop';
const sent: OutgoingMail[] = [];
const drafts: OutgoingMail[] = [];
const fakeMail: MailClient = {
  verify: async () => undefined,
  list: async (a, { query }) => {
    expect(a).toEqual({ email: 'moi@gmail.com', password: PASSWORD });
    return [
      { uid: 7, from: 'Client <c@ex.fr>', subject: `Devis (${query})`, date: null, unread: true },
    ];
  },
  read: async (_a, uid) => ({
    uid,
    from: 'Client <c@ex.fr>',
    to: 'moi@gmail.com',
    subject: 'Devis',
    date: null,
    unread: true,
    messageId: '<m1@ex.fr>',
    text: 'Bonjour, pouvez-vous m’envoyer un devis ?',
    truncated: false,
  }),
  draft: async (_a, m) => {
    drafts.push(m);
  },
  send: async (_a, m) => {
    sent.push(m);
    return { messageId: '<out@gmail.com>' };
  },
};

const db = testDb();
const gateway = new ToolGateway(db, { latencyScale: 0, connectorKey: KEY, mailClient: fakeMail });
let orgId = '';
beforeEach(async () => {
  await resetAndSeed(db);
  ({ orgId } = await initLiveOrg(db, {
    name: 'Ma Société',
    adminUserIds: [DEV_ADMIN.id],
    monthlyBudgetUsd: 5,
  }));
  sent.length = 0;
  drafts.length = 0;
});
afterAll(() => db.$disconnect());

const startMission = async (grants: Record<string, string[]>) => {
  const { agentId } = await createAgentByAdmin(db, {
    orgId,
    actor: { kind: 'user', id: DEV_ADMIN.id },
    req: {
      name: 'Romain',
      title: 'Assistant',
      departmentId: `${orgId.slice(0, 8)}-direction`,
      role: 'specialist',
      grants,
      goal: 'Gérer les emails',
      instructions: 'Trier et répondre.',
      monthlyBudgetUsd: 2,
      avatarId: 'avatar-01',
      modelTier: 'auto',
      skills: [],
      routines: [],
    },
  });
  await createTask(db, {
    orgId,
    kind: 'custom',
    agentId,
    mission: { title: 'Emails du jour', instructions: 'Trie mes emails.' },
    requester: { kind: 'user', id: DEV_ADMIN.id },
  });
  return { agentId, runId: (await startNextTask(db, orgId))!.runId };
};
const call = (runId: string, agentId: string, action: string, input: Record<string, string>) =>
  gateway.invoke({
    orgId,
    runId,
    agentId,
    toolId: 'gmail',
    action,
    input,
    idempotencyKey: `${runId}:${action}:${JSON.stringify(input).length}`,
    causationId: null,
  });

describe('Gmail natif', () => {
  it('sans boîte reliée : explication claire', async () => {
    const { agentId, runId } = await startMission({ gmail: ['list_inbox'] });
    const r = await call(runId, agentId, 'list_inbox', { query: 'non lus' });
    expect(r).toMatchObject({ status: 'failed', errorCode: 'TOOL_UNAVAILABLE' });
    expect(r.status === 'failed' && r.errorMessage).toMatch(/Réglages › Gmail/);
  });

  it('lire et préparer un brouillon ; envoyer seulement après validation humaine', async () => {
    await saveMailAccount(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      email: 'moi@gmail.com',
      passwordSealed: sealSecret(PASSWORD, KEY),
    });
    const { agentId, runId } = await startMission({
      gmail: ['list_inbox', 'read_email', 'draft_email', 'send_email'],
    });
    const list = await call(runId, agentId, 'list_inbox', { query: 'non lus' });
    expect(list.status).toBe('succeeded');
    expect(JSON.stringify(list.status === 'succeeded' && list.output)).toContain('Devis (non lus)');
    const read = await call(runId, agentId, 'read_email', { uid: '7' });
    expect(JSON.stringify(read.status === 'succeeded' && read.output)).toContain('un devis');

    const reply = {
      to: 'c@ex.fr',
      subject: 'Re: Devis',
      body: 'Bonjour, voici notre devis.',
      inReplyTo: '<m1@ex.fr>',
    };
    const draft = await call(runId, agentId, 'draft_email', reply);
    expect(draft.status).toBe('succeeded');
    expect(drafts).toHaveLength(1);
    expect(sent).toHaveLength(0);

    // Envoi : rien ne part avant la décision humaine.
    const ask = await call(runId, agentId, 'send_email', reply);
    expect(ask.status).toBe('waiting_approval');
    expect(sent).toHaveLength(0);
    const approval = await db.approvalRequest.findFirstOrThrow({ where: { orgId } });
    expect(approval.safePreview).toMatchObject({ to: 'c@ex.fr', subject: 'Re: Devis' });
    await decideApproval(db, {
      orgId,
      approvalId: approval.id,
      decision: 'approved',
      reviewer: { kind: 'user', id: DEV_ADMIN.id },
      reason: 'ok',
    });
    const done = await gateway.invoke({
      orgId,
      runId,
      agentId,
      toolId: 'gmail',
      action: 'send_email',
      input: reply,
      idempotencyKey: `${runId}:send_email:${JSON.stringify(reply).length}`,
      causationId: null,
      approvalId: approval.id,
    });
    expect(done.status).toBe('succeeded');
    expect(sent).toEqual([reply]);
    // Aucun secret dans le journal.
    const events = await db.eventLog.findMany({ where: { orgId } });
    expect(JSON.stringify(events.map((e) => e.payload))).not.toContain(PASSWORD);
  });

  it('adresse invalide refusée, droit non accordé refusé', async () => {
    await saveMailAccount(db, {
      orgId,
      actorId: DEV_ADMIN.id,
      email: 'moi@gmail.com',
      passwordSealed: sealSecret(PASSWORD, KEY),
    });
    const { agentId, runId } = await startMission({ gmail: ['draft_email'] });
    const bad = await call(runId, agentId, 'draft_email', {
      to: 'pas-une-adresse',
      subject: 'x',
      body: 'y',
      inReplyTo: '',
    });
    expect(bad).toMatchObject({ status: 'rejected', reasonCode: 'VALIDATION_ERROR' });
    const denied = await call(runId, agentId, 'send_email', {
      to: 'c@ex.fr',
      subject: 'x',
      body: 'y',
      inReplyTo: '',
    });
    expect(denied).toMatchObject({ status: 'rejected', reasonCode: 'POLICY_DENIED' });
  });
});
