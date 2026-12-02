// Failed-attempt limiter, backed by D1 table login_attempts. Pulled out of index.ts so it
// is one small unit. Issue #2: the old Python FAILS dict grew forever, aiyo. Chu Kang
// very tired of fixing the same thing in every language hor.

export const FAIL_LIMIT = 5; // per key (one username from one IP, or one IP for signups)
export const IP_LOGIN_LIMIT = 20; // all usernames from one IP, higher so shared wifi never kena
export const FAIL_WINDOW = 300; // seconds. Login rows older than this count for nothing.
export const SIGNUP_LIMIT = 20; // signup attempts per IP per hour. Open signup, so stop one script filling the free DB.
export const SIGNUP_WINDOW = 3600; // seconds. Longest window of any limiter, so tidy-up keeps rows this long.
export const MAX_ROWS = 50_000; // hard cap on table size, whatever the attacker does
export const MAX_USERNAME = 20; // same as USERNAME_RE upper bound in index.ts

const now = () => Math.floor(Date.now() / 1000);

// Keys for one login attempt. Caller must reject long usernames first (see usernameOk),
// but we clamp again here lah, belt and suspenders, because garbage-in key = DB bloat.
export function loginKeys(username: string, ip: string): { user: string; ip: string } {
  const u = username.trim().toLowerCase().slice(0, MAX_USERNAME);
  return { user: "login|" + u + "|" + ip, ip: "loginip|" + ip };
}

// Absurdly long username? Cannot be a real one (real ones are 3-20), so no need to touch DB.
export function usernameOk(username: string): boolean {
  return username.length <= MAX_USERNAME;
}

export async function tooMany(db: D1Database, key: string, limit = FAIL_LIMIT, window = FAIL_WINDOW): Promise<boolean> {
  const r = await db
    .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE key=? AND at>?")
    .bind(key, now() - window)
    .first<{ n: number }>();
  return (r?.n ?? 0) >= limit;
}

// Only ever writes on failure. Two cheap deletes ride along in the same batch:
//  1. expired rows (older than the longest window, the signup hour): range scan on idx_attempts_at (migration 0002), touches only dead rows,
//     so an attacker cannot make it expensive. Without that index it was a full table
//     scan every failure, wah lau, that one is the real DoS lah.
//  2. hard cap: rowid is only ever increasing, so "rowid <= max - MAX_ROWS" is a primary-key
//     lookup, no counting. Table can never be much more than MAX_ROWS even if 1 million
//     IPs spray at us. Downside: flood can push out other people's fresh rows. Better than
//     the database dying, so accept lor.
export async function noteFail(db: D1Database, ...keys: string[]): Promise<void> {
  const t = now();
  await db.batch([
    ...keys.map((k) => db.prepare("INSERT INTO login_attempts (key, at) VALUES (?,?)").bind(k, t)),
    db.prepare("DELETE FROM login_attempts WHERE at<?").bind(t - SIGNUP_WINDOW),
    db.prepare("DELETE FROM login_attempts WHERE rowid <= (SELECT MAX(rowid) FROM login_attempts) - ?").bind(MAX_ROWS),
  ]);
}

export async function clearFails(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM login_attempts WHERE key=?").bind(key).run();
}
