import type { Db } from '../client';

/**
 * Boîte Gmail de l'organisation (mot de passe d'application Google). Le secret est chiffré par
 * l'appelant (API) et déchiffré par la passerelle d'outils le temps d'un appel.
 */
export interface MailAccountView {
  configured: boolean;
  email: string | null;
}

export async function getMailAccount(db: Db, orgId: string): Promise<MailAccountView> {
  const m = await db.mailAccount.findUnique({ where: { orgId } });
  return { configured: !!m, email: m?.email ?? null };
}

export async function saveMailAccount(
  db: Db,
  input: { orgId: string; actorId: string; email: string; passwordSealed: string },
): Promise<MailAccountView> {
  const data = {
    email: input.email.trim().toLowerCase(),
    passwordSealed: input.passwordSealed,
    updatedBy: `user:${input.actorId}`,
    updatedAt: new Date(),
  };
  await db.mailAccount.upsert({
    where: { orgId: input.orgId },
    create: { orgId: input.orgId, provider: 'gmail', ...data },
    update: data,
  });
  return getMailAccount(db, input.orgId);
}

export async function deleteMailAccount(db: Db, orgId: string): Promise<void> {
  await db.mailAccount.deleteMany({ where: { orgId } });
}

/** Identifiants chiffrés (passerelle d'outils uniquement). */
export function mailCredentials(db: Db, orgId: string) {
  return db.mailAccount.findUnique({
    where: { orgId },
    select: { email: true, passwordSealed: true },
  });
}
