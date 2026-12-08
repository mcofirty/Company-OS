import { gunzipSync } from 'node:zlib';
import { simpleParser } from 'mailparser';
import { openZip, type ZipArchive } from './zip';

/**
 * Lecture du contenu d'un fichier reçu par messagerie (ADR-088) : nature réelle du fichier
 * (signature binaire avant le type annoncé) puis, pour les documents, texte extrait sans
 * dépendance : Word, Excel, PowerPoint, OpenDocument, EPUB, RTF, HTML, e-mail, texte et code,
 * archives ZIP/TAR. Images, PDF, audio et vidéo sont seulement identifiés : le cœur de messagerie
 * les transmet au modèle (image, PDF) ou au module média (transcription, images de la vidéo).
 * Le contenu est une donnée non fiable : tailles plafonnées, aucune exécution.
 */
export type FileReading =
  | { family: 'image'; mime: string; /** Lisible tel quel par le modèle. */ native: boolean }
  | { family: 'pdf' }
  | { family: 'audio'; mime: string }
  | { family: 'video'; mime: string }
  | {
      family: 'text';
      /** Nature lisible : « document Word », « tableur Excel »… */
      label: string;
      text: string;
      truncated: boolean;
      /** Extraction approximative (ancien format binaire). */
      approximate: boolean;
    }
  | { family: 'unreadable'; label: string; reason: string };

export interface FileMeta {
  name?: string;
  mime?: string;
  /** Nature annoncée par le canal (prioritaire pour distinguer audio et vidéo). */
  hint?: 'audio' | 'video' | 'image';
}

export const MAX_DOC_CHARS = 80_000;
const MAX_ENTRY_BYTES = 30 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 12;

/* ---------- utilitaires ---------- */

/** Tampon de sortie plafonné : note la troncature au lieu de dépasser le budget. */
class Out {
  private parts: string[] = [];
  private len = 0;
  truncated = false;
  constructor(private readonly max: number) {}
  get full(): boolean {
    return this.len >= this.max;
  }
  get room(): number {
    return this.max - this.len;
  }
  push(s: string): void {
    if (!s) return;
    if (this.full) {
      this.truncated = true;
      return;
    }
    if (s.length > this.room) {
      this.parts.push(s.slice(0, this.room));
      this.len = this.max;
      this.truncated = true;
    } else {
      this.parts.push(s);
      this.len += s.length;
    }
  }
  toString(): string {
    return tidy(this.parts.join(''));
  }
}

const tidy = (s: string): string =>
  s
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  agrave: 'à',
  acirc: 'â',
  ccedil: 'ç',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  ocirc: 'ô',
  ouml: 'ö',
  icirc: 'î',
  iuml: 'ï',
  Eacute: 'É',
  Egrave: 'È',
  Agrave: 'À',
  Ccedil: 'Ç',
  oelig: 'œ',
  OElig: 'Œ',
  euro: '€',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  copy: '©',
  reg: '®',
  deg: '°',
  middot: '·',
  bull: '•',
  times: '×',
};
export const decodeEntities = (s: string): string =>
  s.includes('&')
    ? s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (m, e: string) => {
        if (e[0] === '#') {
          const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
          return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        }
        return ENTITIES[e] ?? m;
      })
    : s;

type Tok =
  | { kind: 'open' | 'close' | 'empty'; name: string; attrs: string }
  | { kind: 'text'; text: string };

/** Découpage XML tolérant (balises et texte) : suffisant pour extraire le texte des formats bureautiques. */
function* xmlTokens(xml: string): Generator<Tok> {
  const re =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<[?!][^>]*>|<(\/?)([^\s>/]+)([^>]*?)(\/?)>|([^<]+)|</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[1] !== undefined) yield { kind: 'text', text: m[1] };
    else if (m[3] !== undefined) {
      yield {
        kind: m[2] ? 'close' : m[5] ? 'empty' : 'open',
        name: m[3],
        attrs: m[4] ?? '',
      };
    } else if (m[6] !== undefined) yield { kind: 'text', text: decodeEntities(m[6]) };
  }
}

const attr = (attrs: string, name: string): string | null => {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? decodeEntities(m[1]!) : null;
};

const extOf = (name?: string): string => {
  const m = /\.([a-z0-9]{1,8})$/i.exec(name ?? '');
  return m ? m[1]!.toLowerCase() : '';
};

/* ---------- texte brut ---------- */

/** Décodage d'un fichier texte : UTF-8, UTF-16 (BOM), sinon Windows-1252 (exports bureautiques). */
export function decodeText(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  const body =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return new TextDecoder('windows-1252').decode(body);
  }
}

/** Vrai si le début du fichier ressemble à du texte (pas d'octet nul, très peu de caractères de contrôle). */
export function looksLikeText(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  if (bytes.length >= 2) {
    const bom = (bytes[0]! << 8) | bytes[1]!;
    if (bom === 0xfffe || bom === 0xfeff) return true;
  }
  const sample = bytes.subarray(0, 8192);
  let control = 0;
  for (const b of sample) {
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) control++;
  }
  return control / sample.length < 0.01;
}

const TEXT_LABELS: Record<string, string> = {
  csv: 'tableau CSV',
  tsv: 'tableau TSV',
  json: 'fichier JSON',
  jsonl: 'fichier JSON',
  ndjson: 'fichier JSON',
  xml: 'fichier XML',
  yaml: 'fichier de configuration',
  yml: 'fichier de configuration',
  toml: 'fichier de configuration',
  ini: 'fichier de configuration',
  md: 'fichier texte',
  markdown: 'fichier texte',
  txt: 'fichier texte',
  log: 'journal',
  srt: 'sous-titres',
  vtt: 'sous-titres',
  ics: 'invitation de calendrier',
  vcf: 'fiche contact',
  sql: 'script SQL',
  svg: 'image vectorielle (code SVG)',
};
const CODE_EXT = new Set(
  'py js mjs cjs ts tsx jsx java c h cpp hpp cc cs go rs rb php swift kt kts sh bash zsh bat ps1 css scss less vue svelte r m tex lua pl dart ipynb gradle properties conf cfg env dockerfile makefile'.split(
    ' ',
  ),
);
const textLabel = (ext: string): string =>
  TEXT_LABELS[ext] ?? (CODE_EXT.has(ext) ? `fichier de code (.${ext})` : 'fichier texte');

/* ---------- HTML ---------- */

export function htmlToText(html: string): string {
  const body = html
    .replace(/<(script|style|head|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|ul|ol|table|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n');
  return decodeEntities(body);
}

/* ---------- RTF ---------- */

const CP1252 = new TextDecoder('windows-1252').decode(
  Uint8Array.from({ length: 256 }, (_, i) => i),
);
const RTF_SKIP = new Set(
  'fonttbl colortbl stylesheet info pict object header footer headerl headerr headerf footerl footerr footerf themedata colorschememapping latentstyles datastore generator listtable listoverridetable rsidtbl xmlnstbl fldinst pntext listtext revtbl filetbl'.split(
    ' ',
  ),
);
const RTF_CHARS: Record<string, string> = {
  par: '\n',
  line: '\n',
  sect: '\n',
  page: '\n',
  row: '\n',
  tab: '\t',
  cell: ' | ',
  emdash: '—',
  endash: '–',
  lquote: '‘',
  rquote: '’',
  ldblquote: '“',
  rdblquote: '”',
  bullet: '•',
  emspace: ' ',
  enspace: ' ',
};

function rtfToText(src: string, out: Out): void {
  const stack: { skip: boolean; uc: number }[] = [];
  let skip = false;
  let uc = 1;
  let pending = 0; // caractères de repli à ignorer après \uN
  const emit = (s: string): void => {
    if (pending > 0) {
      pending--;
      return;
    }
    if (!skip) out.push(s);
  };
  let i = 0;
  while (i < src.length && !out.full) {
    const c = src[i]!;
    if (c === '{') {
      stack.push({ skip, uc });
      i++;
    } else if (c === '}') {
      const s = stack.pop();
      if (s) ({ skip, uc } = s);
      i++;
    } else if (c === '\\') {
      const n = src[i + 1] ?? '';
      if (n === "'") {
        const code = parseInt(src.slice(i + 2, i + 4), 16);
        if (!Number.isNaN(code)) emit(CP1252[code] ?? '');
        i += 4;
      } else if (n === '*') {
        skip = true;
        i += 2;
      } else if (n === '\\' || n === '{' || n === '}') {
        emit(n);
        i += 2;
      } else if (n === '~') {
        emit(' ');
        i += 2;
      } else if (n === '_') {
        emit('-');
        i += 2;
      } else if (n === '\n' || n === '\r') {
        emit('\n');
        i += 2;
      } else if (/[a-zA-Z]/.test(n)) {
        const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(src.slice(i + 1, i + 48));
        if (!m) {
          i += 2;
          continue;
        }
        const word = m[1]!;
        const param = m[2] !== undefined ? Number(m[2]) : null;
        i += 1 + m[0].length;
        if (word === 'u' && param !== null) {
          if (!skip) out.push(String.fromCharCode(param < 0 ? param + 65536 : param));
          pending = uc;
        } else if (word === 'uc' && param !== null) uc = param;
        else if (word === 'bin' && param !== null) i += Math.max(0, param);
        else if (RTF_SKIP.has(word)) skip = true;
        else if (RTF_CHARS[word]) emit(RTF_CHARS[word]);
      } else i += 2;
    } else {
      if (c !== '\r' && c !== '\n') emit(c);
      i++;
    }
  }
}

/* ---------- Word (.docx) ---------- */

function wordXml(xml: string, out: Out): void {
  const src = xml.replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/g, '');
  let inText = false;
  let para = '';
  let prefix = '';
  let cells = 0;
  for (const t of xmlTokens(src)) {
    if (out.full) break;
    if (t.kind === 'text') {
      if (inText) para += t.text;
      continue;
    }
    const opening = t.kind !== 'close';
    switch (t.name) {
      case 'w:t':
        inText = t.kind === 'open';
        break;
      case 'w:tab':
        if (opening) para += '\t';
        break;
      case 'w:br':
      case 'w:cr':
        if (opening) para += '\n';
        break;
      case 'w:noBreakHyphen':
        if (opening) para += '-';
        break;
      case 'w:pStyle':
        if (opening) {
          const style = attr(t.attrs, 'w:val') ?? '';
          if (/^(heading|titre|title)/i.test(style)) prefix = '# ';
          else if (/^(list|paragraphedeliste)/i.test(style)) prefix = '• ';
        }
        break;
      case 'w:numPr':
        if (opening && !prefix) prefix = '• ';
        break;
      case 'w:p':
        if (t.kind === 'open') {
          para = '';
          prefix = '';
        } else if (t.kind === 'close') {
          if (para.trim()) out.push(prefix + para);
          out.push(cells > 0 ? ' ' : '\n');
          para = '';
        }
        break;
      case 'w:tc':
        if (t.kind === 'open') cells++;
        else if (t.kind === 'close') {
          cells = Math.max(0, cells - 1);
          out.push(' | ');
        }
        break;
      case 'w:tr':
        if (t.kind === 'close') out.push('\n');
        break;
      default:
    }
  }
}

function docxText(zip: ZipArchive, out: Out): void {
  const main = zip.read('word/document.xml', MAX_ENTRY_BYTES);
  if (main) wordXml(main.toString('utf8'), out);
  for (const [file, title] of [
    ['word/footnotes.xml', 'Notes de bas de page'],
    ['word/endnotes.xml', 'Notes de fin'],
    ['word/comments.xml', 'Commentaires'],
  ] as const) {
    if (out.full) break;
    const extra = zip.read(file, MAX_ENTRY_BYTES);
    if (!extra) continue;
    const sub = new Out(Math.min(out.room, 20_000));
    wordXml(extra.toString('utf8'), sub);
    const text = sub.toString();
    if (text) out.push(`\n\n— ${title} —\n${text}`);
  }
}

/* ---------- Excel (.xlsx) ---------- */

const colIndex = (ref: string): number => {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
};
const DATE_FMT_IDS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53]);
const TIME_FMT_IDS = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47]);
type CellFmt = 'date' | 'time' | 'percent' | null;

function xlsxFormats(zip: ZipArchive): CellFmt[] {
  const raw = zip.read('xl/styles.xml', MAX_ENTRY_BYTES)?.toString('utf8');
  if (!raw) return [];
  const custom = new Map<number, CellFmt>();
  for (const m of raw.matchAll(/<(?:\w+:)?numFmt\b([^>]*)>/g)) {
    const id = Number(attr(m[1]!, 'numFmtId'));
    const code = (attr(m[1]!, 'formatCode') ?? '')
      .replace(/"[^"]*"/g, '')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/\\./g, '');
    custom.set(
      id,
      /%/.test(code)
        ? 'percent'
        : /[dy]/i.test(code)
          ? 'date'
          : /[hs]/i.test(code)
            ? 'time'
            : /m/i.test(code)
              ? 'date'
              : null,
    );
  }
  const xfs = /<(?:\w+:)?cellXfs\b[\s\S]*?<\/(?:\w+:)?cellXfs>/.exec(raw)?.[0] ?? '';
  return [...xfs.matchAll(/<(?:\w+:)?xf\b([^>]*)>/g)].map((m) => {
    const id = Number(attr(m[1]!, 'numFmtId') ?? 0);
    if (custom.has(id)) return custom.get(id)!;
    if (DATE_FMT_IDS.has(id)) return 'date';
    if (TIME_FMT_IDS.has(id)) return 'time';
    return id === 9 || id === 10 ? 'percent' : null;
  });
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
/** Numéro de série Excel → date lisible (JJ/MM/AAAA, heure si présente). */
export function excelDate(serial: number, date1904 = false, timeOnly = false): string {
  // 1970-01-01 = jour 25 569 (calendrier 1900, le plus courant) ou 24 107 (calendrier 1904).
  const d = new Date(Math.round((serial - (date1904 ? 24107 : 25569)) * 864e5));
  if (Number.isNaN(d.getTime())) return String(serial);
  const time = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  if (timeOnly || serial < 1) return time;
  const day = `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
  return serial % 1 > 1 / 86400 ? `${day} ${time}` : day;
}
const cleanNumber = (raw: string): string => {
  const n = Number(raw);
  return Number.isFinite(n) ? String(parseFloat(n.toPrecision(12))) : raw;
};
const sharedText = (xml: string): string =>
  [
    ...xml
      .replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '')
      .matchAll(/<(?:\w+:)?t\b[^>]*>([^<]*)<\/(?:\w+:)?t>/g),
  ]
    .map((m) => decodeEntities(m[1]!))
    .join('');

function xlsxText(zip: ZipArchive, out: Out): void {
  const workbook = zip.read('xl/workbook.xml', MAX_ENTRY_BYTES)?.toString('utf8') ?? '';
  const rels = zip.read('xl/_rels/workbook.xml.rels', MAX_ENTRY_BYTES)?.toString('utf8') ?? '';
  const targets = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b([^>]*)>/g)) {
    const id = attr(m[1]!, 'Id');
    const target = attr(m[1]!, 'Target');
    if (id && target) targets.set(id, target.replace(/^\/?(xl\/)?/, 'xl/'));
  }
  const date1904 = /<(?:\w+:)?workbookPr\b[^>]*date1904="(1|true)"/.test(workbook);
  const sheets = [...workbook.matchAll(/<(?:\w+:)?sheet\b([^>]*)>/g)].map((m, i) => ({
    name: attr(m[1]!, 'name') ?? `Feuille ${i + 1}`,
    hidden: (attr(m[1]!, 'state') ?? 'visible') !== 'visible',
    file: targets.get(attr(m[1]!, 'r:id') ?? '') ?? `xl/worksheets/sheet${i + 1}.xml`,
  }));
  const sstRaw = zip.read('xl/sharedStrings.xml', MAX_ENTRY_BYTES)?.toString('utf8') ?? '';
  const shared = [...sstRaw.matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)].map((m) =>
    sharedText(m[1]!),
  );
  const formats = xlsxFormats(zip);

  for (const sheet of sheets) {
    if (out.full) break;
    const xml = zip.read(sheet.file, MAX_ENTRY_BYTES)?.toString('utf8');
    if (!xml) continue;
    out.push(`\n\n— Feuille « ${sheet.name} »${sheet.hidden ? ' (masquée)' : ''} —\n`);
    let rows = 0;
    for (const r of xml.matchAll(/<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
      if (out.full) break;
      const cells: string[] = [];
      let next = 0;
      for (const c of r[1]!.matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
        const ref = attr(c[1]!, 'r');
        const col = ref ? colIndex(ref) : next;
        next = col + 1;
        const body = c[2] ?? '';
        const type = attr(c[1]!, 't') ?? 'n';
        const v = /<(?:\w+:)?v\b[^>]*>([^<]*)<\/(?:\w+:)?v>/.exec(body)?.[1];
        let value: string;
        if (type === 'inlineStr') value = sharedText(body);
        else if (v === undefined || v === '') {
          // Formule sans valeur calculée (fichier jamais ouvert dans un tableur) : on la montre.
          const f = /<(?:\w+:)?f\b[^>]*>([^<]*)<\/(?:\w+:)?f>/.exec(body)?.[1];
          value = f ? `=${decodeEntities(f)}` : '';
        } else if (type === 's') value = shared[Number(v)] ?? '';
        else if (type === 'b') value = v === '1' ? 'VRAI' : 'FAUX';
        else if (type === 'str' || type === 'e') value = decodeEntities(v);
        else {
          const fmt = formats[Number(attr(c[1]!, 's') ?? -1)] ?? null;
          const n = Number(v);
          if (fmt === 'date' && Number.isFinite(n)) value = excelDate(n, date1904);
          else if (fmt === 'time' && Number.isFinite(n)) value = excelDate(n, date1904, true);
          else if (fmt === 'percent' && Number.isFinite(n))
            value = `${cleanNumber(String(n * 100))} %`;
          else value = cleanNumber(v);
        }
        if (col >= 0 && col < 200 && value) cells[col] = value.replace(/\s*\n\s*/g, ' ').trim();
      }
      if (cells.length === 0) continue;
      const line = Array.from(cells, (x) => x ?? '').join(' | ');
      out.push(`${line}\n`);
      rows++;
    }
    if (rows === 0) out.push('(feuille vide)\n');
  }
}

/* ---------- PowerPoint (.pptx) ---------- */

function drawingText(xml: string): string {
  let text = '';
  let inText = false;
  let skipField = false;
  for (const t of xmlTokens(xml)) {
    if (t.kind === 'text') {
      if (inText && !skipField) text += t.text;
      continue;
    }
    switch (t.name) {
      case 'a:t':
        inText = t.kind === 'open';
        break;
      case 'a:fld':
        // Numéro de diapositive et date automatiques : sans intérêt.
        skipField = t.kind === 'open' && /slidenum|datetime/.test(attr(t.attrs, 'type') ?? '');
        break;
      case 'a:br':
        text += '\n';
        break;
      case 'a:tab':
        text += '\t';
        break;
      case 'a:p':
        if (t.kind === 'close') text += '\n';
        break;
      case 'a:tc':
        if (t.kind === 'close') text += ' | ';
        break;
      default:
    }
  }
  return tidy(text.replace(/\n \| /g, ' | ').replace(/\n+( \| )/g, '$1'));
}

const relTargets = (xml: string, base: string): Map<string, { type: string; target: string }> => {
  const map = new Map<string, { type: string; target: string }>();
  for (const m of xml.matchAll(/<Relationship\b([^>]*)>/g)) {
    const id = attr(m[1]!, 'Id');
    const target = attr(m[1]!, 'Target');
    if (!id || !target) continue;
    // Chemin relatif au dossier de la partie (« ../notesSlides/x.xml »).
    const parts = (target.startsWith('/') ? target.slice(1) : `${base}/${target}`).split('/');
    const path: string[] = [];
    for (const part of parts) {
      if (part === '..') path.pop();
      else if (part && part !== '.') path.push(part);
    }
    map.set(id, { type: attr(m[1]!, 'Type') ?? '', target: path.join('/') });
  }
  return map;
};

function pptxText(zip: ZipArchive, out: Out): void {
  const pres = zip.read('ppt/presentation.xml', MAX_ENTRY_BYTES)?.toString('utf8') ?? '';
  const rels = relTargets(
    zip.read('ppt/_rels/presentation.xml.rels', MAX_ENTRY_BYTES)?.toString('utf8') ?? '',
    'ppt',
  );
  let slides = [...pres.matchAll(/<p:sldId\b([^>]*)>/g)]
    .map((m) => rels.get(attr(m[1]!, 'r:id') ?? '')?.target)
    .filter((x): x is string => Boolean(x));
  if (slides.length === 0) {
    const num = (n: string): number => Number(/(\d+)\.xml$/.exec(n)?.[1] ?? 0);
    slides = zip.entries
      .map((e) => e.name)
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => num(a) - num(b));
  }
  slides.forEach((file, i) => {
    if (out.full) return;
    const xml = zip.read(file, MAX_ENTRY_BYTES)?.toString('utf8');
    if (!xml) return;
    out.push(`\n\n— Diapositive ${i + 1} —\n${drawingText(xml) || '(sans texte)'}`);
    const dir = file.slice(0, file.lastIndexOf('/'));
    const base = file.slice(file.lastIndexOf('/') + 1);
    const own = relTargets(
      zip.read(`${dir}/_rels/${base}.rels`, MAX_ENTRY_BYTES)?.toString('utf8') ?? '',
      dir,
    );
    for (const r of own.values()) {
      if (!r.type.endsWith('/notesSlide')) continue;
      const notes = drawingText(zip.read(r.target, MAX_ENTRY_BYTES)?.toString('utf8') ?? '');
      if (notes) out.push(`\nNotes : ${notes}`);
    }
  });
}

/* ---------- OpenDocument (.odt, .ods, .odp) ---------- */

function odfText(zip: ZipArchive, out: Out): void {
  const xml = zip.read('content.xml', MAX_ENTRY_BYTES)?.toString('utf8') ?? '';
  const body = /<office:body\b[\s\S]*<\/office:body>/.exec(xml)?.[0] ?? xml;
  let depth = 0;
  let cell = 0;
  let auto = 0; // champs automatiques (numéro de page, date) : sans intérêt
  let notes = false; // notes de l'orateur : étiquetées seulement si elles existent
  for (const t of xmlTokens(body)) {
    if (out.full) break;
    if (t.kind === 'text') {
      if (depth > 0 && auto === 0 && t.text) {
        if (notes) out.push('Notes : ');
        notes = false;
        out.push(t.text);
      }
      continue;
    }
    switch (t.name) {
      case 'text:page-number':
      case 'text:page-count':
      case 'text:date':
      case 'text:time':
        if (t.kind === 'open') auto++;
        else if (t.kind === 'close') auto = Math.max(0, auto - 1);
        break;
      case 'presentation:notes':
        notes = t.kind === 'open';
        break;
      case 'text:p':
      case 'text:h':
        if (t.kind === 'open') {
          depth++;
          if (t.name === 'text:h') out.push('# ');
        } else if (t.kind === 'close') {
          depth = Math.max(0, depth - 1);
          if (depth === 0) out.push(cell > 0 ? ' ' : '\n');
        }
        break;
      case 'text:tab':
        out.push('\t');
        break;
      case 'text:line-break':
        out.push('\n');
        break;
      case 'text:s':
        out.push(' '.repeat(Math.min(Number(attr(t.attrs, 'text:c') ?? 1) || 1, 20)));
        break;
      case 'text:list-item':
        if (t.kind === 'open') out.push('• ');
        break;
      case 'table:table':
        if (t.kind === 'open') out.push(`\n— ${attr(t.attrs, 'table:name') ?? 'Tableau'} —\n`);
        break;
      case 'table:table-cell':
        if (t.kind === 'open') cell++;
        else if (t.kind === 'close') {
          cell = Math.max(0, cell - 1);
          out.push(' | ');
        } else out.push(' | ');
        break;
      case 'table:table-row':
        if (t.kind === 'close') out.push('\n');
        break;
      case 'draw:page':
        if (t.kind === 'open') out.push(`\n\n— ${attr(t.attrs, 'draw:name') ?? 'Diapositive'} —\n`);
        break;
      default:
    }
  }
}
/** Lignes de tableur vides (« | | | ») : retirées, cellules vides de fin de ligne aussi. */
const trimTableLines = (s: string): string =>
  s
    .split('\n')
    .map((l) => l.replace(/[ \t]+\|/g, ' |').replace(/(\s*\|\s*)+$/g, ''))
    .join('\n');

/* ---------- EPUB ---------- */

function epubText(zip: ZipArchive, out: Out): void {
  const container = zip.read('META-INF/container.xml')?.toString('utf8') ?? '';
  const opfPath = /full-path="([^"]+)"/.exec(container)?.[1] ?? '';
  const opf = zip.read(opfPath, MAX_ENTRY_BYTES)?.toString('utf8') ?? '';
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const items = new Map<string, string>();
  for (const m of opf.matchAll(/<(?:\w+:)?item\b([^>]*)>/g)) {
    const id = attr(m[1]!, 'id');
    const href = attr(m[1]!, 'href');
    if (id && href) items.set(id, base + decodeURIComponent(href));
  }
  let files = [...opf.matchAll(/<(?:\w+:)?itemref\b([^>]*)>/g)]
    .map((m) => items.get(attr(m[1]!, 'idref') ?? ''))
    .filter((x): x is string => Boolean(x));
  if (files.length === 0) {
    files = zip.entries.map((e) => e.name).filter((n) => /\.x?html?$/i.test(n));
  }
  const title = /<dc:title\b[^>]*>([^<]*)</.exec(opf)?.[1];
  if (title && !/^unknown/i.test(title)) out.push(`# ${decodeEntities(title)}\n\n`);
  for (const f of files) {
    if (out.full) break;
    const html = zip.read(f, MAX_ENTRY_BYTES)?.toString('utf8');
    if (html) out.push(`${tidy(htmlToText(html))}\n\n`);
  }
}

/* ---------- anciens formats binaires (.doc, .ppt, .msg) ---------- */

// Marques internes de Word : fin de cellule (0x07), saut de ligne (0x0b), saut de page (0x0c).
const markOk = (c: number): boolean => c === 0x07 || (c >= 0x09 && c <= 0x0d);
const wideOk = (c: number): boolean =>
  markOk(c) ||
  (c >= 0x20 && c <= 0x7e) ||
  (c >= 0xa0 && c <= 0x24f) ||
  (c >= 0x370 && c <= 0x6ff) ||
  (c >= 0x2010 && c <= 0x203a) ||
  c === 0x20ac;
const narrowOk = (b: number): boolean =>
  markOk(b) ||
  (b >= 0x20 && b <= 0x7e) ||
  b >= 0xa0 ||
  b === 0x80 ||
  b === 0x85 ||
  b === 0x8c ||
  b === 0x9c ||
  (b >= 0x91 && b <= 0x97);
const CELL_MARK = String.fromCharCode(7);
/** Noms de styles, polices et gabarits enregistrés dans le fichier : pas du contenu. */
const LEGACY_NOISE =
  /^(heading \d|list |body text|default paragraph|intense |subtle |macro text|index heading|header and footer|normal|subtitle|caption|times new roman|arial|calibri|cambria|courier|symbol|wingdings|liberation |wenquanyi|microsoft |ms powerpoint|generated (by|using)|click to edit|current user|powerpoint document|on-screen show|\w+ (outline )?level$|summaryinformation|documentsummaryinformation|worddocument|root entry|appversion|presentationformat|pictures$|dejavu |word\.document)/i;
/** Passage plausible de texte rédigé : surtout des lettres et des espaces, sans répétitions binaires. */
const proseLike = (s: string): boolean => {
  const letters = s.match(/[\p{L}\p{N} ,.;:'’()|\-\n\t]/gu)?.length ?? 0;
  return (
    letters / s.length >= 0.85 &&
    /\p{L}{3}/u.test(s) &&
    !/([^\s.\d|])\1\1/.test(s) &&
    !LEGACY_NOISE.test(s)
  );
};

/** Texte récupéré au mieux dans un ancien fichier Office (chaînes 8 bits et UTF-16). */
export function legacyStrings(
  bytes: Buffer,
  maxChars: number,
  mode: 'doc' | 'ppt' = 'doc',
): string {
  const found: { at: number; text: string }[] = [];
  const MIN = 8;
  // UTF-16LE (alignements pair et impair).
  for (const start of [0, 1]) {
    let run = '';
    let at = 0;
    for (let i = start; i + 1 < bytes.length; i += 2) {
      const c = bytes[i]! | (bytes[i + 1]! << 8);
      if (wideOk(c)) {
        if (!run) at = i;
        run += String.fromCharCode(c);
      } else {
        if (run.length >= MIN) found.push({ at, text: run });
        run = '';
      }
    }
    if (run.length >= MIN) found.push({ at, text: run });
  }
  // 8 bits (Windows-1252).
  let s = -1;
  for (let i = 0; i <= bytes.length; i++) {
    const ok = i < bytes.length && narrowOk(bytes[i]!);
    if (ok && s < 0) s = i;
    else if (!ok && s >= 0) {
      if (i - s >= MIN) {
        found.push({ at: s, text: new TextDecoder('windows-1252').decode(bytes.subarray(s, i)) });
      }
      s = -1;
    }
  }
  const out = new Out(maxChars);
  const seen = new Set<string>();
  for (const f of found.sort((a, b) => a.at - b.at)) {
    const text = f.text
      .replaceAll(`${CELL_MARK}${CELL_MARK}`, '\n')
      .replaceAll(CELL_MARK, ' | ')
      .replaceAll('\v', '\n')
      .replaceAll('\f', '\n')
      .replaceAll('\r', '\n')
      .trim();
    if (text.length < MIN || !proseLike(text) || seen.has(text)) continue;
    // Word range le texte en gros blocs : une ligne courte isolée est un nom de style ou de police.
    if (mode === 'doc' && text.length < 60 && !text.includes('\n')) continue;
    seen.add(text);
    out.push(`${text}\n`);
    if (out.full) break;
  }
  return trimTableLines(out.toString());
}

/* ---------- archives ---------- */

const sizeLabel = (n: number): string =>
  n >= 1024 * 1024
    ? `${(n / 1024 / 1024).toFixed(1)} Mo`
    : `${Math.max(1, Math.round(n / 1024))} Ko`;

interface ArchiveFile {
  name: string;
  size: number;
  read: () => Buffer | null;
}

async function archiveText(files: ArchiveFile[], out: Out, depth: number): Promise<void> {
  const real = files.filter(
    (f) => !f.name.endsWith('/') && !/(^|\/)(__MACOSX\/|\.DS_Store$)/.test(f.name),
  );
  out.push(`${real.length} fichier(s) dans l’archive :\n`);
  for (const f of real.slice(0, 200)) out.push(`• ${f.name} (${sizeLabel(f.size)})\n`);
  if (real.length > 200) out.push(`… et ${real.length - 200} autre(s)\n`);
  if (depth > 0) return;
  let read = 0;
  for (const f of real) {
    if (out.full || read >= MAX_ARCHIVE_FILES) break;
    if (f.size > MAX_ENTRY_BYTES) continue;
    const bytes = f.read();
    if (!bytes) continue;
    const inner = await readFileContent(
      bytes,
      { name: f.name },
      Math.min(out.room, 30_000),
      depth + 1,
    );
    if (inner.family !== 'text' || !inner.text) continue;
    out.push(`\n\n=== ${f.name} (${inner.label}) ===\n${inner.text}`);
    read++;
  }
}

function tarFiles(buf: Buffer): ArchiveFile[] | null {
  if (buf.length < 512 || buf.subarray(257, 262).toString('latin1') !== 'ustar') return null;
  const files: ArchiveFile[] = [];
  let p = 0;
  while (p + 512 <= buf.length && files.length < 5000) {
    const h = buf.subarray(p, p + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, b: number): string =>
      h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8) || 0;
    const type = str(156, 157) || '0';
    const prefix = str(345, 500);
    const name = (prefix ? `${prefix}/` : '') + str(0, 100);
    const start = p + 512;
    if (type === '0' || type === '') {
      files.push({ name, size, read: () => Buffer.from(buf.subarray(start, start + size)) });
    }
    p = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

/* ---------- nature du fichier ---------- */

const IMAGE_NATIVE = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const IMAGE_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heic',
  avif: 'image/avif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  bmp: 'image/bmp',
};
const AUDIO_EXT: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  amr: 'audio/amr',
  wma: 'audio/x-ms-wma',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
};
const VIDEO_EXT: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  '3gp': 'video/3gpp',
  wmv: 'video/x-ms-wmv',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  ts: 'video/mp2t',
};

const ascii = (b: Buffer, from: number, to: number): string =>
  b.subarray(from, to).toString('latin1');

/** Nature d'un média d'après sa signature binaire (null : ce n'est pas un média reconnu). */
function sniffMedia(b: Buffer, meta: FileMeta): FileReading | null {
  const declared = (meta.mime ?? '').toLowerCase();
  const wantsAudio = meta.hint === 'audio' || declared.startsWith('audio/');
  const wantsVideo = meta.hint === 'video' || declared.startsWith('video/');
  if (b.length < 12) return null;
  if (ascii(b, 0, 5) === '%PDF-') return { family: 'pdf' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
    return { family: 'image', mime: 'image/jpeg', native: true };
  if (b.readUInt32BE(0) === 0x89504e47) return { family: 'image', mime: 'image/png', native: true };
  if (ascii(b, 0, 4) === 'GIF8') return { family: 'image', mime: 'image/gif', native: true };
  if (ascii(b, 0, 4) === 'RIFF') {
    const kind = ascii(b, 8, 12);
    if (kind === 'WEBP') return { family: 'image', mime: 'image/webp', native: true };
    if (kind === 'WAVE') return { family: 'audio', mime: 'audio/wav' };
    if (kind === 'AVI ') return { family: 'video', mime: 'video/x-msvideo' };
  }
  if (ascii(b, 0, 4) === 'II*\0' || ascii(b, 0, 4) === 'MM\0*')
    return { family: 'image', mime: 'image/tiff', native: false };
  if (ascii(b, 4, 8) === 'ftyp') {
    const brand = ascii(b, 8, 12);
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand))
      return { family: 'image', mime: 'image/heic', native: false };
    if (/^avi[fs]$/.test(brand)) return { family: 'image', mime: 'image/avif', native: false };
    if (/^M4[AB] $/.test(brand) || (wantsAudio && !wantsVideo))
      return { family: 'audio', mime: 'audio/mp4' };
    return { family: 'video', mime: brand === 'qt  ' ? 'video/quicktime' : 'video/mp4' };
  }
  if (b.readUInt32BE(0) === 0x1a45dfa3)
    return wantsAudio && !wantsVideo
      ? { family: 'audio', mime: 'audio/webm' }
      : { family: 'video', mime: 'video/webm' };
  if (ascii(b, 0, 4) === 'OggS')
    return wantsVideo
      ? { family: 'video', mime: 'video/ogg' }
      : { family: 'audio', mime: 'audio/ogg' };
  if (ascii(b, 0, 3) === 'ID3') return { family: 'audio', mime: 'audio/mpeg' };
  if (ascii(b, 0, 4) === 'fLaC') return { family: 'audio', mime: 'audio/flac' };
  if (ascii(b, 0, 5) === '#!AMR') return { family: 'audio', mime: 'audio/amr' };
  if (ascii(b, 0, 4) === 'FORM' && ascii(b, 8, 12) === 'AIFF')
    return { family: 'audio', mime: 'audio/aiff' };
  return null;
}

const unreadable = (label: string, reason: string): FileReading => ({
  family: 'unreadable',
  label,
  reason,
});
const textResult = (label: string, out: Out, approximate = false): FileReading => {
  const text = trimTableLines(out.toString());
  return text
    ? { family: 'text', label, text: tidy(text), truncated: out.truncated, approximate }
    : unreadable(label, 'Je n’y trouve aucun texte lisible.');
};

/**
 * Nature et contenu lisible d'un fichier. `maxChars` plafonne le texte extrait (le reste est
 * signalé par `truncated`).
 */
export async function readFileContent(
  bytes: Buffer,
  meta: FileMeta = {},
  maxChars = MAX_DOC_CHARS,
  depth = 0,
): Promise<FileReading> {
  const ext = extOf(meta.name);
  const declared = (meta.mime ?? '').toLowerCase().split(';')[0]!.trim();
  if (bytes.length === 0) return unreadable('fichier vide', 'Le fichier est vide.');

  const media = sniffMedia(bytes, meta);
  if (media) return media;
  const out = new Out(maxChars);

  // ZIP : documents Office / OpenDocument / EPUB, sinon archive.
  if (bytes.length > 4 && bytes.readUInt32LE(0) === 0x04034b50) {
    const zip = openZip(bytes);
    if (!zip) return unreadable('archive ZIP', 'L’archive est abîmée ou trop volumineuse.');
    const has = (n: string): boolean => zip.entries.some((e) => e.name === n);
    if (has('word/document.xml')) {
      docxText(zip, out);
      return textResult('document Word', out);
    }
    if (has('xl/workbook.xml')) {
      xlsxText(zip, out);
      return textResult('tableur Excel', out);
    }
    if (has('ppt/presentation.xml')) {
      pptxText(zip, out);
      return textResult('présentation PowerPoint', out);
    }
    if (has('content.xml') && has('META-INF/manifest.xml')) {
      odfText(zip, out);
      const kind = ext === 'ods' ? 'tableur' : ext === 'odp' ? 'présentation' : 'document';
      return textResult(`${kind} OpenDocument`, out);
    }
    if (has('META-INF/container.xml')) {
      epubText(zip, out);
      return textResult('livre numérique (EPUB)', out);
    }
    if (zip.entries.some((e) => e.encrypted)) {
      return unreadable('archive ZIP', 'L’archive est protégée par un mot de passe.');
    }
    await archiveText(
      zip.entries
        .filter((e) => !e.directory)
        .map((e) => ({
          name: e.name,
          size: e.size,
          read: () => zip.read(e.name, MAX_ENTRY_BYTES),
        })),
      out,
      depth,
    );
    return textResult('archive ZIP', out);
  }

  // Conteneur OLE : anciens formats Office, ou fichier Office protégé par mot de passe.
  if (bytes.length > 8 && bytes.readUInt32BE(0) === 0xd0cf11e0) {
    if (['docx', 'xlsx', 'pptx'].includes(ext)) {
      return unreadable('document protégé', 'Ce document est protégé par un mot de passe.');
    }
    if (ext === 'xls' || ext === 'xlt' || declared === 'application/vnd.ms-excel') {
      return unreadable(
        'ancien tableur Excel (.xls)',
        'Les chiffres de cet ancien format ne sont pas lisibles de façon fiable : enregistre-le en .xlsx (ou en PDF) et renvoie-le.',
      );
    }
    const label =
      ext === 'ppt' || ext === 'pps'
        ? 'ancienne présentation PowerPoint (.ppt)'
        : ext === 'msg'
          ? 'message Outlook (.msg)'
          : 'ancien document Word (.doc)';
    const text = legacyStrings(bytes, maxChars, ext === 'ppt' || ext === 'pps' ? 'ppt' : 'doc');
    return text
      ? { family: 'text', label, text, truncated: text.length >= maxChars, approximate: true }
      : unreadable(label, 'Enregistre-le en .docx ou en PDF et renvoie-le.');
  }

  if (ascii(bytes, 0, 5) === '{\\rtf') {
    rtfToText(bytes.toString('latin1'), out);
    return textResult('document RTF', out);
  }

  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    let inner: Buffer;
    try {
      inner = gunzipSync(bytes, { maxOutputLength: 60 * 1024 * 1024 });
    } catch {
      return unreadable('archive compressée', 'L’archive est abîmée ou trop volumineuse.');
    }
    const tar = tarFiles(inner);
    if (tar) {
      await archiveText(tar, out, depth);
      return textResult('archive TAR', out);
    }
    if (depth > 0) return unreadable('archive compressée', 'Archive imbriquée non lue.');
    return readFileContent(
      inner,
      { name: (meta.name ?? '').replace(/\.gz$/i, '') },
      maxChars,
      depth + 1,
    );
  }
  const tar = tarFiles(bytes);
  if (tar) {
    await archiveText(tar, out, depth);
    return textResult('archive TAR', out);
  }
  if (ascii(bytes, 0, 4) === 'Rar!' || ascii(bytes, 0, 6) === '7z\xbc\xaf\x27\x1c') {
    return unreadable(
      'archive compressée',
      'Je ne sais pas ouvrir ce type d’archive : envoie un .zip ou les fichiers directement.',
    );
  }

  // Média sans signature fiable : on se fie au type annoncé ou à l'extension.
  if (IMAGE_EXT[ext] && ext !== 'svg') {
    const mime = IMAGE_EXT[ext];
    return { family: 'image', mime, native: IMAGE_NATIVE.has(mime) };
  }
  if (meta.hint === 'audio' || declared.startsWith('audio/') || AUDIO_EXT[ext]) {
    return { family: 'audio', mime: AUDIO_EXT[ext] ?? (declared || 'audio/mpeg') };
  }
  if (meta.hint === 'video' || declared.startsWith('video/') || VIDEO_EXT[ext]) {
    return { family: 'video', mime: VIDEO_EXT[ext] ?? (declared || 'video/mp4') };
  }
  if (declared.startsWith('image/') && declared !== 'image/svg+xml') {
    return { family: 'image', mime: declared, native: IMAGE_NATIVE.has(declared) };
  }

  if (!looksLikeText(bytes)) {
    return unreadable(
      ext ? `fichier .${ext}` : 'fichier',
      'Je ne sais pas lire ce format : envoie-le en PDF, en image, en texte ou dans un format bureautique courant.',
    );
  }
  const raw = decodeText(bytes);
  if (ext === 'eml' || declared === 'message/rfc822') {
    try {
      const mail = await simpleParser(bytes, { skipImageLinks: true, skipTextToHtml: true });
      const who = (a: typeof mail.from | typeof mail.to): string =>
        (Array.isArray(a) ? a : a ? [a] : []).map((x) => x.text).join(', ');
      out.push(
        [
          `De : ${who(mail.from)}`,
          `À : ${who(mail.to)}`,
          `Objet : ${mail.subject ?? ''}`,
          mail.date
            ? `Date : ${mail.date.toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}`
            : '',
          mail.attachments.length
            ? `Pièces jointes : ${mail.attachments.map((a) => a.filename ?? 'sans nom').join(', ')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
      out.push(`\n\n${mail.text ?? (mail.html ? htmlToText(mail.html) : '')}`);
      return textResult('e-mail', out);
    } catch {
      // E-mail illisible : traité comme du texte brut ci-dessous.
    }
  }
  if (
    ext === 'html' ||
    ext === 'htm' ||
    ext === 'xhtml' ||
    /^\s*<(!doctype html|html)\b/i.test(raw)
  ) {
    out.push(htmlToText(raw));
    return textResult('page web (HTML)', out);
  }
  out.push(raw);
  return textResult(textLabel(ext), out);
}
