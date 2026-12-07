import type { WorkspaceView } from '@company-os/db';
import { eurFromMicros } from './telegram-format';

/** Affichage de l'équipe d'agents Claude Code dans la messagerie (/equipe) : état, activité, coûts. */
const tokens = (n: number): string =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1).replace('.', ',')} M`
    : n >= 1000
      ? `${Math.round(n / 1000)} k`
      : String(n);

const duration = (ms: number): string => {
  const min = Math.round(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return min >= 60
    ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`
    : `${min} min`;
};

const ago = (iso: string | null, now: Date): string =>
  iso ? `il y a ${duration(now.getTime() - new Date(iso).getTime())}` : 'jamais vu';

export function workspaceStatusText(views: WorkspaceView[], now: Date): string {
  if (views.length === 0) {
    return [
      '🤖 ÉQUIPE CLAUDE CODE',
      '━━━━━━━━━━━━━━',
      'Les environnements de travail ne sont pas encore installés sur le serveur.',
      'Ils s’installent tout seuls à la prochaine mise à jour (dans les 10 minutes). Renvoie /equipe ensuite.',
    ].join('\n');
  }
  const lines: string[] = ['🤖 ÉQUIPE CLAUDE CODE', '━━━━━━━━━━━━━━'];
  for (const v of views) {
    if (!v.agent) {
      lines.push(
        `${v.online ? '⚪' : '🔴'} ${v.slot} — libre${v.online ? '' : ` · hors ligne (${ago(v.lastSeenAt, now)})`}`,
      );
      continue;
    }
    const dot = !v.online ? '🔴' : v.job?.status === 'running' ? '🟢' : '🟡';
    lines.push(`${dot} ${v.agent.name} — ${v.agent.title} (${v.slot})`);
    if (!v.online)
      lines.push(
        `   ⚠️ Hors ligne (${ago(v.lastSeenAt, now)}) : redémarrage automatique en cours.`,
      );
    if (v.agent.status !== 'active') lines.push('   ⏸ Agent en pause ou désactivé.');
    if (v.job) {
      const since = v.job.startedAt
        ? ` · depuis ${duration(now.getTime() - new Date(v.job.startedAt).getTime())}`
        : '';
      lines.push(
        v.job.status === 'running'
          ? `   ▶️ « ${v.job.title} »${since} · ${v.job.turns} étape(s)${v.job.attempt > 1 ? ` · reprise n°${v.job.attempt - 1}` : ''}`
          : `   ⏳ « ${v.job.title} » en file d’attente`,
      );
      if (v.job.lastStep) lines.push(`      ↳ ${v.job.lastStep}`);
    } else if (v.online) {
      lines.push('   💤 Disponible');
    }
    const s = v.stats;
    if (s.missions > 0) {
      lines.push(
        `   30 j : ${s.missions} mission(s) · ✅ ${s.succeeded} · ⚠️ ${s.failed}${s.avgDurationMs ? ` · ⏱ ${duration(s.avgDurationMs)}` : ''} · 💶 ${eurFromMicros(s.costMicros)}`,
      );
    }
  }
  const total = views.reduce(
    (a, v) => ({
      cost: a.cost + v.stats.costMicros,
      tok: a.tok + v.stats.inputTokens + v.stats.outputTokens,
      rec: a.rec + v.stats.recoveries,
      done: a.done + v.stats.succeeded,
      all: a.all + v.stats.missions,
    }),
    { cost: 0, tok: 0, rec: 0, done: 0, all: 0 },
  );
  if (total.all > 0) {
    lines.push(
      '',
      `Total 30 j : 💶 ${eurFromMicros(total.cost)} · ${tokens(total.tok)} tokens · réussite ${Math.round((100 * total.done) / total.all)} %${total.rec ? ` · ${total.rec} reprise(s) automatique(s)` : ''}`,
    );
  }
  lines.push('', '🟢 au travail · 🟡 disponible · 🔴 hors ligne · ⚪ libre');
  return lines.join('\n');
}
