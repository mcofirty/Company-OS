import { describe, expect, it } from 'vitest';
import { firstTranscriber, mediaClientFromEnv } from './media-client';

/** Client du module média : contrat HTTP, garde-fous sur les réponses, ordre des transcriptions. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const ENV = { MEDIA_URL: 'http://media:4200/', MEDIA_TOKEN: 'jeton', MEDIA_STT: '1' };

describe('module média — client du worker', () => {
  it('absent sans adresse ni jeton ; transcription seulement si le modèle est installé', () => {
    expect(mediaClientFromEnv({})).toBeNull();
    expect(mediaClientFromEnv({ MEDIA_URL: 'http://media:4200' })).toBeNull();
    expect(mediaClientFromEnv({ MEDIA_URL: 'media:4200', MEDIA_TOKEN: 'x' })).toBeNull();
    expect(mediaClientFromEnv({ ...ENV, MEDIA_STT: '' })?.transcribe).toBeNull();
    expect(mediaClientFromEnv(ENV)?.transcribe).toBeTypeOf('function');
  });

  it('images d’une vidéo : jeton transmis, réponses invalides écartées', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const client = mediaClientFromEnv(ENV, (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
      return Response.json({
        frames: [
          JPEG.toString('base64'),
          Buffer.from('pas une image').toString('base64'),
          42,
          JPEG.toString('base64'),
        ],
      });
    }) as typeof fetch)!;
    const out = await client.service.frames!({ bytes: Buffer.from('v'), mime: 'video/mp4' });
    expect(out.frames).toHaveLength(2);
    expect(calls).toEqual([{ url: 'http://media:4200/frames', auth: 'Bearer jeton' }]);
  });

  it('conversion d’image : un résultat qui n’est pas un JPEG est refusé', async () => {
    const ok = mediaClientFromEnv(
      ENV,
      (async () => new Response(new Uint8Array(JPEG))) as typeof fetch,
    )!;
    expect(await ok.service.image!({ bytes: Buffer.from('i'), mime: 'image/heic' })).toEqual(JPEG);
    const bad = mediaClientFromEnv(ENV, (async () => new Response('<html>')) as typeof fetch)!;
    await expect(
      bad.service.image!({ bytes: Buffer.from('i'), mime: 'image/heic' }),
    ).rejects.toThrow();
    const down = mediaClientFromEnv(ENV, (async () =>
      Response.json({ error: 'x' }, { status: 500 })) as typeof fetch)!;
    await expect(
      down.service.image!({ bytes: Buffer.from('i'), mime: 'image/heic' }),
    ).rejects.toThrow(/refusé \(500\)/);
  });

  it('transcription : français pour un vocal, langue détectée pour un fichier, long signalé', async () => {
    const urls: string[] = [];
    const client = mediaClientFromEnv(ENV, (async (url: string | URL) => {
      urls.push(String(url));
      return Response.json({ text: ' Bonjour. ', truncated: urls.length === 2 });
    }) as typeof fetch)!;
    const audio = { bytes: Buffer.from('a'), mime: 'audio/ogg' };
    expect(await client.transcribe!({ ...audio, kind: 'voice' })).toBe('Bonjour.');
    expect(await client.transcribe!({ ...audio, kind: 'file' })).toBe(
      'Bonjour.\n[… enregistrement long : seul le début a été transcrit.]',
    );
    expect(urls).toEqual([
      'http://media:4200/transcribe?lang=fr',
      'http://media:4200/transcribe?lang=auto',
    ]);
  });

  it('plusieurs transcriptions : la suivante prend le relais si la première échoue ou reste muette', async () => {
    expect(firstTranscriber(null, undefined)).toBeNull();
    const local = async () => 'texte local';
    expect(firstTranscriber(null, local)).toBe(local);
    const audio = { bytes: Buffer.from('a'), mime: 'audio/ogg' };
    const failing = async (): Promise<string> => {
      throw new Error('quota dépassé');
    };
    expect(await firstTranscriber(failing, local)!(audio)).toBe('texte local');
    expect(await firstTranscriber(async () => '  ', local)!(audio)).toBe('texte local');
    expect(await firstTranscriber(async () => 'en ligne', local)!(audio)).toBe('en ligne');
    await expect(firstTranscriber(failing, failing)!(audio)).rejects.toThrow('quota dépassé');
  });
});
