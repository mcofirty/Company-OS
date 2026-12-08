import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { audioContext, cleanTranscript, createMediaServer, frameTimes, sniff } from './server';

/**
 * Module média : vrais fichiers produits par ffmpeg (tests sautés si ffmpeg est absent de la
 * machine). La reconnaissance vocale est remplacée par un faux programme qui vérifie les
 * arguments reçus : le vrai modèle n'est pas embarqué dans le dépôt.
 */
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const TOKEN = 'jeton-de-test-0123456789abcdef';
const dir = mkdtempSync(join(tmpdir(), 'media-test-'));
const make = (name: string, args: string[]): Buffer => {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args, join(dir, name)]);
  return readFileSync(join(dir, name));
};

describe('module média — règles sans ffmpeg', () => {
  it('reconnaît les fichiers par leur signature et refuse le reste', () => {
    const pad = Buffer.alloc(16);
    expect(sniff(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), pad]))).toBe('image');
    expect(sniff(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), pad]))).toBe(
      'av',
    );
    expect(sniff(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), pad]))).toBe(
      'heif',
    );
    expect(sniff(Buffer.concat([Buffer.from('OggS'), pad]))).toBe('av');
    expect(sniff(Buffer.concat([Buffer.from('ID3'), pad]))).toBe('av');
    // Liste de lecture, script, texte : jamais confiés à ffmpeg.
    expect(sniff(Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n'))).toBeNull();
    expect(sniff(Buffer.from('ffconcat version 1.0\nfile /etc/passwd\n'))).toBeNull();
    expect(sniff(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniff(Buffer.from('court'))).toBeNull();
  });

  it('répartit les images sur la durée et nettoie les fausses transcriptions', () => {
    expect(frameTimes(0)).toEqual([0]);
    expect(frameTimes(2)).toEqual([0.5, 1.5]);
    expect(frameTimes(40)).toHaveLength(6);
    expect(frameTimes(600)).toHaveLength(8);
    expect(frameTimes(600, 3)).toHaveLength(3);
    expect(frameTimes(600).every((t) => t > 0 && t < 600)).toBe(true);
    expect(cleanTranscript(' Bonjour à tous.\n [BLANK_AUDIO]\n La réunion est à 15 h.\n')).toBe(
      'Bonjour à tous. La réunion est à 15 h.',
    );
    expect(cleanTranscript('Sous-titres réalisés par la communauté d’Amara.org\n')).toBe('');
    expect(cleanTranscript('[Musique]\n(applaudissements)\n')).toBe('');
    // Boucle du modèle sur un même bout de phrase : réduite à une occurrence.
    expect(
      cleanTranscript(
        'Premier point, à Lyon, à Lyon, à Lyon, à Lyon, à Lyon, le budget. Oui, oui.',
      ),
    ).toBe('Premier point, à Lyon, le budget. Oui, oui.');
    expect(audioContext(8)).toBe(656);
    expect(audioContext(0.5)).toBe(281);
    expect(audioContext(20)).toBeNull();
    expect(audioContext(0)).toBeNull();
  });
});

describe.skipIf(!hasFfmpeg)('module média — traitements réels', () => {
  let server: Server;
  let url = '';
  let video: Buffer;
  let silent: Buffer;
  const heard: string[] = [];
  const post = (path: string, bytes: Buffer, token: string | null = TOKEN): Promise<Response> =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: new Uint8Array(bytes),
    });

  beforeAll(async () => {
    video = make('v.mp4', [
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=4:size=1280x720:rate=10',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=4',
      '-shortest',
      '-pix_fmt',
      'yuv420p',
    ]);
    silent = make('muet.mp4', [
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=320x240:rate=5',
      '-pix_fmt',
      'yuv420p',
    ]);
    // Faux programme de reconnaissance vocale : note ses arguments, écrit un texte.
    const fake = join(dir, 'whisper-faux');
    writeFileSync(
      fake,
      [
        '#!/bin/sh',
        `echo "$@" >> "${join(dir, 'appels.txt')}"`,
        'while [ $# -gt 0 ]; do case "$1" in -of) out="$2"; shift;; esac; shift; done',
        'printf " Bonjour, la réunion est à quinze heures.\\n [BLANK_AUDIO]\\n" > "$out.txt"',
      ].join('\n'),
    );
    chmodSync(fake, 0o755);
    const model = join(dir, 'ggml-test.bin');
    writeFileSync(model, 'modèle factice');
    server = createMediaServer({
      token: TOKEN,
      model: () => (heard.includes('sans modèle') ? null : model),
      whisper: fake,
      maxBytes: 3 * 1024 * 1024,
      maxAudioSec: 2,
      tmp: dir,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuse sans jeton, répond à la sonde de santé', async () => {
    expect((await post('/frames', video, null)).status).toBe(401);
    expect((await post('/frames', video, 'mauvais-jeton')).status).toBe(401);
    const health = await fetch(`${url}/health`);
    expect(await health.json()).toEqual({ ok: true, stt: true });
  });

  it('vidéo → images JPEG réduites, réparties sur la durée', async () => {
    const res = await post('/frames', video);
    expect(res.status).toBe(200);
    const out = (await res.json()) as { duration: number; frames: string[] };
    expect(out.duration).toBeGreaterThan(3.5);
    expect(out.frames).toHaveLength(4);
    for (const f of out.frames) {
      const jpeg = Buffer.from(f, 'base64');
      expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
      expect(jpeg.length).toBeLessThan(200_000);
    }
    writeFileSync(join(dir, 'f0.jpg'), Buffer.from(out.frames[0]!, 'base64'));
    const size = execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      join(dir, 'f0.jpg'),
    ]);
    expect(String(size).trim()).toBe('768,432');
    expect(
      ((await (await post('/frames?max=2', video)).json()) as { frames: string[] }).frames,
    ).toHaveLength(2);
  });

  it('image TIFF ou très grande → JPEG lisible par le modèle', async () => {
    const tiff = make('grand.tiff', [
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=1200x3000',
      '-frames:v',
      '1',
      '-compression_algo',
      'lzw',
    ]);
    const res = await post('/image', tiff);
    expect(res.status).toBe(200);
    const jpeg = Buffer.from(await res.arrayBuffer());
    expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    writeFileSync(join(dir, 'out.jpg'), jpeg);
    const size = execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      join(dir, 'out.jpg'),
    ]);
    // Portrait : c'est la hauteur qui est ramenée à 1568, les proportions sont gardées.
    expect(String(size).trim()).toBe('628,1568');
  });

  it('refuse les fichiers piégés, inconnus ou trop lourds', async () => {
    const playlist = Buffer.from('#EXTM3U\n#EXTINF:1.0,\nfile:///etc/hostname\n#EXT-X-ENDLIST\n');
    expect((await post('/frames', playlist)).status).toBe(415);
    expect((await post('/transcribe', playlist)).status).toBe(415);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
    expect((await post('/frames', jpeg)).status).toBe(415);
    // Signature vidéo mais contenu invalide : erreur propre, le service reste debout.
    const broken = Buffer.concat([
      Buffer.from([0, 0, 0, 24]),
      Buffer.from('ftypisom'),
      Buffer.alloc(64),
    ]);
    expect((await post('/frames', broken)).status).toBe(500);
    expect(
      (await post('/frames', Buffer.concat([video, Buffer.alloc(3 * 1024 * 1024)]))).status,
    ).toBe(413);
    expect((await fetch(`${url}/health`)).status).toBe(200);
  });

  it('transcription : audio converti, durée bornée, texte nettoyé ; vidéo muette → vide', async () => {
    const res = await post('/transcribe?lang=fr', video);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      text: 'Bonjour, la réunion est à quinze heures.',
      seconds: 2,
      truncated: true,
    });
    const call = readFileSync(join(dir, 'appels.txt'), 'utf8').trim().split('\n').at(-1)!;
    // 2 s d'audio gardées (durée bornée) : fenêtre d'analyse réduite en conséquence.
    expect(call).toMatch(
      /-m \S+ggml-test\.bin -f \S+audio\.wav -l fr -t \d -np -nt -ac 356 -otxt -of \S+texte$/,
    );

    expect(await (await post('/transcribe', silent)).json()).toEqual({
      text: '',
      seconds: 0,
      truncated: false,
    });
    // Langue non précisée ou fantaisiste : détection automatique.
    await post('/transcribe?lang=../../x', video);
    expect(readFileSync(join(dir, 'appels.txt'), 'utf8').trim().split('\n').at(-1)).toContain(
      '-l auto',
    );

    heard.push('sans modèle');
    expect((await post('/transcribe', video)).status).toBe(503);
    expect(await (await fetch(`${url}/health`)).json()).toEqual({ ok: true, stt: false });
  });
});
