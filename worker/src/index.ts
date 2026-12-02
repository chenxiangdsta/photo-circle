// Photo Circle on Cloudflare Workers + D1.
//
// Aiyoyo, translate the whole Python server into TypeScript. Same behaviour, same routes,
// different language. Chu Kang not happy, but boss say go, then go lor.

import { FAIL_WINDOW, IP_LOGIN_LIMIT, clearFails, loginKeys, noteFail, tooMany, usernameOk } from "./ratelimit";
import { StripError, stripMetadata } from "./strip";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  INVITE_CODE?: string; // secret, set with `wrangler secret put INVITE_CODE`
}

const MAX_IMAGE = 1_500_000; // bytes. D1 caps a value at 2 MB, keep some room.
const MAX_BODY = MAX_IMAGE + 100_000; // multipart overhead
const PAGE = 10;
const DAY_SECONDS = 86400;
const SESSION_SECONDS = 7 * DAY_SECONDS;
const PBKDF2_ITER = 100_000; // Workers WebCrypto max. Do not raise, it will throw.
const SALT_BYTES = 16;
const DUMMY_SALT = "00".repeat(SALT_BYTES); // for hashing when user missing, same length as a real salt
const USERNAME_MIN = 3;
const USERNAME_MAX = 20;
const USERNAME_PATTERN = `[A-Za-z0-9_]{${USERNAME_MIN},${USERNAME_MAX}}`; // also used by the profile route
const USERNAME_RE = new RegExp(`^${USERNAME_PATTERN}$`);
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 200;
// Message must follow FAIL_WINDOW, no more hard-coded "5 minutes" lah.
const TOO_MANY_MSG = `Too many tries. Wait ${FAIL_WINDOW / 60} minutes lah.`;
const MAX_CURSOR = Number.MAX_SAFE_INTEGER;

class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// ---------- small helpers ----------
const enc = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);

function json(status: number, body: unknown, extra: [string, string][] = []): Response {
  const h = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  for (const [k, v] of extra) h.append(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function fromHex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

function randomToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256hex(s: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

// Constant-time compare of two same-purpose strings (hex hashes).
function timingEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password: string, saltHex: string, iter: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromHex(saltHex), iterations: iter },
    key,
    256,
  );
  return toHex(bits);
}

/** Decide image type from the bytes. Never trust the filename or type the client sent. */
function sniffImage(b: Uint8Array): string | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") || "local";
}

function getCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("Cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

async function bodyJson(req: Request): Promise<Record<string, unknown>> {
  if (Number(req.headers.get("Content-Length") || 0) > 10_000) throw new ApiError(413, "Body too big");
  try {
    const d = await req.json();
    if (d && typeof d === "object" && !Array.isArray(d)) return d as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new ApiError(400, "Bad JSON");
}

type User = { id: number; username: string };

// ---------- sessions ----------
async function currentUser(env: Env, req: Request): Promise<User | null> {
  const token = getCookie(req, "sid");
  if (!token) return null;
  return env.DB.prepare(
    "SELECT u.id, u.username FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?",
  )
    .bind(await sha256hex(token), now())
    .first<User>();
}

async function requireUser(env: Env, req: Request): Promise<User> {
  const u = await currentUser(env, req);
  if (!u) throw new ApiError(401, "Please login first");
  return u;
}

function cookieHeader(req: Request, value: string, maxAge: number): [string, string] {
  // Secure only over https. Local dev is plain http, and browsers drop Secure cookies there.
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return ["Set-Cookie", `sid=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`];
}

async function startSession(env: Env, req: Request, userId: number): Promise<[string, string]> {
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at<?").bind(now()), // clean expired ones
    env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)").bind(
      await sha256hex(token),
      userId,
      now() + SESSION_SECONDS,
    ),
  ]);
  return cookieHeader(req, token, SESSION_SECONDS);
}

// ---------- accounts ----------
async function register(env: Env, req: Request): Promise<Response> {
  const data = await bodyJson(req);
  const ipKey = "inv|" + clientIp(req);
  if (await tooMany(env.DB, ipKey)) throw new ApiError(429, TOO_MANY_MSG);

  const expected = env.INVITE_CODE;
  if (!expected) throw new ApiError(403, "Signup is closed");
  const invite = String(data.invite ?? "");
  // hash both so lengths match and compare is constant time
  if (!timingEq(await sha256hex(invite), await sha256hex(expected))) {
    await noteFail(env.DB, ipKey);
    throw new ApiError(403, "Wrong invite code");
  }

  const username = String(data.username ?? "").trim();
  const password = String(data.password ?? "");
  if (!USERNAME_RE.test(username)) throw new ApiError(400, `Username: ${USERNAME_MIN}-${USERNAME_MAX} letters, numbers or underscore`);
  if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) throw new ApiError(400, `Password at least ${PASSWORD_MIN} characters`);

  const salt = randomHex(SALT_BYTES);
  const hash = await hashPassword(password, salt, PBKDF2_ITER);
  let id: number;
  try {
    const r = await env.DB.prepare(
      "INSERT INTO users (username, pw_salt, pw_hash, pw_iter, created_at) VALUES (?,?,?,?,?)",
    )
      .bind(username, salt, hash, PBKDF2_ITER, now())
      .run();
    id = r.meta.last_row_id;
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new ApiError(409, "Username taken already");
    throw e;
  }
  return json(200, { id, username }, [await startSession(env, req, id)]);
}

async function login(env: Env, req: Request): Promise<Response> {
  const data = await bodyJson(req);
  const username = String(data.username ?? "").trim();
  const password = String(data.password ?? "");
  // Real usernames are max 20 chars. Longer = garbage, bounce it before touching DB or hashing.
  if (!usernameOk(username)) throw new ApiError(401, "Wrong username or password");
  const keys = loginKeys(username, clientIp(req));
  if ((await tooMany(env.DB, keys.user)) || (await tooMany(env.DB, keys.ip, IP_LOGIN_LIMIT)))
    throw new ApiError(429, TOO_MANY_MSG);

  const row = await env.DB.prepare("SELECT id, username, pw_salt, pw_hash, pw_iter FROM users WHERE username=?")
    .bind(username)
    .first<{ id: number; username: string; pw_salt: string; pw_hash: string; pw_iter: number }>();
  // hash even if user missing, so response time dont reveal who exists
  const attempt = await hashPassword(password, row?.pw_salt ?? DUMMY_SALT, row?.pw_iter ?? PBKDF2_ITER);
  if (!row || !timingEq(attempt, row.pw_hash)) {
    await noteFail(env.DB, keys.user, keys.ip);
    throw new ApiError(401, "Wrong username or password");
  }
  // Only clear the per-user key. Per-IP stays, else attacker logs into own account to reset it lor.
  await clearFails(env.DB, keys.user);
  return json(200, { id: row.id, username: row.username }, [await startSession(env, req, row.id)]);
}

async function logout(env: Env, req: Request): Promise<Response> {
  const token = getCookie(req, "sid");
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha256hex(token)).run();
  return json(200, { ok: true }, [cookieHeader(req, "", 0)]);
}

// ---------- friends ----------
type Relation = "none" | "friend" | "sent" | "incoming";

async function relation(env: Env, me: number, other: number): Promise<Relation> {
  const r = await env.DB.prepare(
    "SELECT requester_id, status FROM friendships WHERE (requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)",
  )
    .bind(me, other, other, me)
    .first<{ requester_id: number; status: string }>();
  if (!r) return "none";
  if (r.status === "accepted") return "friend";
  return r.requester_id === me ? "sent" : "incoming";
}

async function searchUsers(env: Env, me: User, url: URL): Promise<Response> {
  const term = (url.searchParams.get("q") ?? "").trim();
  if (term.length < 3) throw new ApiError(400, "Type at least 3 characters");
  const like = term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_") + "%";
  const { results } = await env.DB.prepare(
    "SELECT id, username FROM users WHERE username LIKE ? ESCAPE '\\' AND id<>? ORDER BY username LIMIT 10",
  )
    .bind(like, me.id)
    .all<User>();
  const users = [];
  for (const u of results) users.push({ id: u.id, username: u.username, relation: await relation(env, me.id, u.id) });
  return json(200, { users });
}

async function listFriends(env: Env, me: User): Promise<Response> {
  const uid = me.id;
  const friends = await env.DB.prepare(
    "SELECT u.id, u.username FROM friendships f JOIN users u ON u.id = CASE WHEN f.requester_id=? THEN f.addressee_id ELSE f.requester_id END WHERE f.status='accepted' AND (f.requester_id=? OR f.addressee_id=?) ORDER BY u.username",
  )
    .bind(uid, uid, uid)
    .all<User>();
  const incoming = await env.DB.prepare(
    "SELECT u.id, u.username FROM friendships f JOIN users u ON u.id=f.requester_id WHERE f.addressee_id=? AND f.status='pending' ORDER BY f.created_at",
  )
    .bind(uid)
    .all<User>();
  const sent = await env.DB.prepare(
    "SELECT u.id, u.username FROM friendships f JOIN users u ON u.id=f.addressee_id WHERE f.requester_id=? AND f.status='pending' ORDER BY f.created_at",
  )
    .bind(uid)
    .all<User>();
  return json(200, { friends: friends.results, incoming: incoming.results, sent: sent.results });
}

async function friendRequest(env: Env, req: Request, me: User): Promise<Response> {
  const name = String((await bodyJson(req)).username ?? "").trim();
  const target = await env.DB.prepare("SELECT id FROM users WHERE username=?").bind(name).first<{ id: number }>();
  if (!target) throw new ApiError(404, "No such user");
  if (target.id === me.id) throw new ApiError(400, "Cannot friend yourself lah");
  const rel = await relation(env, me.id, target.id);
  if (rel === "friend") throw new ApiError(409, "Already friends");
  if (rel === "sent") throw new ApiError(409, "Request already sent");
  if (rel === "incoming") {
    // they asked first, so just accept. no need make people wait.
    await env.DB.prepare("UPDATE friendships SET status='accepted' WHERE requester_id=? AND addressee_id=?")
      .bind(target.id, me.id)
      .run();
  } else {
    await env.DB.prepare("INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?,?,'pending',?)")
      .bind(me.id, target.id, now())
      .run();
  }
  return json(200, { ok: true });
}

async function friendChange(env: Env, req: Request, me: User, action: string): Promise<Response> {
  const other = Number((await bodyJson(req)).user_id);
  if (!Number.isInteger(other)) throw new ApiError(400, "user_id needed");
  let changes: number;
  if (action === "accept") {
    const r = await env.DB.prepare(
      "UPDATE friendships SET status='accepted' WHERE requester_id=? AND addressee_id=? AND status='pending'",
    )
      .bind(other, me.id)
      .run();
    changes = r.meta.changes;
    if (!changes) throw new ApiError(404, "No such request");
  } else if (action === "decline") {
    const r = await env.DB.prepare(
      "DELETE FROM friendships WHERE requester_id=? AND addressee_id=? AND status='pending'",
    )
      .bind(other, me.id)
      .run();
    if (!r.meta.changes) throw new ApiError(404, "No such request");
  } else {
    // remove = unfriend, or cancel my own pending request
    const r = await env.DB.prepare(
      "DELETE FROM friendships WHERE (requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=? AND status='accepted')",
    )
      .bind(me.id, other, other, me.id)
      .run();
    if (!r.meta.changes) throw new ApiError(404, "Nothing to remove");
  }
  return json(200, { ok: true });
}

// ---------- posts and feeds ----------
type PostRow = { id: number; user_id: number; caption: string; visibility: string; created_at: number; username: string };

function postJson(r: PostRow) {
  return {
    id: r.id,
    user_id: r.user_id,
    username: r.username,
    caption: r.caption,
    visibility: r.visibility,
    created_at: r.created_at,
    image: `/img/${r.id}`,
  };
}

function cursor(url: URL): number {
  const raw = url.searchParams.get("before");
  if (raw === null || raw === "0") return MAX_CURSOR;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new ApiError(400, "Bad cursor");
  return n;
}

const POST_COLS = "p.id, p.user_id, p.caption, p.visibility, p.created_at, u.username";

// Fetch one page of posts. Caller supplies ONLY the visibility WHERE clause (starts after
// "p.id<?" so cursor is always applied) and its binds. Visibility stays in each caller so
// can see at a glance who is allowed to see what. Aiyo, one extra row fetched to know "more".
async function pagePosts(env: Env, url: URL, visibilitySql: string, binds: unknown[]): Promise<PostRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${POST_COLS} FROM posts p JOIN users u ON u.id=p.user_id WHERE p.id<? AND ${visibilitySql} ORDER BY p.id DESC LIMIT ?`,
  )
    .bind(cursor(url), ...binds, PAGE + 1)
    .all<PostRow>();
  return results;
}

function pageBody(rows: PostRow[]) {
  return { posts: rows.slice(0, PAGE).map(postJson), more: rows.length > PAGE };
}

async function feed(env: Env, me: User, url: URL): Promise<Response> {
  // Home = my own posts + friends' posts. Friends see EVERYTHING of friends (both levels).
  const uid = me.id;
  const rows = await pagePosts(
    env,
    url,
    "(p.user_id=? OR p.user_id IN (SELECT CASE WHEN requester_id=? THEN addressee_id ELSE requester_id END FROM friendships WHERE status='accepted' AND (requester_id=? OR addressee_id=?)))",
    [uid, uid, uid, uid],
  );
  return json(200, pageBody(rows));
}

async function explore(env: Env, me: User, url: URL): Promise<Response> {
  // Explore = every 'everyone' post by other people. Logged-in users only.
  const rows = await pagePosts(env, url, "p.visibility='everyone' AND p.user_id<>?", [me.id]);
  return json(200, pageBody(rows));
}

async function profile(env: Env, me: User, name: string, url: URL): Promise<Response> {
  // One person's posts ONLY. Stranger gets 'everyone' posts, friend or self gets all.
  // Careful hor, this filter must match the image route, else friends-only photo leak.
  const target = await env.DB.prepare("SELECT id, username FROM users WHERE username=?").bind(name).first<User>();
  if (!target) throw new ApiError(404, "No such user");
  const isMe = target.id === me.id;
  const rel = isMe ? "self" : await relation(env, me.id, target.id);
  const full = isMe || rel === "friend";
  const rows = await pagePosts(env, url, "p.user_id=?" + (full ? "" : " AND p.visibility='everyone'"), [target.id]);
  return json(200, { user: { id: target.id, username: target.username, relation: rel }, ...pageBody(rows) });
}

async function createPost(env: Env, req: Request, me: User): Promise<Response> {
  if (Number(req.headers.get("Content-Length") || 0) > MAX_BODY) throw new ApiError(413, "Photo too big lah. Max 1.5 MB.");
  if (!(req.headers.get("Content-Type") || "").startsWith("multipart/form-data")) throw new ApiError(400, "Need multipart upload");
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new ApiError(400, "Bad upload");
  }
  const file = form.get("image");
  const caption = String(form.get("caption") ?? "").trim();
  const visibility = String(form.get("visibility") ?? "friends").trim();
  if (visibility !== "friends" && visibility !== "everyone") throw new ApiError(400, "Visibility must be friends or everyone");
  if (!(file instanceof File)) throw new ApiError(400, "Pick an image first");
  if (file.size > MAX_IMAGE) throw new ApiError(413, "Photo too big lah. Max 1.5 MB.");
  if (caption.length > 300) throw new ApiError(400, "Caption max 300 characters");
  const buf = await file.arrayBuffer();
  const mime = sniffImage(new Uint8Array(buf));
  if (!mime) throw new ApiError(400, "Only JPEG, PNG or WebP");
  // Server must strip EXIF/GPS itself. Browser strip can be skipped by curl, cannot trust lah.
  let clean: Uint8Array;
  try {
    clean = stripMetadata(new Uint8Array(buf), mime);
  } catch (e) {
    if (e instanceof StripError) throw new ApiError(400, "Cannot read that image, file damaged?");
    throw e;
  }

  const res = await env.DB.batch([
    env.DB.prepare("INSERT INTO posts (user_id, caption, visibility, mime, created_at) VALUES (?,?,?,?,?)").bind(
      me.id, caption, visibility, mime, now(),
    ),
    env.DB.prepare("INSERT INTO post_images (post_id, data) VALUES (last_insert_rowid(), ?)").bind(clean.buffer.slice(clean.byteOffset, clean.byteOffset + clean.byteLength)),
  ]);
  return json(200, { id: res[0].meta.last_row_id });
}

async function deletePost(env: Env, me: User, id: number): Promise<Response> {
  const row = await env.DB.prepare("SELECT user_id FROM posts WHERE id=?").bind(id).first<{ user_id: number }>();
  // 404 for both missing and not-yours, dont tell people what exists
  if (!row || row.user_id !== me.id) throw new ApiError(404, "No such post");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM post_images WHERE post_id=?").bind(id),
    env.DB.prepare("DELETE FROM posts WHERE id=?").bind(id),
  ]);
  return json(200, { ok: true });
}

async function serveImage(env: Env, me: User, id: number): Promise<Response> {
  const row = await env.DB.prepare("SELECT user_id, visibility, mime FROM posts WHERE id=?")
    .bind(id)
    .first<{ user_id: number; visibility: string; mime: string }>();
  // same 404 whether missing or forbidden. Checked on EVERY request, so unfriend works at once.
  const allowed =
    !!row && (row.visibility === "everyone" || row.user_id === me.id || (await relation(env, me.id, row.user_id)) === "friend");
  if (!row || !allowed) throw new ApiError(404, "Not found");
  const img = await env.DB.prepare("SELECT data FROM post_images WHERE post_id=?").bind(id).first<{ data: ArrayBuffer | number[] }>();
  if (!img) throw new ApiError(404, "Not found");
  // D1 may hand blobs back as ArrayBuffer or as an array of numbers depending on version. Handle both.
  const body = Array.isArray(img.data) ? new Uint8Array(img.data) : img.data;
  return new Response(body, {
    headers: {
      "Content-Type": row.mime,
      "Cache-Control": "private, no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ---------- router ----------
async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  // CSRF on top of SameSite: if Origin is present on a write, it must be us.
  if (method !== "GET" && method !== "HEAD") {
    const origin = req.headers.get("Origin");
    if (origin && new URL(origin).host !== url.host) throw new ApiError(403, "Bad origin");
  }

  if (!path.startsWith("/api/") && !path.startsWith("/img/")) return env.ASSETS.fetch(req);

  if (method === "GET" && path === "/api/health") return json(200, { ok: true });
  if (method === "POST" && path === "/api/register") return register(env, req);
  if (method === "POST" && path === "/api/login") return login(env, req);
  if (method === "POST" && path === "/api/logout") return logout(env, req);

  // everything below needs login. no login, no entry.
  const me = await requireUser(env, req);

  if (method === "GET" && path === "/api/me") return json(200, { id: me.id, username: me.username });
  if (method === "GET" && path === "/api/users/search") return searchUsers(env, me, url);
  if (method === "GET" && path === "/api/friends") return listFriends(env, me);
  if (method === "POST" && path === "/api/friends/request") return friendRequest(env, req, me);
  const friendAction = /^\/api\/friends\/(accept|decline|remove)$/.exec(path)?.[1];
  if (method === "POST" && friendAction) return friendChange(env, req, me, friendAction);
  if (method === "GET" && path === "/api/feed") return feed(env, me, url);
  if (method === "GET" && path === "/api/explore") return explore(env, me, url);
  let m = path.match(new RegExp(`^/api/profile/(${USERNAME_PATTERN})$`));
  if (method === "GET" && m) return profile(env, me, m[1], url);
  if (method === "POST" && path === "/api/posts") return createPost(env, req, me);
  m = path.match(/^\/api\/posts\/(\d+)$/);
  if (method === "DELETE" && m) return deletePost(env, me, Number(m[1]));
  m = path.match(/^\/img\/(\d+)$/);
  if (method === "GET" && m) return serveImage(env, me, Number(m[1]));

  throw new ApiError(404, "Not found");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof ApiError) return json(e.status, { error: e.message });
      console.error("unhandled", e); // visible in `wrangler tail`, not leaked to the client
      return json(500, { error: "Server kena problem" });
    }
  },
} satisfies ExportedHandler<Env>;
