export interface SniffedMedia {
  contentType: 'video/mp4' | 'audio/mp4' | 'video/quicktime' | 'video/webm' | 'video/ogg' | 'audio/ogg' | 'audio/wav' | 'audio/mpeg' | 'audio/flac';
  kind: 'video' | 'audio';
}

const audioBrands = new Set(['M4A ', 'M4B ', 'M4P ']);
const videoBrands = new Set(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'MSNV']);
const avifBrands = new Set(['avif', 'avis']);
const heifBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);
const ispeContainers = new Set(['iprp', 'ipco', 'moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'udta', 'meco']);

function ascii(bytes: Uint8Array, start: number, end: number) {
  return Buffer.from(bytes.subarray(start, end)).toString('ascii');
}

function ftypBrands(bytes: Uint8Array): string[] | null {
  if (bytes.length < 12 || ascii(bytes, 4, 8) !== 'ftyp') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint32(0, false);
  const end = size === 0 ? bytes.length : Math.min(size, bytes.length);
  const brands = [ascii(bytes, 8, 12)];
  for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(ascii(bytes, offset, offset + 4));
  return brands;
}

export function sniffRaster(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(bytes, 0, 6))) return 'image/gif';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp';
  const brands = ftypBrands(bytes);
  if (brands && brands.some(brand => avifBrands.has(brand))) return 'image/avif';
  return null;
}

export function sniffUnsupportedImage(bytes: Uint8Array): string | null {
  const brands = ftypBrands(bytes);
  if (brands && !brands.some(brand => avifBrands.has(brand)) && brands.some(brand => heifBrands.has(brand))) return 'heif';
  if (bytes.length >= 14 && bytes[0] === 0x42 && bytes[1] === 0x4d && bytes[6] === 0 && bytes[7] === 0 && bytes[8] === 0 && bytes[9] === 0) return 'bmp';
  if (bytes.length >= 8) {
    const head = ascii(bytes, 0, 4);
    if (head === 'II*\0' || head === 'MM\0*' || head === 'II+\0' || head === 'MM\0+') return 'tiff';
  }
  if ((bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0x0a)
    || (bytes.length >= 12 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x0c
      && ascii(bytes, 4, 8) === 'JXL ' && bytes[8] === 0x0d && bytes[9] === 0x0a && bytes[10] === 0x87 && bytes[11] === 0x0a)) {
    return 'jxl';
  }
  return null;
}

export function ispeExtents(bytes: Uint8Array): Array<[number, number]> | null {
  const found: Array<[number, number]> = [];
  const walk = (slice: Uint8Array): boolean => {
    const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
    let offset = 0;
    while (offset + 8 <= slice.length) {
      const size32 = view.getUint32(offset, false);
      const kind = ascii(slice, offset + 4, offset + 8);
      let header: number;
      let size: number;
      if (size32 === 1) {
        if (offset + 16 > slice.length) return false;
        const large = Number(view.getBigUint64(offset + 8, false));
        if (!Number.isSafeInteger(large) || large < 16 || large > slice.length - offset) return false;
        header = 16;
        size = large;
      } else if (size32 === 0) {
        header = 8;
        size = slice.length - offset;
      } else {
        if (size32 < 8 || size32 > slice.length - offset) return false;
        header = 8;
        size = size32;
      }
      const body = slice.subarray(offset + header, offset + size);
      if (kind === 'ispe') {
        if (body.length < 12 || body[0] !== 0) return false;
        const bodyView = new DataView(body.buffer, body.byteOffset, body.byteLength);
        found.push([bodyView.getUint32(4, false), bodyView.getUint32(8, false)]);
      } else if (kind === 'meta') {
        if (body.length < 4) return false;
        if (!walk(body.subarray(4))) return false;
      } else if (ispeContainers.has(kind)) {
        if (!walk(body)) return false;
      }
      offset += size;
    }
    return true;
  };
  return walk(bytes) ? found : null;
}

function isMp3Frame(bytes: Uint8Array) {
  if (bytes.length < 2 || bytes[0] !== 0xff) return false;
  const next = bytes[1];
  if ((next & 0xe0) !== 0xe0) return false;
  const version = (next >> 3) & 0x03;
  const layer = (next >> 1) & 0x03;
  return version !== 1 && layer !== 0;
}

/** Magic-byte allowlist. Client Content-Type is ignored. SVG, HTML and unknown bytes are not media. */
export function sniffMedia(prefix: Uint8Array): SniffedMedia | null {
  if (prefix.length >= 12 && ascii(prefix, 4, 8) === 'ftyp') {
    const brand = ascii(prefix, 8, 12);
    if (audioBrands.has(brand)) return { contentType: 'audio/mp4', kind: 'audio' };
    if (brand === 'qt  ') return { contentType: 'video/quicktime', kind: 'video' };
    if (videoBrands.has(brand)) return { contentType: 'video/mp4', kind: 'video' };
    return null;
  }
  if (prefix.length >= 4 && prefix[0] === 0x1a && prefix[1] === 0x45 && prefix[2] === 0xdf && prefix[3] === 0xa3) {
    return Buffer.from(prefix).includes(Buffer.from('webm')) ? { contentType: 'video/webm', kind: 'video' } : null;
  }
  if (ascii(prefix, 0, 4) === 'OggS') {
    const text = Buffer.from(prefix).toString('latin1');
    if (text.includes('theora')) return { contentType: 'video/ogg', kind: 'video' };
    if (text.includes('OpusHead') || text.includes('vorbis') || text.includes('FLAC')) return { contentType: 'audio/ogg', kind: 'audio' };
    return null;
  }
  if (prefix.length >= 12 && ascii(prefix, 0, 4) === 'RIFF' && ascii(prefix, 8, 12) === 'WAVE') return { contentType: 'audio/wav', kind: 'audio' };
  if (ascii(prefix, 0, 4) === 'fLaC') return { contentType: 'audio/flac', kind: 'audio' };
  if (ascii(prefix, 0, 3) === 'ID3' || isMp3Frame(prefix)) return { contentType: 'audio/mpeg', kind: 'audio' };
  return null;
}

/** `null` means the header was absent or ignored. Unsatisfiable ranges are a distinct result. */
export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (size <= 0) return 'unsatisfiable';
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    const length = Math.min(suffix, size);
    return { start: size - length, end: size - 1 };
  }
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return start >= size ? 'unsatisfiable' : null;
  const end = match[2] === '' ? size - 1 : Number(match[2]);
  if (!Number.isSafeInteger(end) || end < start) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}
