import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { ToolError } from './adapters';

/**
 * Accès à une boîte Gmail avec un mot de passe d'application : IMAP (imap.gmail.com) pour lire et
 * déposer des brouillons, SMTP (smtp.gmail.com) pour envoyer. Une connexion par appel, fermée
 * aussitôt ; le mot de passe n'est jamais journalisé.
 */
export interface MailAccount {
  email: string;
  password: string;
}
export interface MailSummary {
  uid: number;
  from: string;
  subject: string;
  date: string | null;
  unread: boolean;
}
export interface MailMessage extends MailSummary {
  to: string;
  messageId: string | null;
  text: string;
  truncated: boolean;
}
export interface OutgoingMail {
  to: string;
  subject: string;
  body: string;
  /** Réponse : identifiant du message d'origine (fil de discussion conservé). */
  inReplyTo?: string | null;
}
export interface MailClient {
  verify(a: MailAccount): Promise<void>;
  list(a: MailAccount, opts: { query: string; limit: number }): Promise<MailSummary[]>;
  read(a: MailAccount, uid: number): Promise<MailMessage>;
  draft(a: MailAccount, m: OutgoingMail): Promise<void>;
  send(a: MailAccount, m: OutgoingMail): Promise<{ messageId: string }>;
}

const MAX_TEXT = 8000;

const authError = (): ToolError =>
  new ToolError(
    'AUTH_FAILED',
    false,
    'Gmail a refusé la connexion : vérifie l’adresse et le mot de passe d’application',
  );

async function withImap<T>(a: MailAccount, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const c = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: a.email, pass: a.password },
    logger: false,
    socketTimeout: 30_000,
  });
  try {
    await c.connect();
  } catch (err) {
    const msg = String((err as { responseText?: string }).responseText ?? err);
    if (/auth|invalid credentials|login/i.test(msg)) throw authError();
    throw new ToolError('TOOL_UNAVAILABLE', true, 'Gmail injoignable pour le moment');
  }
  try {
    return await fn(c);
  } finally {
    await c.logout().catch(() => undefined);
  }
}

const fromOf = (e: { from?: { name?: string; address?: string }[] } | undefined): string => {
  const f = e?.from?.[0];
  return f ? (f.name ? `${f.name} <${f.address ?? ''}>` : (f.address ?? '')) : '';
};

export const gmailClient: MailClient = {
  async verify(a) {
    await withImap(a, async () => undefined);
  },

  async list(a, { query, limit }) {
    return withImap(a, async (c) => {
      const lock = await c.getMailboxLock('INBOX', { readOnly: true });
      try {
        const q = query.trim().toLowerCase();
        // « non lus » / « tout » / recherche Gmail (même syntaxe que la barre de recherche Gmail).
        const criteria =
          q === '' || q === 'tout' || q === 'all'
            ? { all: true }
            : /^(non lus?|unread)$/.test(q)
              ? { seen: false }
              : { gmraw: query.trim().slice(0, 200) };
        const uids = (await c.search(criteria, { uid: true })) || [];
        const pick = uids.slice(-Math.max(1, Math.min(limit, 20))).reverse();
        if (pick.length === 0) return [];
        const out: MailSummary[] = [];
        for await (const m of c.fetch(
          pick,
          { uid: true, envelope: true, flags: true },
          { uid: true },
        )) {
          out.push({
            uid: m.uid,
            from: fromOf(m.envelope),
            subject: m.envelope?.subject ?? '(sans objet)',
            date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null,
            unread: !m.flags?.has('\\Seen'),
          });
        }
        return out.sort((x, y) => y.uid - x.uid);
      } finally {
        lock.release();
      }
    });
  },

  async read(a, uid) {
    return withImap(a, async (c) => {
      // Lecture seule : l'email reste « non lu » dans Gmail.
      const lock = await c.getMailboxLock('INBOX', { readOnly: true });
      try {
        const m = await c.fetchOne(
          String(uid),
          { uid: true, source: true, flags: true },
          { uid: true },
        );
        if (!m || !m.source) throw new ToolError('NOT_FOUND', false, 'Email introuvable');
        const p = await simpleParser(m.source);
        const text = (p.text ?? '').trim();
        const to = Array.isArray(p.to) ? p.to.map((t) => t.text).join(', ') : (p.to?.text ?? '');
        return {
          uid,
          from: p.from?.text ?? '',
          to,
          subject: p.subject ?? '(sans objet)',
          date: p.date ? p.date.toISOString() : null,
          unread: !m.flags?.has('\\Seen'),
          messageId: p.messageId ?? null,
          text: text.slice(0, MAX_TEXT),
          truncated: text.length > MAX_TEXT,
        };
      } finally {
        lock.release();
      }
    });
  },

  async draft(a, m) {
    const raw = await new MailComposer({
      from: a.email,
      to: m.to,
      subject: m.subject,
      text: m.body,
      ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: m.inReplyTo } : {}),
    })
      .compile()
      .build();
    await withImap(a, async (c) => {
      const boxes = await c.list();
      const drafts = boxes.find((b) => b.specialUse === '\\Drafts')?.path ?? '[Gmail]/Drafts';
      await c.append(drafts, raw, ['\\Draft']);
    });
  },

  async send(a, m) {
    const t = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: a.email, pass: a.password },
    });
    try {
      const r = await t.sendMail({
        from: a.email,
        to: m.to,
        subject: m.subject,
        text: m.body,
        ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: m.inReplyTo } : {}),
      });
      return { messageId: r.messageId };
    } catch (err) {
      if (/auth|535|534/i.test(String(err))) throw authError();
      throw new ToolError('TOOL_UNAVAILABLE', false, 'Envoi refusé par Gmail');
    } finally {
      t.close();
    }
  },
};
