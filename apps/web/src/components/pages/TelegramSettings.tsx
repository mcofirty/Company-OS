'use client';

import { useEffect, useState } from 'react';
import type { WorldSnapshot } from '@company-os/contracts';
import { api, apiPost, ApiFailure } from '../../lib/api';

interface TelegramView {
  configured: boolean;
  enabled: boolean;
  botName: string | null;
  agentId: string | null;
  linked: boolean;
  linkCode: string | null;
}
const errText = (e: unknown) => (e instanceof ApiFailure ? e.message : 'Erreur inattendue');

/**
 * Canal Telegram (gratuit) : parler à un agent depuis Telegram, recevoir ses réponses et valider
 * les demandes avec des boutons. Le jeton du bot est chiffré côté serveur et jamais réaffiché.
 */
export function TelegramSettings({
  world,
  toast,
}: {
  world: WorldSnapshot;
  toast: (t: { text: string; tone: 'success' | 'danger' }) => void;
}) {
  const [view, setView] = useState<TelegramView | null>(null);
  const [storage, setStorage] = useState(true);
  const [token, setToken] = useState('');
  const [agentId, setAgentId] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agents = world.agents.filter((a) => a.status !== 'deactivated');
  const load = (): void => {
    api<TelegramView>('/v1/telegram')
      .then((r) => {
        setView(r.data);
        setStorage(r.meta['secretStorage'] !== false);
        setAgentId(r.data.agentId ?? agents[0]?.id ?? '');
        setEnabled(r.data.configured ? r.data.enabled : true);
      })
      .catch((e: unknown) => setError(errText(e)));
  };
  useEffect(load, []);
  // Tant que la conversation n'est pas reliée : vérifie toutes les 4 s si le code a été envoyé.
  useEffect(() => {
    if (!view?.configured || view.linked) return;
    const t = window.setInterval(load, 4000);
    return () => window.clearInterval(t);
  }, [view?.configured, view?.linked]);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await apiPost<TelegramView>('/v1/telegram', {
        ...(token.trim() ? { token: token.trim() } : {}),
        agentId: agentId || null,
        enabled,
      });
      setView(r.data);
      setToken('');
      toast({ text: 'Canal Telegram enregistré', tone: 'success' });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const unlink = async (all: boolean): Promise<void> => {
    if (all && !window.confirm('Déconnecter le bot Telegram du QG ?')) return;
    try {
      const r = await api<TelegramView>(`/v1/telegram${all ? '?all=1' : ''}`, { method: 'DELETE' });
      setView(r.data);
    } catch (e) {
      setError(errText(e));
    }
  };
  const test = async (): Promise<void> => {
    try {
      await apiPost('/v1/telegram/test');
      toast({ text: 'Message de test envoyé sur Telegram', tone: 'success' });
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <div className="settings-card" data-testid="telegram-settings">
      <h3>Telegram : parler à ton agent</h3>
      <p className="muted small">
        Gratuit. Tu écris à ton agent depuis Telegram, il te répond quand sa mission est finie, et
        tu valides les demandes avec des boutons. Seule ta conversation est acceptée.
      </p>
      <ol className="steps">
        <li>
          Dans Telegram, ouvre <strong>@BotFather</strong>, envoie <code>/newbot</code>, choisis un
          nom, puis copie le <strong>jeton</strong> qu’il te donne.
        </li>
        <li>Colle le jeton ci-dessous, choisis l’agent qui te répond, puis enregistre.</li>
        <li>Ouvre ton bot dans Telegram et envoie-lui le code affiché ici.</li>
      </ol>
      {!storage && (
        <p className="form-error">
          Stockage chiffré indisponible (CONNECTOR_SECRET_KEY absente sur le serveur).
        </p>
      )}
      <label>
        Jeton du bot{' '}
        {view?.configured && <span className="muted">(laisser vide pour garder l’actuel)</span>}
        <input
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={
            view?.configured ? `${view.botName ?? 'bot'} · jeton enregistré` : '123456789:AAF…'
          }
          disabled={!storage}
          data-testid="telegram-token"
        />
      </label>
      <label>
        Agent qui te répond
        <select
          value={agentId}
          onChange={(e) => setAgentId(e.target.value)}
          data-testid="telegram-agent"
        >
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} · {a.title}
            </option>
          ))}
        </select>
      </label>
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Canal actif
      </label>
      {error && <p className="form-error">{error}</p>}
      <div className="actions row">
        <button
          className="btn primary"
          disabled={busy || !storage || (!view?.configured && !token.trim())}
          onClick={() => void save()}
          data-testid="telegram-save"
        >
          Enregistrer
        </button>
        {view?.linked && (
          <button className="btn" onClick={() => void test()}>
            Envoyer un test
          </button>
        )}
        {view?.configured && (
          <button className="btn ghost" onClick={() => void unlink(true)}>
            Déconnecter le bot
          </button>
        )}
      </div>
      {view?.configured && !view.linked && view.linkCode && (
        <div className="telegram-code" data-testid="telegram-code">
          <span>Envoie ce code à {view.botName ?? 'ton bot'} :</span>
          <strong>{view.linkCode}</strong>
          <small className="muted">La page se met à jour dès que c’est fait.</small>
        </div>
      )}
      {view?.linked && (
        <p className="telegram-ok" data-testid="telegram-linked">
          ✅ Conversation reliée à {view.botName ?? 'ton bot'}.{' '}
          <button className="linklike" onClick={() => void unlink(false)}>
            Relier une autre conversation
          </button>
        </p>
      )}
      <p className="muted small">
        Dans Telegram : écris ta demande normalement (ou envoie une photo, un document, un vocal,
        une vidéo) · <code>/agents</code> choisir l’agent · <code>@Nom</code> parler à un autre
        agent · <code>/missions</code> en cours · <code>/budget</code> · <code>/briefing 8</code>{' '}
        briefing du matin · <code>/pause</code> · <code>/nouveau</code> · <code>/aide</code>.
      </p>
    </div>
  );
}
