'use client';

import { useEffect, useState } from 'react';
import { api, apiPost, ApiFailure } from '../../lib/api';

interface MailView {
  configured: boolean;
  email: string | null;
}
const errText = (e: unknown) => (e instanceof ApiFailure ? e.message : 'Erreur inattendue');

/**
 * Gmail gratuit, sans passerelle : adresse + mot de passe d'application Google. La connexion est
 * vérifiée avant l'enregistrement ; le secret est chiffré côté serveur et jamais réaffiché.
 */
export function GmailSettings({
  toast,
}: {
  toast: (t: { text: string; tone: 'success' | 'danger' }) => void;
}) {
  const [view, setView] = useState<MailView | null>(null);
  const [storage, setStorage] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<MailView>('/v1/mail')
      .then((r) => {
        setView(r.data);
        setStorage(r.meta['secretStorage'] !== false);
        setEmail(r.data.email ?? '');
      })
      .catch((e: unknown) => setError(errText(e)));
  }, []);
  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await apiPost<MailView>('/v1/mail', { email, appPassword: password });
      setView(r.data);
      setPassword('');
      toast({ text: 'Gmail relié', tone: 'success' });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const disconnect = async (): Promise<void> => {
    if (!window.confirm('Déconnecter Gmail ? Les agents ne pourront plus lire ni envoyer.')) return;
    try {
      const r = await api<MailView>('/v1/mail', { method: 'DELETE' });
      setView(r.data);
    } catch (e) {
      setError(errText(e));
    }
  };
  return (
    <div className="settings-card" data-testid="gmail-settings">
      <h3>Gmail (gratuit)</h3>
      <p className="muted small">
        Tes agents peuvent lire tes emails, préparer des brouillons et envoyer des emails{' '}
        <strong>après ta validation à chaque fois</strong>. Tu choisis ensuite, sur la fiche de
        chaque agent, ce qu’il a le droit de faire (outil « Gmail »).
      </p>
      {view?.configured ? (
        <p className="telegram-ok" data-testid="gmail-linked">
          ✅ Relié à {view.email}.{' '}
          <button className="linklike" onClick={() => void disconnect()}>
            Déconnecter
          </button>
        </p>
      ) : (
        <ol className="steps">
          <li>
            Active la <strong>validation en deux étapes</strong> de ton compte Google si ce n’est
            pas déjà fait (Compte Google › Sécurité).
          </li>
          <li>
            Ouvre{' '}
            <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">
              myaccount.google.com/apppasswords
            </a>
            , donne un nom (ex. « QG ») et clique sur <strong>Créer</strong>.
          </li>
          <li>Copie le mot de passe de 16 lettres affiché et colle-le ci-dessous.</li>
        </ol>
      )}
      {!storage && (
        <p className="form-error">
          Stockage chiffré indisponible (CONNECTOR_SECRET_KEY absente sur le serveur).
        </p>
      )}
      <label>
        Adresse Gmail
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="toi@gmail.com"
          data-testid="gmail-email"
        />
      </label>
      <label>
        Mot de passe d’application{' '}
        {view?.configured && <span className="muted">(pour le remplacer)</span>}
        <input
          type="password"
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="xxxx xxxx xxxx xxxx"
          data-testid="gmail-password"
        />
      </label>
      {error && <p className="form-error">{error}</p>}
      <div className="actions row">
        <button
          className="btn primary"
          disabled={busy || !storage || !email.trim() || password.replace(/\s/g, '').length !== 16}
          onClick={() => void save()}
          data-testid="gmail-save"
        >
          {busy ? 'Vérification…' : 'Vérifier et enregistrer'}
        </button>
      </div>
      <p className="muted small">
        Ce mot de passe ne donne accès qu’aux emails, il est différent de ton mot de passe Google et
        tu peux le supprimer à tout moment depuis ton compte Google.
      </p>
    </div>
  );
}
