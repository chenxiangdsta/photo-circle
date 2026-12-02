// Rate-limit checks. Run last. Locally every normal request shares one IP ("local"), so the signup
// test uses made-up CF-Connecting-IP headers. On Cloudflare that header is set by the edge and cannot be faked.
import { Client, makeChecker } from "../scripts/lib.mjs";

const BASE = process.env.BASE;
const { check, done } = makeChecker();
const sfx = Math.random().toString(16).slice(2, 8);

const statuses = [];
for (let i = 0; i < 6; i++) {
  statuses.push((await new Client(BASE).req("POST", "/api/login", { json: { username: "ghost" + sfx, password: "wrong-pass-1" } })).status);
}
check("login: 5 failures then 429", statuses, [401, 401, 401, 401, 401, 429]);

const signup = (i, ip) =>
  new Client(BASE).req("POST", "/api/register", { json: { username: `bulk${sfx}${i}`, password: "password1" }, headers: { "CF-Connecting-IP": ip } });
const results = [];
for (let i = 0; i < 21; i++) results.push((await signup(i, "198.51.100.7")).status);
check("signup: first 20 from one IP succeed", results.slice(0, 20).every((s) => s === 200), true);
check("signup: 21st from the same IP gets 429", results[20], 429);
check("signup: a different IP is unaffected", (await signup(99, "198.51.100.8")).status, 200);

done();
