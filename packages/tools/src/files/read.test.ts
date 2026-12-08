import { readFileSync } from 'node:fs';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { excelDate, htmlToText, readFileContent, type FileReading } from './read';
import { openZip } from './zip';

/**
 * Lecture des fichiers reçus par messagerie. Les fichiers de `__fixtures__` sont de vrais
 * documents (python-docx, openpyxl, python-pptx, puis conversions LibreOffice), pas des maquettes.
 */
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));
const read = (name: string): Promise<FileReading> => readFileContent(fixture(name), { name });
const textOf = (r: FileReading): string => {
  if (r.family !== 'text') throw new Error(`pas du texte : ${JSON.stringify(r)}`);
  return r.text;
};

/** Archive ZIP de test (entrées compressées ; option : entrée marquée chiffrée). */
const zipOf = (files: Record<string, Buffer | string>, encrypted = false): Buffer => {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const data = deflateRawSync(raw);
    const n = Buffer.from(name, 'utf8');
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(encrypted ? 1 : 0, 6);
    h.writeUInt16LE(8, 8);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(n.length, 26);
    local.push(h, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(encrypted ? 1 : 0, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dir, end]);
};

describe('lecture de fichiers — documents bureautiques réels', () => {
  it('Word (.docx) : titres, puces, tableau, caractères spéciaux', async () => {
    const r = await read('contrat.docx');
    expect(r).toMatchObject({ family: 'text', label: 'document Word', approximate: false });
    const t = textOf(r);
    expect(t).toContain('# Contrat de prestation');
    expect(t).toContain('Entre la société Dupont & Fils (« le Client ») et l’agence Éclair.');
    expect(t).toContain('• Premier livrable');
    expect(t).toContain('Poste | Quantité | Prix');
    expect(t).toContain('Audit | 2 | 3 000 €');
    expect(t).toContain('<signature> & paraphe');
  });

  it('Excel (.xlsx) : feuilles, dates, pourcentages, booléens, formule sans valeur', async () => {
    const r = await read('ventes.xlsx');
    expect(r).toMatchObject({ family: 'text', label: 'tableur Excel' });
    const t = textOf(r);
    expect(t).toContain('— Feuille « Ventes » —');
    expect(t).toContain("Mois | Chiffre d'affaires | Marge | Date de clôture | Validé");
    expect(t).toContain('Janvier | 12500.5 | 32 % | 31/01/2026 | VRAI');
    expect(t).toContain('Février | 9800 | 28.5 % | 28/02/2026 | FAUX');
    // Formule jamais calculée (fichier écrit par un programme) : montrée telle quelle, pas « 0 ».
    expect(t).toContain('Total | =SUM(B2:B3) | | 01/03/2026 14:30');
    expect(t).toContain('— Feuille « Clients » —');
    expect(t).toContain("Société Générale d'Édition | Lyon");
    // La colonne d'une cellule isolée est conservée.
    expect(t).toContain(' | | | | cellule isolée');
  });

  it('PowerPoint (.pptx) : diapositives dans l’ordre et notes de l’orateur', async () => {
    const t = textOf(await read('strategie.pptx'));
    expect(t.indexOf('— Diapositive 1 —')).toBeLessThan(t.indexOf('— Diapositive 2 —'));
    expect(t).toContain('Stratégie 2026\nCroissance & rentabilité');
    expect(t).toContain('Doubler le chiffre d’affaires\nOuvrir l’Espagne');
    expect(t).toContain('Notes : Insister sur le calendrier.');
  });

  it('OpenDocument (.odt, .ods, .odp)', async () => {
    const odt = textOf(await read('contrat.odt'));
    expect(odt).toContain('# Contrat de prestation');
    expect(odt).toContain('• Premier livrable');
    expect(odt).toContain('Audit | 2 | 3 000 €');
    const ods = await read('ventes.ods');
    expect(ods).toMatchObject({ label: 'tableur OpenDocument' });
    expect(textOf(ods)).toContain('Janvier | 12500.5 | 32.0% | 31/01/2026');
    const odp = await read('strategie.odp');
    expect(odp).toMatchObject({ label: 'présentation OpenDocument' });
    expect(textOf(odp)).toContain('Notes : Insister sur le calendrier.');
    expect(textOf(odp)).not.toContain('<number>');
  });

  it('RTF et EPUB', async () => {
    const rtf = await read('contrat.rtf');
    expect(rtf).toMatchObject({ label: 'document RTF' });
    expect(textOf(rtf)).toContain(
      'Entre la société Dupont & Fils (« le Client ») et l’agence Éclair.',
    );
    expect(textOf(rtf)).toContain('Poste | Quantité | Prix');
    expect(textOf(rtf)).not.toMatch(/fonttbl|Times New Roman/);
    const epub = await read('contrat.epub');
    expect(epub).toMatchObject({ label: 'livre numérique (EPUB)' });
    expect(textOf(epub)).toContain('Le montant total est de 12 500 € HT, payable à 30 jours.');
  });

  it('anciens formats : .doc lu au mieux (signalé approximatif), .xls refusé avec la marche à suivre', async () => {
    const doc = await read('contrat.doc');
    expect(doc).toMatchObject({ family: 'text', approximate: true });
    const t = textOf(doc);
    expect(t).toContain('Le montant total est de 12 500 € HT, payable à 30 jours.');
    expect(t).toContain('Poste | Quantité | Prix');
    expect(t).not.toMatch(/Times New Roman|Heading 1/);
    const xls = await read('ventes.xls');
    expect(xls).toMatchObject({ family: 'unreadable' });
    expect(xls.family === 'unreadable' && xls.reason).toContain('.xlsx');
  });
});

describe('lecture de fichiers — texte, web, e-mail', () => {
  const note =
    'Présents : Élodie, Jérôme, Noël.\nDécision : lancer l’offre à 49 € dès le 1er avril.';

  it('texte en UTF-8, Windows-1252 et UTF-16 : les accents sont conservés', async () => {
    const utf8 = await readFileContent(Buffer.from(note, 'utf8'), { name: 'note.txt' });
    expect(utf8).toMatchObject({ family: 'text', label: 'fichier texte', text: note });
    const cp1252 = Buffer.from(
      new Uint8Array(
        [...note].map((c) => {
          const map: Record<string, number> = { '’': 0x92, '€': 0x80 };
          return map[c] ?? c.charCodeAt(0);
        }),
      ),
    );
    expect(textOf(await readFileContent(cp1252, { name: 'note.txt' }))).toBe(note);
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(note, 'utf16le')]);
    expect(textOf(await readFileContent(utf16, { name: 'note.txt' }))).toBe(note);
  });

  it('nature d’après l’extension : CSV, code, sans extension', async () => {
    const csv = await readFileContent(Buffer.from('Nom;Montant\nDupont;12,5\n'), { name: 'a.csv' });
    expect(csv).toMatchObject({ label: 'tableau CSV' });
    const py = await readFileContent(Buffer.from('print("bonjour")\n'), { name: 'script.py' });
    expect(py).toMatchObject({ label: 'fichier de code (.py)' });
    const bare = await readFileContent(Buffer.from('juste du texte'), {});
    expect(bare).toMatchObject({ family: 'text', text: 'juste du texte' });
  });

  it('HTML : scripts et styles retirés, structure lisible', () => {
    const t = htmlToText(
      '<html><head><title>x</title><style>p{color:red}</style></head><body><h1>Offre</h1>' +
        '<script>alert(1)</script><p>Prix&nbsp;: 49&euro; &amp; livraison</p><ul><li>Un</li><li>Deux</li></ul></body></html>',
    );
    expect(t).toContain('Offre');
    expect(t).toContain('Prix : 49€ & livraison');
    expect(t).toContain('• Un');
    expect(t).not.toMatch(/alert|color:red/);
  });

  it('e-mail (.eml) : expéditeur, objet, texte', async () => {
    const eml = [
      'From: Claire Martin <claire@example.com>',
      'To: direction@example.com',
      'Subject: =?UTF-8?Q?Devis_r=C3=A9vis=C3=A9?=',
      'Date: Tue, 03 Mar 2026 10:00:00 +0100',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Bonjour, voici le devis r=C3=A9vis=C3=A9 : 4 200 =E2=82=AC.',
    ].join('\r\n');
    const r = await readFileContent(Buffer.from(eml), { name: 'devis.eml' });
    expect(r).toMatchObject({ family: 'text', label: 'e-mail' });
    expect(textOf(r)).toContain('De : "Claire Martin" <claire@example.com>');
    expect(textOf(r)).toContain('Objet : Devis révisé');
    expect(textOf(r)).toContain('voici le devis révisé : 4 200 €.');
  });

  it('texte trop long : coupé au budget et signalé', async () => {
    const r = await readFileContent(
      Buffer.from('ligne de texte\n'.repeat(5000)),
      { name: 'x.txt' },
      1000,
    );
    expect(r).toMatchObject({ family: 'text', truncated: true });
    expect(textOf(r).length).toBeLessThanOrEqual(1000);
  });
});

describe('lecture de fichiers — nature réelle (signature avant extension)', () => {
  const head = (bytes: number[] | string, size = 64): Buffer => {
    const b = Buffer.alloc(size);
    Buffer.from(typeof bytes === 'string' ? Buffer.from(bytes, 'latin1') : bytes).copy(b);
    return b;
  };
  const ftyp = (brand: string): Buffer => head(`\0\0\0\x18ftyp${brand}`);

  it('images, PDF, audio, vidéo', async () => {
    const cases: [Buffer, Parameters<typeof readFileContent>[1], Partial<FileReading>][] = [
      [
        head([0xff, 0xd8, 0xff, 0xe0]),
        { name: 'x.bin' },
        { family: 'image', mime: 'image/jpeg', native: true },
      ],
      [head([0x89, 0x50, 0x4e, 0x47]), {}, { family: 'image', mime: 'image/png', native: true }],
      [head('GIF89a'), {}, { family: 'image', mime: 'image/gif', native: true }],
      [head('RIFF\0\0\0\0WEBPVP8 '), {}, { family: 'image', mime: 'image/webp', native: true }],
      [
        ftyp('heic'),
        { name: 'IMG_1.HEIC' },
        { family: 'image', mime: 'image/heic', native: false },
      ],
      [head('%PDF-1.7'), { name: 'faux.docx' }, { family: 'pdf' }],
      [head('ID3\x04'), {}, { family: 'audio', mime: 'audio/mpeg' }],
      [head('OggS'), {}, { family: 'audio', mime: 'audio/ogg' }],
      [head('RIFF\0\0\0\0WAVEfmt '), {}, { family: 'audio', mime: 'audio/wav' }],
      [ftyp('M4A '), {}, { family: 'audio', mime: 'audio/mp4' }],
      [ftyp('isom'), {}, { family: 'video', mime: 'video/mp4' }],
      // Même conteneur, mais le canal annonce un fichier audio.
      [ftyp('isom'), { hint: 'audio' }, { family: 'audio', mime: 'audio/mp4' }],
      [ftyp('qt  '), {}, { family: 'video', mime: 'video/quicktime' }],
      [head([0x1a, 0x45, 0xdf, 0xa3]), {}, { family: 'video', mime: 'video/webm' }],
      // Sans signature fiable : extension ou type annoncé.
      [
        head([0xff, 0xfb, 0x90, 0x00]),
        { name: 'memo.mp3' },
        { family: 'audio', mime: 'audio/mpeg' },
      ],
      [head([0, 1, 2, 3]), { mime: 'video/x-ms-wmv' }, { family: 'video' }],
    ];
    for (const [bytes, meta, expected] of cases) {
      expect(await readFileContent(bytes, meta), JSON.stringify(meta)).toMatchObject(expected);
    }
  });

  it('binaire inconnu, fichier vide, archives non prises en charge : refus expliqué', async () => {
    const bin = await readFileContent(head([0, 1, 2, 3, 0, 0, 9, 9]), { name: 'prog.exe' });
    expect(bin).toMatchObject({ family: 'unreadable', label: 'fichier .exe' });
    expect(await readFileContent(Buffer.alloc(0), { name: 'a.txt' })).toMatchObject({
      family: 'unreadable',
    });
    expect(await readFileContent(head('Rar!\x1a\x07\0'), { name: 'a.rar' })).toMatchObject({
      family: 'unreadable',
      label: 'archive compressée',
    });
  });
});

describe('lecture de fichiers — archives', () => {
  it('ZIP : liste des fichiers et contenu des fichiers lisibles', async () => {
    const zip = zipOf({
      'notes/compte-rendu.txt': 'Décision : on signe mardi.',
      'data.csv': 'a;b\n1;2\n',
      'photo.jpg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    });
    const r = await readFileContent(zip, { name: 'dossier.zip' });
    expect(r).toMatchObject({ family: 'text', label: 'archive ZIP' });
    const t = textOf(r);
    expect(t).toContain('3 fichier(s) dans l’archive');
    expect(t).toContain('• photo.jpg');
    expect(t).toContain(
      '=== notes/compte-rendu.txt (fichier texte) ===\nDécision : on signe mardi.',
    );
    expect(t).toContain('=== data.csv (tableau CSV) ===');
  });

  it('ZIP protégé par mot de passe : refus expliqué', async () => {
    const r = await readFileContent(zipOf({ 'secret.txt': 'x' }, true), { name: 's.zip' });
    expect(r).toMatchObject({ family: 'unreadable' });
    expect(r.family === 'unreadable' && r.reason).toContain('mot de passe');
  });

  it('bombe ZIP : la décompression est plafonnée', () => {
    const zip = openZip(zipOf({ 'gros.txt': Buffer.alloc(8 * 1024 * 1024, 0x61) }))!;
    expect(zip.entries[0]).toMatchObject({ name: 'gros.txt', size: 8 * 1024 * 1024 });
    expect(zip.read('gros.txt', 1024 * 1024)).toBeNull();
    expect(zip.read('gros.txt', 16 * 1024 * 1024)?.length).toBe(8 * 1024 * 1024);
    // Taille annoncée mensongère : le plafond s'applique à la décompression réelle.
    const lying = zipOf({ 'gros.txt': Buffer.alloc(4 * 1024 * 1024, 0x61) });
    const dir = lying.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    lying.writeUInt32LE(10, dir + 24);
    expect(openZip(lying)!.read('gros.txt', 1024 * 1024)).toBeNull();
    expect(openZip(Buffer.from('pas un zip du tout, juste du texte'))).toBeNull();
  });

  it('TAR.GZ : liste et contenu', async () => {
    const header = Buffer.alloc(512);
    header.write('lisezmoi.txt', 0);
    header.write('0000644\0', 100);
    const body = Buffer.from('Bonjour depuis une archive tar.');
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('0', 156);
    header.write('ustar\0', 257);
    const tar = Buffer.concat([header, body, Buffer.alloc(512 - body.length), Buffer.alloc(1024)]);
    const r = await readFileContent(gzipSync(tar), { name: 'a.tar.gz' });
    expect(r).toMatchObject({ family: 'text', label: 'archive TAR' });
    expect(textOf(r)).toContain(
      '=== lisezmoi.txt (fichier texte) ===\nBonjour depuis une archive tar.',
    );
  });
});

describe('dates Excel', () => {
  it('calendriers 1900 et 1904, heure seule', () => {
    expect(excelDate(46053)).toBe('31/01/2026');
    expect(excelDate(46082.6041666667)).toBe('01/03/2026 14:30');
    expect(excelDate(0.75)).toBe('18:00');
    expect(excelDate(44591, true)).toBe('31/01/2026');
  });
});
