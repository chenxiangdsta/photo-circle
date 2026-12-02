// Rate-limit checks. Run LAST: failed invite codes are counted per IP, and locally every request is the same IP.
import { Client, makeChecker } from "../scripts/lib.mjs";

const BASE = process.env.BASE;
const { check, done } = makeChecker();
const sfx = Math.random().toString(16).slice(2, 8);

const statuses = [];
for (let i = 0; i < 6; i++) {
  statuses.push((await new Client(BASE).req("POST", "/api/login", { json: { username: "ghost" + sfx, password: "wrong-pass-1" } })).status);
}
check("login: 5 failures then 429", statuses, [401, 401, 401, 401, 401, 429]);

const inv = [];
for (let i = 0; i < 8; i++) {
  inv.push((await new Client(BASE).req("POST", "/api/register", { json: { username: "inv" + sfx + i, password: "password1", invite: "wrong" } })).status);
}
check("invite: gets rate limited", inv.includes(429), true);
check("invite: even the right code is blocked while limited",
  (await new Client(BASE).req("POST", "/api/register", { json: { username: "inv" + sfx + "ok", password: "password1", invite: process.env.INVITE_CODE } })).status, 429);

done();
