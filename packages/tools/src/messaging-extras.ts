import { mailCredentials, type Db } from '@company-os/db';
import { openSecret } from '@company-os/policies';
import { gmailClient, type MailClient } from './mail';
import type { Transcriber } from './messaging';

/**
 * Compléments de la messagerie : emails non lus du briefing (Gmail relié, lecture seule, sans
 * appel au modèle) et transcription des messages vocaux (service compatible OpenAI, optionnel).
 */
export function createMailDigest(
  db: Db,
  secretKey: Buffer | null,
  client: MailClient = gmailClient,
): (orgId: string) => Promise<string | null> {
  return async (orgId) => {
    const m = await mailCredentials(db, orgId);
    if (!m || !secretKey) return null;
    const list = await client.list(
      { email: m.email, password: openSecret(m.passwordSealed, secretKey) },
      { query: 'non lus', limit: 6 },
    );
    if (list.length === 0) return '   Aucun email non lu. 🎉';
    return list
      .slice(0, 6)
      .map(
        (e) => `   • ${e.from.replace(/\s*<[^>]*>/, '').slice(0, 40)} — ${e.subject.slice(0, 80)}`,
      )
      .join('\n');
  };
}

/** Extension attendue par le service de transcription, d'après le type du fichier. */
export const sttExtension = (mime: string): string => {
  const m = mime.toLowerCase();
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('webm') || m.includes('matroska')) return 'webm';
  if (m.includes('wav')) return 'wav';
  if (m.includes('flac')) return 'flac';
  if (m.startsWith('video/')) return 'mp4';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  return 'ogg';
};

/**
 * Transcription (STT_API_KEY + STT_API_URL, modèle STT_MODEL) : toute API compatible
 * « /audio/transcriptions » (Groq, OpenAI…). Sans clé : null (les vocaux sont refusés poliment).
 */
export function transcriberFromEnv(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
): Transcriber | null {
  const key = env['STT_API_KEY'];
  if (!key) return null;
  const url = env['STT_API_URL'] || 'https://api.groq.com/openai/v1/audio/transcriptions';
  const model = env['STT_MODEL'] || 'whisper-large-v3-turbo';
  return async ({ bytes, mime, kind }) => {
    const ext = sttExtension(mime);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), `audio.${ext}`);
    form.append('model', model);
    // Vocal dicté par le dirigeant : français. Fichier ou vidéo : langue détectée.
    if (kind !== 'file') form.append('language', 'fr');
    form.append('response_format', 'json');
    const res = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(kind === 'file' ? 180_000 : 60_000),
      headers: { authorization: `Bearer ${key}` },
      body: form,
    });
    if (!res.ok) throw new Error(`transcription refusée (${res.status})`);
    const json = (await res.json()) as { text?: string };
    return (json.text ?? '').trim();
  };
}
