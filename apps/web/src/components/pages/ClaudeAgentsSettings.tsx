'use client';

import { useEffect, useState } from 'react';
import type { WorldSnapshot } from '@company-os/contracts';
import { api, apiPost, ApiFailure } from '../../lib/api';

interface WorkspaceView {
  slot: string;
  online: boolean;
  lastSeenAt: string | null;
  agent: { id: string; name: string; title: string; status: string } | null;
  job: {
    taskId: string;
    title: string;
    status: string;
    startedAt: string | null;
    turns: number;
    lastStep: string | null;
    attempt: number;
  } | null;
  stats: {
    missions: number;
    succeeded: number;
    failed: number;
    avgDurationMs: number | null;
    costMicros: number;
    inputTokens: number;
    outputTokens: number;
    recoveries: number;
  };
}
const errText = (e: unknown) => (e instanceof ApiFailure ? e.message : 'Erreur inattendue');
const usd = (micros: number): string =>
  `${(micros / 1_000_000).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
const minutes = (ms: number | null): string =>
  ms === null
    ? '—'
    : ms < 60_000
      ? `${Math.max(1, Math.round(ms / 1000))} s`
      : `${Math.round(ms / 60_000)} min`;
const tokens = (n: number): string =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)} M`
    : n >= 1000
      ? `${Math.round(n / 1000)} k`
      : String(n);

/**
 * Agents Claude Code : chaque agent travaille dans son propre environnement isolé sur le serveur
 * (terminal, fichiers, mémoire). État en direct, coûts sur 30 jours, attribution des
 * environnements et mise en place de l'équipe. Tout se pilote aussi depuis Telegram (/equipe).
 */
export function ClaudeAgentsSettings({
  world,
  canManage,
  toast,
}: {
  world: WorldSnapshot;
  canManage: boolean;
  toast: (t: { text: string; tone: 'success' | 'danger' }) => void;
}) {
  const [rows, setRows] = useState<WorkspaceView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<string[] | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});
  const load = (): void => {
    api<WorkspaceView[]>('/v1/workspaces')
      .then((r) => setRows(r.data))
      .catch((e: unknown) => setError(errText(e)));
  };
  useEffect(() => {
    load();
    const t = window.setInterval(load, 10_000);
    return () => window.clearInterval(t);
  }, []);

  const bound = new Set((rows ?? []).map((r) => r.agent?.id).filter(Boolean));
  const candidates = world.agents.filter((a) => a.status === 'active' && !bound.has(a.id));
  const free = (rows ?? []).filter((r) => !r.agent).length;
  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const preview = (): Promise<void> =>
    run(async () => {
      const r = await api<{ lines: string[] }>('/v1/workspaces/team-plan');
      setPlan(r.data.lines);
    });
  const setup = (): Promise<void> =>
    run(async () => {
      const r = await apiPost<{ report: string[]; workspaces: WorkspaceView[] }>(
        '/v1/workspaces/team',
        {},
      );
      setRows(r.data.workspaces);
      setPlan(null);
      toast({ text: 'Équipe Claude Code en place', tone: 'success' });
    });
  const bind = (slot: string): Promise<void> =>
    run(async () => {
      const agentId = pick[slot] ?? candidates[0]?.id;
      if (!agentId) return;
      const r = await apiPost<WorkspaceView[]>('/v1/workspaces/bind', { agentId });
      setRows(r.data);
    });
  const unbind = (agentId: string, name: string): Promise<void> =>
    run(async () => {
      if (
        !window.confirm(
          `Retirer l’environnement Claude Code de ${name} ? Ses fichiers restent sur le serveur.`,
        )
      )
        return;
      const r = await apiPost<WorkspaceView[]>('/v1/workspaces/unbind', { agentId });
      setRows(r.data);
    });

  const total = (rows ?? []).reduce(
    (a, r) => ({
      cost: a.cost + r.stats.costMicros,
      tok: a.tok + r.stats.inputTokens + r.stats.outputTokens,
      done: a.done + r.stats.succeeded,
      all: a.all + r.stats.missions,
      rec: a.rec + r.stats.recoveries,
    }),
    { cost: 0, tok: 0, done: 0, all: 0, rec: 0 },
  );

  return (
    <div className="settings-card" data-testid="claude-agents-settings">
      <h3>Agents Claude Code</h3>
      <p className="muted small">
        Chaque agent Claude Code travaille dans son propre environnement isolé sur ton serveur :
        terminal, fichiers, mémoire, conservés après un redémarrage. Les commandes sensibles
        (publier, déployer, envoyer des données) te sont toujours demandées avant. Depuis Telegram :{' '}
        <code>/equipe</code>.
      </p>
      {error && <p className="form-error">{error}</p>}
      {rows === null && !error && <p className="muted">Chargement…</p>}
      {rows?.length === 0 && (
        <p className="muted" data-testid="claude-agents-empty">
          Les environnements ne sont pas encore installés sur le serveur. Ils s’installent tout
          seuls à la prochaine mise à jour, puis apparaissent ici.
        </p>
      )}
      {rows && rows.length > 0 && (
        <>
          <table className="data-table" data-testid="claude-agents-table">
            <thead>
              <tr>
                <th>Environnement</th>
                <th>Agent</th>
                <th>Activité</th>
                <th>30 jours</th>
                {canManage && <th />}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.slot}>
                  <td>
                    <span
                      className={`chip ${r.online ? 'ok' : 'bad'}`}
                      title={
                        r.lastSeenAt
                          ? `Dernier signe : ${new Date(r.lastSeenAt).toLocaleString('fr-FR')}`
                          : 'Jamais vu'
                      }
                    >
                      {r.online ? 'En ligne' : 'Hors ligne'}
                    </span>{' '}
                    {r.slot}
                  </td>
                  <td>
                    {r.agent ? (
                      <>
                        <strong>{r.agent.name}</strong>
                        <br />
                        <span className="muted small">{r.agent.title}</span>
                      </>
                    ) : (
                      <span className="muted">Libre</span>
                    )}
                  </td>
                  <td>
                    {r.job ? (
                      <>
                        {r.job.status === 'running' ? 'Au travail' : 'En file'} · {r.job.title}
                        <br />
                        <span className="muted small">
                          {r.job.turns} étape(s)
                          {r.job.attempt > 1 ? ` · reprise n°${r.job.attempt - 1}` : ''}
                          {r.job.lastStep ? ` · ${r.job.lastStep}` : ''}
                        </span>
                      </>
                    ) : r.agent ? (
                      <span className="muted">Disponible</span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    {r.stats.missions > 0 ? (
                      <>
                        {r.stats.succeeded}/{r.stats.missions} réussie(s) ·{' '}
                        {usd(r.stats.costMicros)}
                        <br />
                        <span className="muted small">
                          {minutes(r.stats.avgDurationMs)} en moyenne ·{' '}
                          {tokens(r.stats.inputTokens + r.stats.outputTokens)} tokens
                        </span>
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  {canManage && (
                    <td>
                      {r.agent ? (
                        <button
                          className="btn small-btn ghost"
                          disabled={busy || !!r.job}
                          onClick={() => void unbind(r.agent!.id, r.agent!.name)}
                        >
                          Retirer
                        </button>
                      ) : candidates.length > 0 ? (
                        <span className="claude-pick">
                          <select
                            value={pick[r.slot] ?? candidates[0]!.id}
                            onChange={(e) => setPick({ ...pick, [r.slot]: e.target.value })}
                            aria-label={`Agent pour ${r.slot}`}
                          >
                            {candidates.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))}
                          </select>
                          <button
                            className="btn small-btn"
                            disabled={busy}
                            onClick={() => void bind(r.slot)}
                          >
                            Attribuer
                          </button>
                        </span>
                      ) : null}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {total.all > 0 && (
            <p className="muted small">
              Total 30 jours : {usd(total.cost)} · {tokens(total.tok)} tokens · réussite{' '}
              {Math.round((100 * total.done) / total.all)} %
              {total.rec > 0 ? ` · ${total.rec} reprise(s) automatique(s)` : ''}
            </p>
          )}
          {canManage && free > 0 && !plan && (
            <div className="actions row">
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => void preview()}
                data-testid="claude-team-preview"
              >
                {bound.size === 0 ? 'Mettre en place l’équipe' : 'Compléter l’équipe'}
              </button>
            </div>
          )}
          {plan && (
            <div className="confirm-box neutral" data-testid="claude-team-plan">
              <strong>Voici ce qui sera créé :</strong>
              <ul className="steps small">
                {plan.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
              <div className="actions row">
                <button
                  className="btn primary"
                  disabled={busy}
                  onClick={() => void setup()}
                  data-testid="claude-team-confirm"
                >
                  Confirmer
                </button>
                <button className="btn ghost" disabled={busy} onClick={() => setPlan(null)}>
                  Annuler
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
