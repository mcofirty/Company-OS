import { inflateRawSync } from 'node:zlib';

/**
 * Lecteur ZIP minimal (répertoire central + entrées « stored » ou « deflate ») : suffit pour les
 * documents Office, OpenDocument, EPUB et les archives courantes, sans dépendance. Les tailles
 * annoncées ne sont jamais crues sur parole : la décompression est plafonnée (bombes ZIP).
 */
export interface ZipEntry {
  name: string;
  /** Taille décompressée annoncée (octets). */
  size: number;
  compressedSize: number;
  /** 0 = stocké, 8 = deflate. */
  method: number;
  encrypted: boolean;
  directory: boolean;
  /** Position de l'en-tête local. */
  offset: number;
}

export interface ZipArchive {
  entries: ZipEntry[];
  /** Contenu d'une entrée, ou null (absente, chiffrée, méthode inconnue, trop grosse, abîmée). */
  read(name: string, maxBytes?: number): Buffer | null;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const DEFAULT_MAX_ENTRY = 30 * 1024 * 1024;

export function openZip(buf: Buffer, maxEntries = 5000): ZipArchive | null {
  if (buf.length < 22) return null;
  // Fin du répertoire central : dans les 64 Ko finaux (commentaire éventuel).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  const dirOffset = buf.readUInt32LE(eocd + 16);
  // ZIP64 (très gros fichiers) : hors périmètre, la taille reçue est de toute façon plafonnée.
  if (count === 0xffff || dirOffset === 0xffffffff) return null;
  if (count > maxEntries || dirOffset >= buf.length) return null;

  const entries: ZipEntry[] = [];
  let p = dirOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) return null;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > buf.length) return null;
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    entries.push({
      name,
      size,
      compressedSize,
      method,
      encrypted: (flags & 1) === 1,
      directory: name.endsWith('/'),
      offset,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const byName = new Map(entries.map((e) => [e.name, e]));

  const read = (name: string, maxBytes = DEFAULT_MAX_ENTRY): Buffer | null => {
    const e = byName.get(name);
    if (!e || e.encrypted || e.directory) return null;
    if (e.size > maxBytes || e.compressedSize > buf.length) return null;
    const h = e.offset;
    if (h + 30 > buf.length || buf.readUInt32LE(h) !== LOCAL) return null;
    const start = h + 30 + buf.readUInt16LE(h + 26) + buf.readUInt16LE(h + 28);
    const end = start + e.compressedSize;
    if (end > buf.length) return null;
    const data = buf.subarray(start, end);
    if (e.method === 0) return data.length <= maxBytes ? Buffer.from(data) : null;
    if (e.method !== 8) return null;
    try {
      return inflateRawSync(data, { maxOutputLength: maxBytes });
    } catch {
      return null;
    }
  };

  return { entries, read };
}
