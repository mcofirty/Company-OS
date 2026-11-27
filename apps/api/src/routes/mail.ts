import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  DomainError,
  deleteMailAccount,
  getMailAccount,
  saveMailAccount,
  type Db,
} from '@company-os/db';
import { sealSecret } from '@company-os/policies';
import { ToolError, type MailClient } from '@company-os/tools';
import { principalOf, requireRole } from '../auth';
import type { ConnectorSettings } from '../config';

const SaveSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(200),
    /** Mot de passe d'application Google : 16 lettres (espaces ignorés). */
    appPassword: z
      .string()
      .transform((v) => v.replace(/\s+/g, ''))
      .refine((v) => /^[a-zA-Z]{16}$/.test(v), 'Le mot de passe d’application fait 16 lettres'),
  })
  .strict();

/** Gmail de l'organisation (administrateur) : connexion vérifiée, secret chiffré, jamais renvoyé. */
export function registerMail(
  app: FastifyInstance,
  db: Db,
  cfg: ConnectorSettings,
  mail: MailClient,
): void {
  const meta = { schemaVersion: 1 };
  app.get('/v1/mail', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    return {
      data: await getMailAccount(db, p.orgId),
      meta: { ...meta, secretStorage: cfg.secretKey !== null },
    };
  });
  app.post('/v1/mail', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const body = SaveSchema.parse(req.body);
    if (!cfg.secretKey) {
      throw new DomainError(
        'CONFLICT',
        'CONNECTOR_SECRET_KEY absente : stockage chiffré indisponible',
      );
    }
    try {
      await mail.verify({ email: body.email, password: body.appPassword });
    } catch (e) {
      throw new DomainError(
        'VALIDATION_ERROR',
        e instanceof ToolError ? e.message : 'Connexion à Gmail impossible',
      );
    }
    const view = await saveMailAccount(db, {
      orgId: p.orgId,
      actorId: p.userId,
      email: body.email,
      passwordSealed: sealSecret(body.appPassword, cfg.secretKey),
    });
    return { data: view, meta };
  });
  app.delete('/v1/mail', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    await deleteMailAccount(db, p.orgId);
    return { data: await getMailAccount(db, p.orgId), meta };
  });
}
