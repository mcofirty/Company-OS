'use client';

import { useEffect, useState } from 'react';
import type { WorldSnapshot } from '@company-os/contracts';
import { api, apiPost, ApiFailure, getBackend } from '../../lib/api';

interface ChannelView {
  channel: 'whatsapp' | 'messenger';
  accountId: string;
  agentId: string | null;
  enabled: boolean;
  linked: boolean;
  linkCode: string | null;
  verifyToken: string;
}
const errText = (e: unknown) => (e instanceof ApiFailure ? e.message : 'Erreur inattendue');

const COPY = {
  whatsapp: {
    title: 'WhatsApp : parler à ton agent',
    intro:
      'Via l’API officielle de Meta (WhatsApp Cloud API) : gratuit pour les réponses à tes messages. Il faut un compte Meta for Developers et un numéro dédié (le numéro de test fourni par Meta suffit pour commencer).',
    account: 'Identifiant du numéro (Phone number ID)',
    token: 'Jeton d’accès (permanent, utilisateur système)',
    steps: [
      'Sur developers.facebook.com : Mes apps › Créer une app › type « Business » › ajoute le produit WhatsApp.',
      'WhatsApp › Configuration de l’API : copie l’« Identifiant du numéro de téléphone » et ajoute ton propre numéro comme destinataire de test.',
      'Business Settings › Utilisateurs système : crée un utilisateur système, donne-lui l’app avec « whatsapp_business_messaging », puis génère un jeton permanent.',
      'Paramètres de l’app › Général : copie la « Clé secrète » de l’app.',
      'Colle les trois valeurs ici et enregistre ; puis, dans WhatsApp › Configuration › Webhook, colle l’URL et le jeton de vérification affichés plus bas et abonne-toi au champ « messages ».',
      'Envoie le code affiché ici au numéro WhatsApp de l’app.',
    ],
  },
  messenger: {
    title: 'Messenger : parler à ton agent',
    intro:
      'Via l’API officielle de Meta (Messenger) : gratuit. Il faut une page Facebook (elle peut rester privée) et une app Meta for Developers ; en mode développement, seuls les administrateurs de l’app peuvent écrire, ce qui suffit pour toi.',
    account: 'Identifiant de la page Facebook',
    token: 'Jeton d’accès de la page',
    steps: [
      'Sur developers.facebook.com : Mes apps › Créer une app › type « Business » › ajoute le produit Messenger.',
      'Messenger › Paramètres de l’API : relie ta page et génère son jeton d’accès ; l’identifiant de la page est affiché à côté.',
      'Paramètres de l’app › Général : copie la « Clé secrète » de l’app.',
      'Colle les trois valeurs ici et enregistre ; puis, dans Messenger › Webhooks, colle l’URL et le jeton de vérification affichés plus bas et abonne la page à « messages » et « messaging_postbacks ».',
      'Depuis ton compte Facebook, écris à ta page sur Messenger le code affiché ici.',
    ],
  },
} as const;

/**
 * WhatsApp ou Messenger (API officielle de Meta) : identifiants chiffrés côté serveur et jamais
 * réaffichés, adresse de webhook à coller chez Meta, conversation reliée par code.
 */
export function MetaChannelSettings({
  channel,
  world,
  toast,
}: {
  channel: 'whatsapp' | 'messenger';
  world: WorldSnapshot;
  toast: (t: { text: string; tone: 'success' | 'danger' }) => void;
}) {
  const c = COPY[channel];
  const [view, setView] = useState<ChannelView | null>(null);
  const [path, setPath] = useState('');
  const [storage, setStorage] = useState(true);
  const [accountId, setAccountId] = useState('');
  const [token, setToken] = useState('');
  const [secret, setSecret] = useState('');
  const [agentId, setAgentId] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agents = world.agents.filter((a) => a.status !== 'deactivated');
  const load = (): void => {
    api<ChannelView | null>(`/v1/channels/${channel}`)
      .then((r) => {
        setView(r.data);
        setPath(String(r.meta['webhookPath'] ?? ''));
        setStorage(r.meta['secretStorage'] !== false);
        setAccountId(r.data?.accountId ?? '');
        setAgentId(r.data?.agentId ?? agents[0]?.id ?? '');
        setEnabled(r.data ? r.data.enabled : true);
      })
      .catch((e: unknown) => setError(errText(e)));
  };
  useEffect(load, [channel]);
  useEffect(() => {
    if (!view || view.linked) return;
    const t = window.setInterval(load, 5000);
    return () => window.clearInterval(t);
  }, [view?.linked, !!view]);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await apiPost<ChannelView>(`/v1/channels/${channel}`, {
        accountId: accountId.trim(),
        ...(token.trim() ? { accessToken: token.trim() } : {}),
        ...(secret.trim() ? { appSecret: secret.trim() } : {}),
        agentId: agentId || null,
        enabled,
      });
      setView(r.data);
      setToken('');
      setSecret('');
      toast({
        text: `${channel === 'whatsapp' ? 'WhatsApp' : 'Messenger'} enregistré`,
        tone: 'success',
      });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (): Promise<void> => {
    if (!window.confirm('Déconnecter ce canal du QG ?')) return;
    try {
      await api(`/v1/channels/${channel}`, { method: 'DELETE' });
      setView(null);
      setAccountId('');
    } catch (e) {
      setError(errText(e));
    }
  };
  const webhookUrl = path ? `${getBackend().url}${path}` : '';
  const copy = (v: string): void => {
    void navigator.clipboard?.writeText(v).then(() => toast({ text: 'Copié', tone: 'success' }));
  };

  return (
    <div className="settings-card" data-testid={`${channel}-settings`}>
      <h3>{c.title}</h3>
      <p className="muted small">{c.intro}</p>
      <ol className="steps">
        {c.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {!storage && (
        <p className="form-error">
          Stockage chiffré indisponible (CONNECTOR_SECRET_KEY absente sur le serveur).
        </p>
      )}
      <label>
        {c.account}
        <input
          inputMode="numeric"
          value={accountId}
          onChange={(e) => setAccountId(e.target.value)}
          placeholder="1234567890"
          data-testid={`${channel}-account`}
        />
      </label>
      <label>
        {c.token} {view && <span className="muted">(laisser vide pour garder l’actuel)</span>}
        <input
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={view ? 'jeton enregistré' : 'EAAG…'}
          disabled={!storage}
          data-testid={`${channel}-token`}
        />
      </label>
      <label>
        Clé secrète de l’app{' '}
        {view && <span className="muted">(laisser vide pour garder l’actuelle)</span>}
        <input
          type="password"
          autoComplete="off"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder={view ? 'clé enregistrée' : '32 caractères'}
          disabled={!storage}
          data-testid={`${channel}-secret`}
        />
      </label>
      <label>
        Agent qui te répond
        <select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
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
          disabled={
            busy ||
            !storage ||
            !/^\d{5,25}$/.test(accountId.trim()) ||
            (!view && (!token.trim() || !secret.trim()))
          }
          onClick={() => void save()}
          data-testid={`${channel}-save`}
        >
          Enregistrer
        </button>
        {view && (
          <button className="btn ghost" onClick={() => void remove()}>
            Déconnecter
          </button>
        )}
      </div>
      {view && (
        <div className="webhook-box" data-testid={`${channel}-webhook`}>
          <span>À coller chez Meta (Webhook) :</span>
          <label>
            URL de rappel
            <span className="copy-row">
              <code>{webhookUrl}</code>
              <button className="btn small" onClick={() => copy(webhookUrl)}>
                Copier
              </button>
            </span>
          </label>
          <label>
            Jeton de vérification
            <span className="copy-row">
              <code>{view.verifyToken}</code>
              <button className="btn small" onClick={() => copy(view.verifyToken)}>
                Copier
              </button>
            </span>
          </label>
        </div>
      )}
      {view && !view.linked && view.linkCode && (
        <div className="telegram-code" data-testid={`${channel}-code`}>
          <span>Puis envoie ce code depuis ton compte :</span>
          <strong>{view.linkCode}</strong>
          <small className="muted">La page se met à jour dès que c’est fait.</small>
        </div>
      )}
      {view?.linked && (
        <p className="telegram-ok" data-testid={`${channel}-linked`}>
          ✅ Conversation reliée. Mêmes commandes que sur Telegram (/aide).
        </p>
      )}
      <p className="muted small">
        Limite de Meta : l’agent ne peut t’écrire que dans les 24 h qui suivent ton dernier message.
        Au-delà, ses comptes rendus restent dans le QG (et sur Telegram si tu l’utilises).
      </p>
    </div>
  );
}
