import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  channelLinkForHook,
  deleteChannelLink,
  DomainError,
  enqueueChannelPayload,
  getChannelLink,
  saveChannelLink,
  type Db,
  type MetaChannel,
} from '@company-os/db';
import { openSecret, sealSecret } from '@company-os/policies';
import { GRAPH, verifyMetaSignature, type MetaConfig } from '@company-os/tools';
import { principalOf, requireRole } from '../auth';
import type { ConnectorSettings } from '../config';

const ChannelParam = z.object({ channel: z.enum(['whatsapp', 'messenger']) });
const SaveSchema = z
  .object({
    /** WhatsApp : identifiant du numéro (Phone number ID) ; Messenger : identifiant de la page. */
    accountId: z
      .string()
      .trim()
      .regex(/^\d{5,25}$/, 'Identifiant numérique attendu'),
    accessToken: z.string().trim().min(20).max(1000).optional(),
    appSecret: z
      .string()
      .trim()
      .regex(/^[a-f0-9]{32}$/i, 'Clé secrète de l’application : 32 caractères hexadécimaux')
      .optional(),
    agentId: z.string().min(1).max(80).nullable(),
    enabled: z.boolean(),
  })
  .strict();

/**
 * WhatsApp et Messenger (API Meta) : réglages (administrateur ; jetons chiffrés, jamais renvoyés)
 * et webhooks publics (vérification Meta, signature HMAC du corps brut). Les messages reçus sont
 * seulement stockés ; le worker (seul à disposer du modèle) les traite.
 */
export function registerChannels(
  app: FastifyInstance,
  db: Db,
  cfg: ConnectorSettings,
  graphFetch: typeof fetch = fetch,
): void {
  const meta = { schemaVersion: 1 };
  const hookPath = (orgId: string, channel: MetaChannel): string =>
    `/hooks/meta/${channel}/${orgId}`;

  app.get('/v1/channels/:channel', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const { channel } = ChannelParam.parse(req.params);
    return {
      data: await getChannelLink(db, p.orgId, channel),
      meta: { ...meta, webhookPath: hookPath(p.orgId, channel), secretStorage: !!cfg.secretKey },
    };
  });

  app.post('/v1/channels/:channel', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const { channel } = ChannelParam.parse(req.params);
    const body = SaveSchema.parse(req.body);
    if (!cfg.secretKey) {
      throw new DomainError(
        'CONFLICT',
        'CONNECTOR_SECRET_KEY absente : stockage chiffré indisponible',
      );
    }
    const prev = await channelLinkForHook(db, p.orgId, channel);
    if (!prev && (!body.accessToken || !body.appSecret)) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'Jeton d’accès et clé secrète de l’application requis',
      );
    }
    const prevConf = prev
      ? (JSON.parse(openSecret(prev.configSealed, cfg.secretKey)) as MetaConfig)
      : null;
    const conf: MetaConfig = {
      accessToken: body.accessToken ?? prevConf!.accessToken,
      appSecret: body.appSecret ?? prevConf!.appSecret,
    };
    // Vérification auprès de Meta : le jeton donne bien accès à ce numéro / cette page.
    const res = await graphFetch(
      `${GRAPH}/${channel === 'whatsapp' ? `${body.accountId}?fields=display_phone_number` : 'me?fields=id,name'}`,
      {
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${conf.accessToken}` },
      },
    ).catch(() => null);
    const info = res ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : {};
    if (!res || !res.ok) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'Meta refuse ce jeton pour ce numéro ou cette page : vérifie l’identifiant et le jeton.',
      );
    }
    if (channel === 'messenger' && String(info['id'] ?? '') !== body.accountId) {
      throw new DomainError('VALIDATION_ERROR', 'Ce jeton appartient à une autre page Facebook.');
    }
    const changed = body.accessToken !== undefined || body.appSecret !== undefined;
    const view = await saveChannelLink(db, {
      orgId: p.orgId,
      channel,
      actorId: p.userId,
      accountId: body.accountId,
      configSealed: changed || !prev ? sealSecret(JSON.stringify(conf), cfg.secretKey) : null,
      agentId: body.agentId,
      enabled: body.enabled,
    });
    return { data: view, meta: { ...meta, webhookPath: hookPath(p.orgId, channel) } };
  });

  app.delete('/v1/channels/:channel', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const { channel } = ChannelParam.parse(req.params);
    await deleteChannelLink(db, p.orgId, channel);
    return { data: null, meta };
  });

  /* ---------- webhooks publics (Meta) ---------- */
  const HookParams = z.object({
    channel: z.enum(['whatsapp', 'messenger']),
    orgId: z.string().uuid(),
  });

  void app.register(async (hooks) => {
    // Corps brut : la signature porte sur les octets exacts envoyés par Meta.
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) =>
      done(null, body),
    );

    hooks.get('/hooks/meta/:channel/:orgId', async (req, reply) => {
      const parsed = HookParams.safeParse(req.params);
      const q = req.query as Record<string, string | undefined>;
      if (!parsed.success) return reply.status(404).send('');
      const link = await channelLinkForHook(db, parsed.data.orgId, parsed.data.channel);
      if (
        link &&
        q['hub.mode'] === 'subscribe' &&
        typeof q['hub.verify_token'] === 'string' &&
        q['hub.verify_token'] === link.verifyToken
      ) {
        return reply.type('text/plain').send(String(q['hub.challenge'] ?? ''));
      }
      return reply.status(403).send('');
    });

    hooks.post('/hooks/meta/:channel/:orgId', async (req, reply) => {
      const parsed = HookParams.safeParse(req.params);
      if (!parsed.success || !cfg.secretKey) return reply.status(404).send('');
      const link = await channelLinkForHook(db, parsed.data.orgId, parsed.data.channel);
      if (!link || !link.enabled) return reply.status(404).send('');
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const conf = JSON.parse(openSecret(link.configSealed, cfg.secretKey)) as MetaConfig;
      const sig = req.headers['x-hub-signature-256'];
      if (!verifyMetaSignature(raw, typeof sig === 'string' ? sig : undefined, conf.appSecret)) {
        return reply.status(401).send('');
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return reply.status(400).send('');
      }
      await enqueueChannelPayload(db, {
        orgId: link.orgId,
        channel: parsed.data.channel,
        payload,
      });
      // Réponse immédiate : Meta renvoie le webhook sinon.
      return reply.status(200).send('EVENT_RECEIVED');
    });
  });
}
