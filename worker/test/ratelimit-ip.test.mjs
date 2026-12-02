// Per-IP login limit + username bounds (issue #2). Run AFTER ratelimit.test.mjs, and LAST of all:
// locally every request is one IP, so this burns the whole per-IP login budget. Aiyo.
import { Client, makeChecker } from "../scripts/lib.mjs";

const BASE = process.env.BASE;
const { check, done } = makeChecker();
const sfx = Math.random().toString(16).slice(2, 8);
const login = (username) => new Client(BASE).req("POST", "/api/login", { json: { username, password: "wrong-pass-1" } });

// absurdly long username: bounced early with the same generic error, no DB key made
check("long username rejected early (401)", (await login("x".repeat(5000))).status, 401);
check("long username rejected before limit check", (await login("y".repeat(21))).status, 401);

// every username is used ONCE, so the per-user key never trips. Only the per-IP limit can stop this.
let first429 = -1;
for (let i = 0; i < 40; i++) {
  if ((await login("rot" + sfx + i)).status === 429) {
    first429 = i;
    break;
  }
}
check("rotating usernames from one IP gets 429", first429 > 0, true);
check("per-IP limit is higher than per-user limit (5)", first429 > 5 || first429 < 0, true);
check("fresh username is blocked too", (await login("fresh" + sfx)).status, 429);

done();
