// Seed Photo Circle through its OWN API, so nothing bypasses the real rules.
//
//   node scripts/seed.mjs --base https://<your-worker>.workers.dev          bots only
//   node scripts/seed.mjs --base http://127.0.0.1:8787 --demo               bots + demo logins
//
// Needs the signup invite code in the INVITE_CODE environment variable (never on the command line).
// Safe to re-run: bots that exist are skipped, demo users are logged into, posts are not duplicated.
// Bots get random passwords that are thrown away, so nobody can log in as a bot.
// Demo logins have a PUBLIC password. Use --demo on local databases only, never on the live site.
//
// Aiyo, photos come from seed-assets/ (made by tools/make_demo_images.py).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, photoForm } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, "..", "seed-assets");
const argv = process.argv.slice(2);
const base = argv.includes("--base") ? argv[argv.indexOf("--base") + 1] : "http://127.0.0.1:8787";
const demo = argv.includes("--demo");
const invite = process.env.INVITE_CODE;
if (!invite) {
  console.error("Set the INVITE_CODE environment variable first (the signup invite code).");
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(join(assets, "manifest.json"), "utf8"));
const photo = (file) => new Uint8Array(readFileSync(join(assets, file)));

async function must(res, what) {
  if (res.status !== 200) throw new Error(`${what} failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  return res;
}

async function upload(client, p, visibility) {
  await must(await client.req("POST", "/api/posts", { form: photoForm(photo(p.file), { caption: p.caption, visibility }) }), `post "${p.caption}"`);
  console.log(`posted (${visibility}) ${p.user}: ${p.caption}`);
}

// ---- bots: all posts public ----
const bots = new Map(); // name -> client, only for bots created in THIS run
for (const name of manifest.bots) {
  const c = new Client(base);
  const r = await c.req("POST", "/api/register", { json: { username: name, password: randomUUID() + randomUUID(), invite } });
  if (r.status === 409) console.log(`${name}: already there, skip`);
  else {
    await must(r, `register ${name}`);
    bots.set(name, c);
    console.log(`${name}: created`);
  }
}
for (const p of manifest.botPosts) {
  if (bots.has(p.user)) await upload(bots.get(p.user), p, "everyone");
}

// ---- demo users: known password, friendships, mixed-visibility posts ----
if (demo) {
  const users = new Map();
  for (const name of manifest.demoUsers) {
    const c = new Client(base);
    let r = await c.req("POST", "/api/login", { json: { username: name, password: manifest.demoPassword } });
    if (r.status === 401) {
      r = await c.req("POST", "/api/register", { json: { username: name, password: manifest.demoPassword, invite } });
      console.log(`${name}: created`);
    } else console.log(`${name}: already there, skip`);
    await must(r, `login/register ${name}`);
    users.set(name, { c, id: r.data.id });
  }
  for (const [a, b, status] of manifest.demoFriendships) {
    await users.get(a).c.req("POST", "/api/friends/request", { json: { username: b } }); // 409 if already done, fine
    if (status === "accepted") await users.get(b).c.req("POST", "/api/friends/accept", { json: { user_id: users.get(a).id } }); // 404 if done, fine
  }
  for (const p of manifest.demoPosts) {
    const u = users.get(p.user);
    const mine = await must(await u.c.req("GET", `/api/profile/${p.user}`), `profile ${p.user}`);
    if (mine.data.posts.some((x) => x.caption === p.caption)) continue; // already seeded
    await upload(u.c, p, p.visibility);
  }
  console.log(`\nDemo logins (password for all: ${manifest.demoPassword}): ${manifest.demoUsers.join(", ")}`);
}
console.log("Done lah.");
