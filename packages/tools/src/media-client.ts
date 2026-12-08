import type { MediaService, Transcriber } from './messaging';

/**
 * Client du module média (ADR-089) : service isolé, facultatif, joint par le réseau interne.
 * MEDIA_URL + MEDIA_TOKEN : images d'une vidéo et conversion d'image. MEDIA_STT=1 : la
 * reconnaissance vocale locale est installée (modèle téléchargé). Sans MEDIA_URL : null, et la
 * messagerie se contente de l'image d'aperçu des vidéos.
 */
export interface MediaClient {
  service: MediaService;
  transcribe: Transcriber | null;
}

const MAX_FRAME_BYTES = 1_500_000;
const LONG_NOTE = '[… enregistrement long : seul le début a été transcrit.]';

export function mediaClientFromEnv(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
): MediaClient | null {
  const url = (env['MEDIA_URL'] ?? '').replace(/\/+$/, '');
  const token = env['MEDIA_TOKEN'] ?? '';
  if (!/^https?:\/\//.test(url) || !token) return null;

  const post = async (
    path: string,
    file: { bytes: Buffer; mime: string },
    timeoutMs: number,
  ): Promise<Response> => {
    const res = await fetchImpl(`${url}${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': file.mime || 'application/octet-stream',
      },
      body: new Uint8Array(file.bytes),
    });
    if (!res.ok) throw new Error(`module média : ${path} refusé (${res.status})`);
    return res;
  };

  const service: MediaService = {
    async frames(video) {
      const out = (await (await post('/frames', video, 180_000)).json()) as { frames?: unknown };
      const frames = (Array.isArray(out.frames) ? out.frames : [])
        .filter((f): f is string => typeof f === 'string')
        .map((f) => Buffer.from(f, 'base64'))
        // Une image doit être un JPEG de taille raisonnable : le reste est écarté.
        .filter((b) => b.length <= MAX_FRAME_BYTES && b[0] === 0xff && b[1] === 0xd8)
        .slice(0, 8);
      return { frames };
    },
    async image(image) {
      const jpeg = Buffer.from(await (await post('/image', image, 120_000)).arrayBuffer());
      if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('module média : image invalide');
      return jpeg;
    },
  };

  const transcribe: Transcriber | null =
    env['MEDIA_STT'] === '1'
      ? async (audio) => {
          // Vocal dicté par le dirigeant : français. Fichier ou vidéo : langue détectée.
          const lang = audio.kind === 'file' ? 'auto' : 'fr';
          const res = await post(`/transcribe?lang=${lang}`, audio, 600_000);
          const out = (await res.json()) as { text?: unknown; truncated?: unknown };
          const text = typeof out.text === 'string' ? out.text.trim() : '';
          return text && out.truncated === true ? `${text}\n${LONG_NOTE}` : text;
        }
      : null;

  return { service, transcribe };
}

/** Essaie chaque transcription dans l'ordre (service en ligne, puis locale) ; null si aucune. */
export function firstTranscriber(...list: (Transcriber | null | undefined)[]): Transcriber | null {
  const usable = list.filter((t): t is Transcriber => typeof t === 'function');
  if (usable.length <= 1) return usable[0] ?? null;
  return async (audio) => {
    let last: unknown = null;
    for (const t of usable) {
      try {
        const text = await t(audio);
        if (text.trim()) return text;
      } catch (err) {
        last = err;
      }
    }
    if (last) throw last;
    return '';
  };
}
