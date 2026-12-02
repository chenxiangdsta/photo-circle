// Server-side metadata stripper for uploads. Dependency-free, works on raw bytes.
//
// Aiyoh, why must I write a binary parser by hand, cannot just npm install something meh?
// Worker got no Pillow, and sharp cannot run here. Fine, fine, I do it. Chu Kang suffer.
//
// Policy (decided once, dont argue):
//  - Whitelist, not blacklist: anything not known to be needed for drawing the picture is dropped,
//    so a metadata type nobody thought of cannot sneak through.
//  - ICC colour profile is KEPT (colours look wrong without it, and it holds no location or device
//    identity worth the trade).
//  - EXIF orientation is DROPPED together with the rest of EXIF. We cannot rotate pixels on the Worker.
//    The browser already bakes orientation into the pixels before upload; a raw API upload that relies
//    on the orientation tag may show sideways. Privacy first, sideways photo is the lesser evil.
//  - Anything after the image end (trailing bytes after JPEG EOI / PNG IEND / RIFF size) is dropped,
//    because that is a classic place to hide an appended EXIF block.
//  - Malformed or truncated files throw StripError, the caller returns 400.

export class StripError extends Error {}

const bad = (): never => {
  throw new StripError("Bad image file");
};

/** Strip metadata. `mime` must be the sniffed type. Returns a fresh buffer, input untouched. */
export function stripMetadata(bytes: Uint8Array, mime: string): Uint8Array {
  if (mime === "image/jpeg") return stripJpeg(bytes);
  if (mime === "image/png") return stripPng(bytes);
  if (mime === "image/webp") return stripWebp(bytes);
  return bad();
}

function startsWithAscii(b: Uint8Array, at: number, len: number, s: string): boolean {
  if (s.length > len) return false;
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------------- JPEG ----------------

/** Should this JPEG segment be kept? Marker is the byte after 0xFF, payload starts after the 2 length bytes. */
function keepJpegSegment(b: Uint8Array, marker: number, payloadAt: number, payloadLen: number): boolean {
  if (marker === 0xe0) return startsWithAscii(b, payloadAt, payloadLen, "JFIF\0"); // JFXX thumbnails dropped
  if (marker === 0xe2) return startsWithAscii(b, payloadAt, payloadLen, "ICC_PROFILE\0"); // MPF etc dropped
  if (marker === 0xee) return startsWithAscii(b, payloadAt, payloadLen, "Adobe"); // colour transform flag, needed
  // Real whitelist: only markers that are image structure. Everything else (APP1 EXIF/XMP, APP13 IPTC,
  // other APPn, COM, JPGn 0xF0-0xFD, reserved markers) gets dropped. Aiyoh, so many markers.
  if (marker >= 0xc0 && marker <= 0xcf) return marker !== 0xc8; // SOF0-15, DHT (c4), DAC (cc); c8 is reserved JPG
  return marker === 0xdb || marker === 0xda || marker === 0xdd || marker === 0xdc; // DQT, SOS, DRI, DNL
}

function stripJpeg(b: Uint8Array): Uint8Array {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) bad();
  const out: Uint8Array[] = [b.subarray(0, 2)];
  let i = 2;
  for (;;) {
    // find next marker: 0xFF then a non-0xFF byte (extra 0xFF are fill)
    if (i >= b.length || b[i] !== 0xff) bad();
    while (i < b.length && b[i] === 0xff) i++;
    if (i >= b.length) bad();
    const marker = b[i++];
    const markerStart = i - 2;
    if (marker === 0xd9) {
      out.push(Uint8Array.of(0xff, 0xd9)); // EOI. Everything after this is dropped.
      return concat(out);
    }
    // standalone markers with no length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      out.push(b.subarray(markerStart, i));
      continue;
    }
    if (i + 2 > b.length) bad();
    const len = (b[i] << 8) | b[i + 1];
    if (len < 2 || i + len > b.length) bad();
    const segEnd = i + len;
    if (keepJpegSegment(b, marker, i + 2, len - 2)) out.push(b.subarray(markerStart, segEnd));
    i = segEnd;
    if (marker === 0xda) {
      // SOS: entropy-coded data follows, up to the next real marker (0xFF followed by not 0x00 / not RSTn / not 0xFF).
      const dataStart = i;
      for (;;) {
        if (i + 1 >= b.length) bad(); // truncated, no EOI
        if (b[i] === 0xff) {
          const n = b[i + 1];
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) {
            i += 2;
            continue;
          }
          if (n === 0xff) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      out.push(b.subarray(dataStart, i)); // scan data copied as is (progressive JPEG has many scans)
    }
  }
}

// ---------------- PNG ----------------

// Chunks we keep. Everything else (eXIf, tEXt, iTXt, zTXt, tIME, private chunks...) is dropped.
const PNG_KEEP = new Set([
  "IHDR", "PLTE", "IDAT", "IEND", // critical
  "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "hIST", "pHYs", "sPLT", "cICP", "mDCV", "cLLI", // how to draw
  "acTL", "fcTL", "fdAT", // APNG animation
]);

function stripPng(b: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 8)];
  let i = 8;
  let sawIhdr = false;
  for (;;) {
    if (i + 12 > b.length) bad(); // truncated, no IEND
    const len = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
    const end = i + 12 + len;
    if (end > b.length) bad();
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    if (!sawIhdr && type !== "IHDR") bad();
    if (type === "IHDR") sawIhdr = true;
    if (PNG_KEEP.has(type)) out.push(b.subarray(i, end));
    i = end;
    if (type === "IEND") return concat(out); // trailing bytes dropped
  }
}

// ---------------- WebP (RIFF) ----------------

const WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]); // EXIF and XMP  not here

function stripWebp(b: Uint8Array): Uint8Array {
  if (b.length < 12) bad();
  const riffSize = (b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0;
  const end = 8 + riffSize;
  if (end > b.length || end < 12) bad();
  const chunks: Uint8Array[] = [];
  let i = 12;
  while (i < end) {
    if (i + 8 > end) bad();
    const type = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    const len = (b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24)) >>> 0;
    const padded = len + (len & 1);
    if (i + 8 + len > end) bad();
    const chunkEnd = Math.min(i + 8 + padded, end); // tolerate a missing final pad byte
    if (WEBP_KEEP.has(type)) {
      const c = b.slice(i, chunkEnd); // copy, because we may edit the VP8X flags
      if (type === "VP8X") {
        if (len < 10) bad();
        c[8] &= ~(0x08 | 0x04); // clear "has EXIF" and "has XMP" flag bits, else decoders look for chunks that are gone
      }
      chunks.push(c);
    }
    i = chunkEnd;
  }
  const body = concat(chunks);
  const header = new Uint8Array(12);
  header.set(b.subarray(0, 4)); // "RIFF"
  const size = body.length + 4; // "WEBP" + chunks
  header[4] = size & 0xff;
  header[5] = (size >> 8) & 0xff;
  header[6] = (size >> 16) & 0xff;
  header[7] = (size >> 24) & 0xff;
  header.set(b.subarray(8, 12), 8); // "WEBP"
  return concat([header, body]);
}
