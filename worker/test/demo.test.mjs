// Checks that the --demo seed produces a different view per login. Run after `seed.mjs --demo`.
import { Client, makeChecker } from "../scripts/lib.mjs";

const BASE = process.env.BASE;
const { check, done } = makeChecker();
const PW = "demo-pass-123";

const clients = {};
for (const u of ["alice_demo", "bob_demo", "carol_demo", "dave_demo"]) {
  clients[u] = new Client(BASE);
  const r = await clients[u].req("POST", "/api/login", { json: { username: u, password: PW } });
  check(`login ${u}`, r.status, 200);
}
// "AliceF" = Alice's friends-only post, "AliceE" = Alice's public (everyone) post
const tag = (posts) => posts.map((p) => p.caption.split(":")[0] + (p.visibility === "friends" ? "F" : "E")).sort();
const home = async (u) => tag((await clients[u].req("GET", "/api/feed")).data.posts);

check("alice home: own 2 + bob's 2", await home("alice_demo"), ["AliceE", "AliceF", "BobE", "BobF"]);
check("bob home: everything", await home("bob_demo"), ["AliceE", "AliceF", "BobE", "BobF", "CarolE", "CarolF"]);
check("carol home: own + bob's (alice only pending)", await home("carol_demo"), ["BobE", "BobF", "CarolE", "CarolF"]);
check("dave home empty", await home("dave_demo"), []);
const exploreDemo = (await clients.dave_demo.req("GET", "/api/explore")).data.posts.filter((p) => p.username.endsWith("_demo"));
check("dave explore: only public demo posts", exploreDemo.map((p) => p.caption.split(":")[0]).sort(), ["Alice", "Bob", "Carol"]);
check("dave sees carol profile: public only", tag((await clients.dave_demo.req("GET", "/api/profile/carol_demo")).data.posts), ["CarolE"]);
check("alice sees carol profile: public only (pending)", tag((await clients.alice_demo.req("GET", "/api/profile/carol_demo")).data.posts), ["CarolE"]);
let f = (await clients.alice_demo.req("GET", "/api/friends")).data;
check("alice: 1 friend, 1 incoming, 0 sent", [f.friends.length, f.incoming.length, f.sent.length], [1, 1, 0]);
f = (await clients.carol_demo.req("GET", "/api/friends")).data;
check("carol: 1 friend, 0 incoming, 1 sent", [f.friends.length, f.incoming.length, f.sent.length], [1, 0, 1]);
const bots = (await clients.dave_demo.req("GET", "/api/explore")).data.posts.filter((p) => !p.username.endsWith("_demo"));
check("bot photos show on Explore", bots.length > 0, true);

done();
