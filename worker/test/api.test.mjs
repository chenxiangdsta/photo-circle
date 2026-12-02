// API checks: auth, invite code, friends, privacy, profile pages. Run via `npm test`.
// Ported from the old Python test script, so behaviour must stay identical.
import { Client, fakePng, makeChecker, photoForm } from "../scripts/lib.mjs";

const BASE = process.env.BASE;
const INVITE = process.env.INVITE_CODE;
const { check, done } = makeChecker();
const sfx = Math.random().toString(16).slice(2, 8);
const an = "alice_" + sfx, bn = "bob_" + sfx, cn = "carol_" + sfx;
const PW = "password1";

const reg = (c, username, invite = INVITE, password = PW) => c.req("POST", "/api/register", { json: { username, password, invite } });
const png = (extra) => fakePng(extra);
const a = new Client(BASE), b = new Client(BASE), c = new Client(BASE), anon = new Client(BASE);

// ---- accounts and invite code ----
check("register a", (await reg(a, an)).status, 200);
check("register b", (await reg(b, bn)).status, 200);
check("register c", (await reg(c, cn)).status, 200);
check("dup username (case-insensitive)", (await reg(new Client(BASE), an.toUpperCase())).status, 409);
check("short pw", (await reg(new Client(BASE), "zzzz" + sfx, INVITE, "short")).status, 400);
check("bad username chars", (await reg(new Client(BASE), "no spaces!")).status, 400);
check("wrong invite code", (await reg(new Client(BASE), "x1_" + sfx, "nope")).status, 403);
check("missing invite code", (await reg(new Client(BASE), "x2_" + sfx, null)).status, 403);
check("wrong login", (await new Client(BASE).req("POST", "/api/login", { json: { username: an, password: "nope12345" } })).status, 401);
const li = await new Client(BASE).req("POST", "/api/login", { json: { username: an, password: PW } });
check("login ok", li.status, 200);
const cookie = li.headers.getSetCookie().join(";");
check("cookie is HttpOnly + SameSite=Strict", /HttpOnly/.test(cookie) && /SameSite=Strict/.test(cookie), true);

// ---- anonymous users get nothing ----
check("anon feed 401", (await anon.req("GET", "/api/feed")).status, 401);
check("anon post 401", (await anon.req("POST", "/api/posts", { form: photoForm(png()) })).status, 401);
check("anon img 401", (await anon.req("GET", "/img/1")).status, 401);
check("anon explore 401", (await anon.req("GET", "/api/explore")).status, 401);
check("health is open", (await anon.req("GET", "/api/health")).status, 200);

// ---- posting and private-by-default ----
let r = await a.req("POST", "/api/posts", { form: photoForm(png(), { caption: "alice pic" }) });
check("a posts", r.status, 200);
const pid = r.data.id;
check("non-image rejected", (await a.req("POST", "/api/posts", { form: photoForm(new TextEncoder().encode("<script>alert(1)</script>")) })).status, 400);
check("oversize image rejected", (await a.req("POST", "/api/posts", { form: photoForm(png(1_600_000)) })).status, 413);
check("caption too long", (await a.req("POST", "/api/posts", { form: photoForm(png(), { caption: "x".repeat(301) }) })).status, 400);
check("a sees own img", (await a.req("GET", `/img/${pid}`)).status, 200);
const img = await a.req("GET", `/img/${pid}`);
check("img bytes round-trip", img.data.length, png().length);
check("img content-type from bytes", img.headers.get("content-type"), "image/png");
check("b cannot see img", (await b.req("GET", `/img/${pid}`)).status, 404);
check("b feed empty", (await b.req("GET", "/api/feed")).data.posts.length, 0);

// ---- friends ----
check("search too short", (await a.req("GET", "/api/users/search?q=ab")).status, 400);
check("search finds a", (await b.req("GET", "/api/users/search?q=" + an.slice(0, 5))).data.users.some((u) => u.username === an), true);
check("b requests a", (await b.req("POST", "/api/friends/request", { json: { username: an } })).status, 200);
check("pending: b still blind", (await b.req("GET", `/img/${pid}`)).status, 404);
check("c cannot accept for others", (await c.req("POST", "/api/friends/accept", { json: { user_id: 1 } })).status, 404);
const uidB = (await b.req("GET", "/api/me")).data.id;
check("a accepts", (await a.req("POST", "/api/friends/accept", { json: { user_id: uidB } })).status, 200);
check("b sees img now", (await b.req("GET", `/img/${pid}`)).status, 200);
check("b feed has post", (await b.req("GET", "/api/feed")).data.posts.length, 1);
check("c still blind", (await c.req("GET", `/img/${pid}`)).status, 404);
check("c feed empty", (await c.req("GET", "/api/feed")).data.posts.length, 0);
check("c cannot delete a's post", (await c.req("DELETE", `/api/posts/${pid}`)).status, 404);
check("b cannot delete a's post", (await b.req("DELETE", `/api/posts/${pid}`)).status, 404);
check("bad origin blocked", (await b.req("POST", "/api/friends/request", { json: { username: cn }, headers: { Origin: "http://evil.example" } })).status, 403);
const uidA = (await a.req("GET", "/api/me")).data.id;
check("b unfriends", (await b.req("POST", "/api/friends/remove", { json: { user_id: uidA } })).status, 200);
check("after unfriend b blind", (await b.req("GET", `/img/${pid}`)).status, 404);
check("a deletes own", (await a.req("DELETE", `/api/posts/${pid}`)).status, 200);
check("img gone", (await a.req("GET", `/img/${pid}`)).status, 404);
check("logout", (await a.req("POST", "/api/logout", { json: {} })).status, 200);
check("session dead after logout", (await a.req("GET", "/api/me")).status, 401);

// ---- privacy setting ----
const a2 = new Client(BASE);
await a2.req("POST", "/api/login", { json: { username: an, password: PW } });
check("bad visibility rejected", (await a2.req("POST", "/api/posts", { form: photoForm(png(), { visibility: "public" }) })).status, 400);
const dflt = (await a2.req("POST", "/api/posts", { form: photoForm(png(), { caption: "default" }) })).data.id;
const pub = (await a2.req("POST", "/api/posts", { form: photoForm(png(), { caption: "pub", visibility: "everyone" }) })).data.id;
const priv = (await a2.req("POST", "/api/posts", { form: photoForm(png(), { caption: "priv", visibility: "friends" }) })).data.id;
check("default is friends: stranger blind", (await c.req("GET", `/img/${dflt}`)).status, 404);
check("everyone post: stranger sees img", (await c.req("GET", `/img/${pub}`)).status, 200);
check("friends post: stranger blind", (await c.req("GET", `/img/${priv}`)).status, 404);
check("everyone post: anon still 401", (await anon.req("GET", `/img/${pub}`)).status, 401);
const ex = (await c.req("GET", "/api/explore")).data.posts.map((p) => p.id);
check("explore has public post", ex.includes(pub), true);
check("explore hides friends posts", ex.includes(priv) || ex.includes(dflt), false);
check("own posts not in own explore", (await a2.req("GET", "/api/explore")).data.posts.some((p) => p.id === pub), false);
check("c home feed excludes strangers' public", (await c.req("GET", "/api/feed")).data.posts.some((p) => p.id === pub), false);
check("owner home feed has all 3", (await a2.req("GET", "/api/feed")).data.posts.length, 3);

// ---- profile pages ----
r = await c.req("GET", `/api/profile/${an}`);
check("stranger profile 200", r.status, 200);
check("stranger sees only public", r.data.posts.map((p) => p.id), [pub]);
check("stranger relation none", r.data.user.relation, "none");
check("all posts are the owner's", r.data.posts.every((p) => p.username === an), true);
r = await a2.req("GET", `/api/profile/${an}`);
check("self sees all 3", [r.data.posts.length, r.data.user.relation], [3, "self"]);
check("anon profile 401", (await anon.req("GET", `/api/profile/${an}`)).status, 401);
check("unknown profile 404", (await c.req("GET", "/api/profile/nobody_" + sfx)).status, 404);
await c.req("POST", "/api/friends/request", { json: { username: an } });
const uidC = (await c.req("GET", "/api/me")).data.id;
check("pending: still public only", (await c.req("GET", `/api/profile/${an}`)).data.posts.length, 1);
check("relation sent", (await c.req("GET", `/api/profile/${an}`)).data.user.relation, "sent");
check("relation incoming", (await a2.req("GET", `/api/profile/${cn}`)).data.user.relation, "incoming");
await a2.req("POST", "/api/friends/accept", { json: { user_id: uidC } });
r = await c.req("GET", `/api/profile/${an}`);
check("friend sees all 3", [r.data.posts.length, r.data.user.relation], [3, "friend"]);
check("friend can load friends-only img", (await c.req("GET", `/img/${priv}`)).status, 200);
await a2.req("POST", "/api/friends/remove", { json: { user_id: uidC } });
check("after unfriend public only again", (await c.req("GET", `/api/profile/${an}`)).data.posts.length, 1);
check("after unfriend friends-only img blocked", (await c.req("GET", `/img/${priv}`)).status, 404);

// ---- image route edge cases ----
check("img: nonexistent id 404", (await c.req("GET", "/img/99999999")).status, 404);
check("img: non-numeric id 404", (await c.req("GET", "/img/abc")).status, 404);
check("img: owner can always load friends-only", (await a2.req("GET", `/img/${priv}`)).status, 200);
check("img: stranger (non-friend) loads everyone post", (await b.req("GET", `/img/${pub}`)).status, 200);

// ---- paging + cursor: visibility must hold on EVERY page, not just the first ----
for (const path of ["/api/feed", "/api/explore", `/api/profile/${an}`]) {
  check(`bad cursor 400 (${path})`, (await c.req("GET", `${path}?before=abc`)).status, 400);
  check(`negative cursor 400 (${path})`, (await c.req("GET", `${path}?before=-1`)).status, 400);
  check(`fractional cursor 400 (${path})`, (await c.req("GET", `${path}?before=1.5`)).status, 400);
  check(`cursor 0 means first page (${path})`, (await c.req("GET", `${path}?before=0`)).status, 200);
}
const manyPub = [];
for (let i = 0; i < 10; i++) {
  manyPub.push((await a2.req("POST", "/api/posts", { form: photoForm(png(), { caption: "p" + i, visibility: "everyone" }) })).data.id);
}
const allPub = [pub, ...manyPub].sort((x, y) => y - x); // newest first, 11 public posts
for (const [label, path] of [["explore", "/api/explore"], ["profile", `/api/profile/${an}`]]) {
  const p1 = (await c.req("GET", path)).data;
  check(`${label}: page 1 has 10, more=true`, [p1.posts.length, p1.more], [10, true]);
  const p2 = (await c.req("GET", `${path}?before=${p1.posts[9].id}`)).data;
  check(`${label}: page 2 has the last 1, more=false`, [p2.posts.length, p2.more], [1, false]);
  const ids = [...p1.posts, ...p2.posts].map((p) => p.id);
  check(`${label}: paging returns each public post once, newest first`, ids, allPub);
  check(`${label}: no friends-only post on any page`, ids.includes(priv) || ids.includes(dflt), false);
}
check("owner feed pages: 13 posts, 10 then 3", await (async () => {
  const p1 = (await a2.req("GET", "/api/feed")).data;
  const p2 = (await a2.req("GET", `/api/feed?before=${p1.posts[9].id}`)).data;
  return [p1.posts.length, p1.more, p2.posts.length, p2.more];
})(), [10, true, 3, false]);
check("stranger feed still empty after all that", (await c.req("GET", "/api/feed")).data.posts.length, 0);

done();
