// Shared helpers for the seed script and the API tests. Plain Node, no dependencies.
// Aiyah, tiny HTTP client with a cookie. Why Node never ship a cookie jar, hais.

export class Client {
  constructor(base) {
    this.base = base.replace(/\/$/, "");
    this.sid = null;
  }

  async req(method, path, { json, form, headers } = {}) {
    const h = { ...(headers || {}) };
    if (this.sid) h.Cookie = `sid=${this.sid}`;
    let body;
    if (json !== undefined) {
      h["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    }
    if (form) body = form;
    const res = await fetch(this.base + path, { method, headers: h, body, redirect: "manual" });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      if (c.startsWith("sid=")) this.sid = c.includes("Max-Age=0") ? null : c.split(";")[0].slice(4);
    }
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("json") ? await res.json() : new Uint8Array(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers };
  }
}

/** Multipart form for POST /api/posts. */
export function photoForm(bytes, { caption = "hi", visibility, mime = "image/png", name = "x.png" } = {}) {
  const fd = new FormData();
  if (visibility !== undefined) fd.append("visibility", visibility);
  fd.append("caption", caption);
  fd.append("image", new Blob([bytes], { type: mime }), name);
  return fd;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const x of bytes) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** One PNG chunk: length, type, data, CRC. Server now parses chunks, so fake bytes must be well-formed lah. */
export function pngChunk(type, data = new Uint8Array(0)) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Smallest well-formed PNG (1x1 header, one IDAT padded with extraBytes, IEND). Extra chunks go before IDAT. */
export function fakePng(extraBytes = 100, extraChunks = []) {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, 1);
  new DataView(ihdr.buffer).setUint32(4, 1);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  return concatBytes(sig, pngChunk("IHDR", ihdr), ...extraChunks, pngChunk("IDAT", new Uint8Array(extraBytes)), pngChunk("IEND"));
}

export function makeChecker() {
  let pass = 0;
  let fail = 0;
  return {
    check(label, got, want) {
      const ok = JSON.stringify(got) === JSON.stringify(want);
      if (ok) pass++;
      else fail++;
      console.log((ok ? "PASS " : "FAIL ") + label + (ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`));
    },
    done() {
      console.log(`\n${pass} passed, ${fail} failed`);
      if (fail) process.exit(1);
    },
  };
}
