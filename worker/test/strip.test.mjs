// Metadata stripping checks: upload files carrying fake EXIF/GPS straight to the API (like curl would,
// no browser shrink) and assert the bytes served from /img/<id> have none. Run via `npm test`.
// Aiyoh, hand-build JPEG, PNG, WebP bytes one by one. Why nobody give me an image library, hor.
import { Client, concatBytes, fakePng, makeChecker, photoForm, pngChunk } from "../scripts/lib.mjs";

const BASE = process.env.BASE;
const INVITE = process.env.INVITE_CODE;
const { check, done } = makeChecker();
const sfx = Math.random().toString(16).slice(2, 8);

const enc = new TextEncoder();
const ascii = (s) => enc.encode(s);
const SECRET = "SECRET-GPS-4242"; // must never come back out
const ICC = "ICC-PROFILE-KEEP-ME"; // must survive
const PIXELS = "PIXEL-DATA-KEEP-ME"; // must survive, this is the actual picture

function has(bytes, text) {
  const needle = ascii(text);
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

// ---- builders ----
const u16 = (n) => Uint8Array.of(n >> 8, n & 0xff);
const jseg = (marker, payload) => concatBytes(Uint8Array.of(0xff, marker), u16(payload.length + 2), payload);
const le32 = (n) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
const riffChunk = (type, data) => concatBytes(ascii(type), le32(data.length), data, data.length & 1 ? Uint8Array.of(0) : new Uint8Array(0));
const riff = (...chunks) => {
  const body = concatBytes(ascii("WEBP"), ...chunks);
  return concatBytes(ascii("RIFF"), le32(body.length), body);
};

function fakeJpeg() {
  return concatBytes(
    Uint8Array.of(0xff, 0xd8),
    jseg(0xe0, ascii("JFIF\0\x01\x01\0\0\x01\0\x01\0\0")),
    jseg(0xe1, concatBytes(ascii("Exif\0\0"), ascii(`${SECRET} GPSLatitude 1.3521 N Make=Phone`))), // EXIF
    jseg(0xe1, concatBytes(ascii("http://ns.adobe.com/xap/1.0/\0"), ascii(`<x:xmpmeta>${SECRET}</x:xmpmeta>`))), // XMP
    jseg(0xed, concatBytes(ascii("Photoshop 3.0\0"), ascii(`${SECRET} IPTC`))), // APP13
    jseg(0xfe, ascii(`comment ${SECRET}`)), // COM
    jseg(0xe2, concatBytes(ascii("ICC_PROFILE\0\x01\x01"), ascii(ICC))),
    jseg(0xdb, new Uint8Array(65)), // DQT
    jseg(0xda, Uint8Array.of(1, 1, 0, 0, 63, 0)), // SOS header
    ascii(PIXELS),
    Uint8Array.of(0xff, 0x00, 0xff, 0xd0), // stuffed byte and a restart marker inside scan data must not end the scan
    ascii(PIXELS),
    Uint8Array.of(0xff, 0xd9), // EOI
    ascii(`TRAILER Exif ${SECRET}`), // junk appended after EOI
  );
}

function fakePngWithMeta() {
  return fakePng(100, [
    pngChunk("iCCP", ascii(`${ICC}\0\0`)),
    pngChunk("eXIf", ascii(`MM\0*${SECRET} GPS`)),
    pngChunk("tEXt", ascii(`Comment\0${SECRET}`)),
    pngChunk("iTXt", ascii(`XML:com.adobe.xmp\0\0\0\0\0${SECRET}`)),
    pngChunk("zTXt", ascii(`Software\0\0${SECRET}`)),
    pngChunk("tIME", new Uint8Array(7)),
  ]);
}

function fakeWebp() {
  const vp8x = new Uint8Array(10);
  vp8x[0] = 0x08 | 0x04 | 0x20; // has EXIF, has XMP, has ICC
  return riff(
    riffChunk("VP8X", vp8x),
    riffChunk("ICCP", ascii(ICC)),
    riffChunk("VP8 ", ascii(PIXELS + "!")), // odd length on purpose, exercises padding
    riffChunk("EXIF", ascii(`Exif\0\0${SECRET} GPS`)),
    riffChunk("XMP ", ascii(`<x:xmpmeta>${SECRET}</x:xmpmeta>`)),
  );
}

// ---- accounts ----
const u = new Client(BASE);
const reg = await u.req("POST", "/api/register", { json: { username: "strip_" + sfx, password: "password1", invite: INVITE } });
check("register", reg.status, 200);

async function roundTrip(label, bytes, mime, name) {
  const up = await u.req("POST", "/api/posts", { form: photoForm(bytes, { mime, name, visibility: "friends" }) });
  check(`${label}: upload accepted`, up.status, 200);
  const got = await u.req("GET", `/img/${up.data.id}`);
  check(`${label}: served`, got.status, 200);
  return got.data;
}

// sanity: our helper really sees the secret in the raw upload, else the tests below prove nothing
check("helper sees secret in raw jpeg", has(fakeJpeg(), SECRET), true);

// ---- JPEG ----
let out = await roundTrip("jpeg", fakeJpeg(), "image/jpeg", "p.jpg");
check("jpeg: no secret", has(out, SECRET), false);
check("jpeg: no Exif header", has(out, "Exif"), false);
check("jpeg: no XMP", has(out, "xmpmeta") || has(out, "ns.adobe.com"), false);
check("jpeg: no IPTC", has(out, "Photoshop"), false);
check("jpeg: still a jpeg (SOI + EOI)", [out[0], out[1], out[out.length - 2], out[out.length - 1]], [0xff, 0xd8, 0xff, 0xd9]);
check("jpeg: ICC kept", has(out, ICC), true);
check("jpeg: JFIF kept", has(out, "JFIF"), true);
check("jpeg: scan data kept", has(out, PIXELS), true);
check("jpeg: trailing junk gone", has(out, "TRAILER"), false);

// JPEG with JPGn (0xFC) and reserved-marker segments hiding secrets, plus two progressive scans
const SCAN1 = "SCAN-ONE-KEEP", SCAN2 = "SCAN-TWO-KEEP";
const progressive = concatBytes(
  Uint8Array.of(0xff, 0xd8),
  jseg(0xfc, ascii(`jpgn ${SECRET}`)),
  jseg(0xf0, ascii(`jpg0 ${SECRET}`)),
  jseg(0xc8, ascii(`reserved ${SECRET}`)),
  jseg(0xdb, new Uint8Array(65)),
  jseg(0xc2, Uint8Array.of(8, 0, 1, 0, 1, 1, 1, 0x11, 0)), // SOF2 = progressive
  jseg(0xc4, new Uint8Array(17)), // DHT
  jseg(0xda, Uint8Array.of(1, 1, 0, 0, 0, 0)),
  ascii(SCAN1),
  jseg(0xfc, ascii(`mid ${SECRET}`)),
  jseg(0xc4, new Uint8Array(17)),
  jseg(0xda, Uint8Array.of(1, 1, 0, 1, 63, 0)),
  ascii(SCAN2),
  Uint8Array.of(0xff, 0xd9),
);
out = await roundTrip("progressive jpeg", progressive, "image/jpeg", "prog.jpg");
check("progressive jpeg: no secret in JPGn/reserved segments", has(out, SECRET), false);
check("progressive jpeg: both scans kept", has(out, SCAN1) && has(out, SCAN2), true);
check("progressive jpeg: SOF2 kept", out.some((v, i) => v === 0xff && out[i + 1] === 0xc2), true);

// ---- PNG ----
out =await roundTrip("png", fakePngWithMeta(), "image/png", "p.png");
check("png: no secret", has(out, SECRET), false);
for (const t of ["eXIf", "tEXt", "iTXt", "zTXt", "tIME"]) check(`png: no ${t} chunk`, has(out, t), false);
check("png: ICC chunk kept", has(out, "iCCP") && has(out, ICC), true);
check("png: IHDR, IDAT, IEND kept", has(out, "IHDR") && has(out, "IDAT") && has(out, "IEND"), true);
check("png: exact clean file when nothing but metadata removed", out.length, fakePng(100, [pngChunk("iCCP", ascii(`${ICC}\0\0`))]).length);

// ---- WebP ----
out = await roundTrip("webp", fakeWebp(), "image/webp", "p.webp");
check("webp: no secret", has(out, SECRET), false);
check("webp: no EXIF chunk", has(out, "EXIF"), false);
check("webp: no XMP chunk", has(out, "XMP "), false);
check("webp: ICC kept", has(out, "ICCP") && has(out, ICC), true);
check("webp: picture chunk kept", has(out, PIXELS), true);
const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
check("webp: RIFF size matches file", dv.getUint32(4, true) + 8, out.length);
const vp8xAt = 12;
check("webp: VP8X exif+xmp flags cleared, ICC flag kept", out[vp8xAt + 8], 0x20);

// ---- junk still refused ----
const trunc = fakeJpeg().subarray(0, 40);
check("truncated jpeg rejected", (await u.req("POST", "/api/posts", { form: photoForm(trunc, { mime: "image/jpeg", name: "t.jpg" }) })).status, 400);
const noEnd = fakePng().subarray(0, 40);
check("truncated png rejected", (await u.req("POST", "/api/posts", { form: photoForm(noEnd) })).status, 400);

done();
