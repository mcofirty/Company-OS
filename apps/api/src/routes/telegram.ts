import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DomainError, getTelegram, saveTelegram, unlinkTelegram, type Db } from '@company-os/db';
import { openSecret, sealSecret } from '@company-os/policies';
import { principalOf, requireRole } from '../auth';
import type { ConnectorSettings } from '../config';
import type { TelegramBridge } from '@company-os/tools';

const SaveSchema = z
  .object({
    /** Jeton donné par @BotFather (123456:ABC…) — facultatif si déjà configuré. */
    token: z
      .string()
      .trim()
      .regex(/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/, 'Jeton de bot Telegram invalide')
      .optional(),
    agentId: z.string().min(1).max(80).nullable(),
    enabled: z.boolean(),
  })
  .strict();

/** Réglages du canal Telegram (administrateur) : jeton chiffré, jamais renvoyé. */
export function registerTelegram(
  app: FastifyInstance,
  db: Db,
  cfg: ConnectorSettings,
  bridge: TelegramBridge,
): void {
  const meta = { schemaVersion: 1 };
  app.get('/v1/telegram', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    return {
      data: await getTelegram(db, p.orgId),
      meta: { ...meta, secretStorage: cfg.secretKey !== null },
    };
  });
  app.post('/v1/telegram', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const body = SaveSchema.parse(req.body);
    if (!cfg.secretKey) {
      throw new DomainError(
        'CONFLICT',
        'CONNECTOR_SECRET_KEY absente : stockage chiffré indisponible',
      );
    }
    let botName: string | null | undefined;
    if (body.token) {
      // Vérifie le jeton auprès de Telegram avant de l'enregistrer.
      try {
        const me = (await bridge.call(body.token, 'getMe', {})) as { username?: string };
        botName = me.username ? `@${me.username}` : null;
      } catch {
        throw new DomainError(
          'VALIDATION_ERROR',
          'Jeton refusé par Telegram : vérifie-le dans @BotFather',
        );
      }
    }
    const view = await saveTelegram(db, {
      orgId: p.orgId,
      actorId: p.userId,
      ...(body.token ? { tokenSealed: sealSecret(body.token, cfg.secretKey), botName } : {}),
      agentId: body.agentId,
      enabled: body.enabled,
    });
    return { data: view, meta };
  });
  /** Délie la conversation (nouveau code) ou supprime le canal (`?all=1`). */
  app.delete('/v1/telegram', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const { all } = z.object({ all: z.enum(['0', '1']).optional() }).parse(req.query);
    await unlinkTelegram(db, p.orgId, all === '1');
    return { data: await getTelegram(db, p.orgId), meta };
  });
  app.post('/v1/telegram/test', async (req) => {
    const p = principalOf(req);
    requireRole(p, 'admin');
    const link = await db.telegramLink.findUnique({ where: { orgId: p.orgId } });
    if (!link?.chatId || !cfg.secretKey) {
      throw new DomainError('CONFLICT', 'Relie d’abord ta conversation (envoie le code au bot)');
    }
    try {
      await bridge.call(openSecret(link.tokenSealed, cfg.secretKey), 'sendMessage', {
        chat_id: link.chatId,
        text: '👋 Test du QG : le canal Telegram fonctionne.',
      });
    } catch {
      throw new DomainError('TOOL_UNAVAILABLE', 'Envoi impossible vers Telegram');
    }
    return { data: { sent: true }, meta };
  });
}
