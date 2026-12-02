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

/** Smallest thing the server will accept as a PNG (it only checks the signature). */
export function fakePng(extraBytes = 100) {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const out = new Uint8Array(sig.length + extraBytes);
  out.set(sig);
  return out;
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
