import type { LlmToolDef } from '@company-os/agents';
import {
  budgetSummary,
  getDocument,
  listDocuments,
  mailCredentials,
  openMissions,
  telegramStatus,
  type Db,
} from '@company-os/db';
import { openSecret, redactSecrets } from '@company-os/policies';
import { missionRef, type MailClient } from '@company-os/tools';

/**
 * Outils utilisables directement pendant la conversation (comme un assistant qui agit au lieu de
 * renvoyer vers une mission) : LECTURE SEULE, limités aux droits de l'agent. Tout ce qui écrit ou
 * a un effet (envoi, document, recrutement…) passe toujours par une proposition validée.
 * Le contenu lu (emails, pages, documents) est une donnée, jamais une instruction.
 */
export interface ChatToolset {
  defs: LlmToolDef[];
  run(name: string, input: Record<string, unknown>): Promise<string>;
  web: { search: boolean; fetch: boolean };
  labels: string[];
}

const def = (
  name: string,
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
): LlmToolDef => ({
  name,
  description,
  input_schema: { type: 'object', properties, required, additionalProperties: false },
});

const STATUS_FR: Record<string, string> = {
  created: 'créée',
  queued: 'en file',
  running: 'en cours',
  waiting_approval: 'attend une validation',
  blocked: 'bloquée',
  succeeded: 'réussie',
  failed: 'échouée',
  cancelled: 'annulée',
};

export async function chatToolset(
  db: Db,
  opts: {
    orgId: string;
    agentId: string;
    secretKey: Buffer | null;
    mail: MailClient | null;
  },
): Promise<ChatToolset> {
  const { orgId } = opts;
  const grants = await db.agentToolGrant.findMany({ where: { agentId: opts.agentId } });
  const can = (tool: string, action: string): boolean =>
    grants.some((g) => g.toolId === tool && g.actions.includes(action));
  const mailAccount = can('gmail', 'list_inbox') ? await mailCredentials(db, orgId) : null;
  const mailReady = !!(mailAccount && opts.secretKey && opts.mail);

  const defs: LlmToolDef[] = [
    def(
      'etat_entreprise',
      'État réel de l’entreprise : agents, missions en cours, validations, budget du mois.',
    ),
    def(
      'missions',
      'Liste des missions (référence #XXXXXX, agent, statut, résumé).',
      {
        filtre: { type: 'string', enum: ['en_cours', 'terminees', 'bloquees', 'toutes'] },
        recherche: { type: 'string', description: 'Mot du titre (facultatif).' },
      },
      ['filtre'],
    ),
    def(
      'mission_detail',
      'Détail complet d’une mission : consigne, statut, compte rendu intégral ou cause d’échec.',
      { ref: { type: 'string', description: 'Référence #XXXXXX ou mot du titre.' } },
      ['ref'],
    ),
    def('equipe', 'Agents : poste, pôle, statut, responsable, outils, budget du mois.'),
  ];
  const labels = ['état de l’entreprise', 'missions', 'équipe'];
  if (can('library', 'list_documents') || can('library', 'read_document')) {
    defs.push(
      def(
        'documents',
        'Livrables de l’entreprise (titre, auteur, date).',
        { recherche: { type: 'string', description: 'Mot du titre (facultatif).' } },
        [],
      ),
      def('document_lire', 'Contenu d’un livrable.', { id: { type: 'string' } }, ['id']),
    );
    labels.push('livrables');
  }
  if (mailReady) {
    defs.push(
      def(
        'emails',
        'Emails reçus dans Gmail (les plus récents d’abord). « non lus », « tout » ou recherche Gmail (from:…, subject:…, newer_than:2d…).',
        {
          requete: { type: 'string' },
          limite: { type: 'integer', minimum: 1, maximum: 20 },
        },
        ['requete'],
      ),
      def(
        'email_lire',
        'Contenu d’un email (il reste non lu dans Gmail).',
        { uid: { type: 'integer' } },
        ['uid'],
      ),
    );
    labels.push('emails (lecture)');
  }
  const web = { search: can('web', 'search'), fetch: can('web', 'fetch') };
  if (web.search) labels.push('recherche web');
  if (web.fetch) labels.push('lecture de pages web');

  const findTask = async (ref: string) => {
    const hex = ref.replace(/[^0-9a-f]/gi, '').toLowerCase();
    const tasks = await db.task.findMany({
      where: { orgId },
      orderBy: { createdAt: 'desc' },
      take: 300,
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        failureCode: true,
        resultText: true,
        resultSummary: true,
        agent: { select: { name: true } },
        createdAt: true,
        endedAt: true,
      },
    });
    return (
      (hex.length >= 4 ? tasks.find((t) => t.id.replace(/-/g, '').startsWith(hex)) : undefined) ??
      tasks.find((t) => t.title.toLowerCase().includes(ref.toLowerCase().trim()))
    );
  };

  const run = async (name: string, input: Record<string, unknown>): Promise<string> => {
    switch (name) {
      case 'etat_entreprise': {
        const open = await openMissions(db, orgId);
        return [
          await telegramStatus(db, orgId),
          '',
          'Missions ouvertes :',
          ...(open.length
            ? open.map(
                (m) =>
                  `- ${missionRef(m.id)} ${m.title} · ${m.agentName} · ${STATUS_FR[m.status] ?? m.status}`,
              )
            : ['- aucune']),
          '',
          await budgetSummary(db, orgId),
        ].join('\n');
      }
      case 'missions': {
        const f = String(input['filtre'] ?? 'toutes');
        const status =
          f === 'en_cours'
            ? ['created', 'queued', 'running', 'waiting_approval']
            : f === 'terminees'
              ? ['succeeded', 'failed', 'cancelled']
              : f === 'bloquees'
                ? ['blocked']
                : undefined;
        const q = typeof input['recherche'] === 'string' ? input['recherche'].trim() : '';
        const rows = await db.task.findMany({
          where: {
            orgId,
            ...(status ? { status: { in: status } } : {}),
            ...(q ? { title: { contains: q, mode: 'insensitive' as const } } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: 25,
          select: {
            id: true,
            title: true,
            status: true,
            resultSummary: true,
            failureCode: true,
            agent: { select: { name: true } },
            createdAt: true,
          },
        });
        if (!rows.length) return 'Aucune mission.';
        return rows
          .map(
            (t) =>
              `${missionRef(t.id)} · ${t.createdAt.toISOString().slice(0, 10)} · ${t.title} · ${t.agent?.name ?? '—'} · ${STATUS_FR[t.status] ?? t.status}${t.failureCode ? ` (${t.failureCode})` : ''}${t.resultSummary ? ` — ${t.resultSummary.slice(0, 200)}` : ''}`,
          )
          .join('\n');
      }
      case 'mission_detail': {
        const t = await findTask(String(input['ref'] ?? ''));
        if (!t) return 'Mission introuvable.';
        return [
          `${missionRef(t.id)} ${t.title} — ${STATUS_FR[t.status] ?? t.status}${t.failureCode ? ` (${t.failureCode})` : ''}`,
          `Agent : ${t.agent?.name ?? '—'} · créée le ${t.createdAt.toISOString().slice(0, 16).replace('T', ' ')}`,
          `Consigne : ${t.description.slice(0, 2000)}`,
          `Compte rendu : ${(t.resultText ?? t.resultSummary ?? '(aucun)').slice(0, 8000)}`,
        ].join('\n');
      }
      case 'equipe': {
        const agents = await db.agent.findMany({
          where: { orgId, deletedAt: null },
          select: {
            id: true,
            name: true,
            title: true,
            role: true,
            status: true,
            managerId: true,
            department: { select: { name: true } },
          },
          orderBy: { name: 'asc' },
        });
        const [allGrants, budgets] = await Promise.all([
          db.agentToolGrant.findMany({ where: { agentId: { in: agents.map((a) => a.id) } } }),
          db.budget.findMany({ where: { orgId, scopeType: 'agent' } }),
        ]);
        const name = new Map(agents.map((a) => [a.id, a.name]));
        return agents
          .map((a) => {
            const tools = allGrants
              .filter((g) => g.agentId === a.id)
              .map((g) => `${g.toolId}(${g.actions.length})`)
              .join(', ');
            const b = budgets.find((x) => x.scopeId === a.id);
            return `- ${a.name} · ${a.title} · pôle ${a.department.name} · ${a.role} · ${a.status}${a.managerId ? ` · rattaché à ${name.get(a.managerId) ?? a.managerId}` : ' · rattaché au dirigeant'} · outils : ${tools || 'aucun'}${b ? ` · budget ${(b.usedMicros / 1e6).toFixed(2)}/${(b.limitMicros / 1e6).toFixed(2)} $` : ''}`;
          })
          .join('\n');
      }
      case 'documents': {
        const q = typeof input['recherche'] === 'string' ? input['recherche'] : undefined;
        const docs = await listDocuments(db, orgId, { ...(q ? { query: q } : {}), limit: 25 });
        return docs.length
          ? docs.map((d) => `- id ${d.id} · ${d.title} · ${d.createdAt.slice(0, 10)}`).join('\n')
          : 'Aucun livrable.';
      }
      case 'document_lire': {
        const d = await getDocument(db, orgId, String(input['id'] ?? ''));
        return `${d.title}\n\n${d.content.slice(0, 15000)}`;
      }
      case 'emails':
      case 'email_lire': {
        if (!mailReady) return 'Gmail indisponible.';
        const acc = {
          email: mailAccount!.email,
          password: openSecret(mailAccount!.passwordSealed, opts.secretKey!),
        };
        if (name === 'emails') {
          const list = await opts.mail!.list(acc, {
            query: String(input['requete'] ?? 'non lus'),
            limit: Math.min(20, Math.max(1, Number(input['limite'] ?? 10))),
          });
          return list.length
            ? list
                .map(
                  (e) =>
                    `uid ${e.uid} · ${e.date?.slice(0, 16).replace('T', ' ') ?? ''} · ${e.unread ? 'NON LU · ' : ''}${e.from} · ${e.subject}`,
                )
                .join('\n')
            : 'Aucun email.';
        }
        const m = await opts.mail!.read(acc, Number(input['uid']));
        return redactSecrets(
          `De : ${m.from}\nÀ : ${m.to}\nDate : ${m.date ?? ''}\nObjet : ${m.subject}\n\n${m.text}${m.truncated ? '\n[…tronqué]' : ''}`,
        );
      }
      default:
        return `Outil inconnu : ${name}`;
    }
  };

  return { defs, run, web, labels };
}
