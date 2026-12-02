// `npm test`: start a LOCAL Worker with a throwaway database, run every check, shut it down.
// Nothing here touches Cloudflare. Aiyo, so many steps just to test one app.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const state = join(root, ".wrangler", "test-state");
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const INVITE = "test-invite-code";
const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", BASE, INVITE_CODE: INVITE };

rmSync(state, { recursive: true, force: true }); // fresh database every run
console.log("Applying migrations to a fresh local database...");
execFileSync(process.execPath, [wrangler, "d1", "migrations", "apply", "DB", "--local", "--persist-to", state], { cwd: root, env, stdio: "inherit" });

console.log("Starting local Worker...");
const dev = spawn(process.execPath, [wrangler, "dev", "--local", "--port", String(PORT), "--persist-to", state, "--var", `INVITE_CODE:${INVITE}`], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
dev.stdout.on("data", (d) => (log += d));
dev.stderr.on("data", (d) => (log += d));

function stop() {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(dev.pid), "/T", "/F"]);
  else dev.kill("SIGTERM");
}

async function waitUp() {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(BASE + "/api/health")).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Worker did not start in 60s. Output:\n" + log);
}

const steps = [
  ["API checks", ["test/api.test.mjs"]],
  ["Metadata stripping", ["test/strip.test.mjs"]],
  ["Seed bots + demo users", ["scripts/seed.mjs", "--demo", "--base", BASE]],
  ["Demo user views", ["test/demo.test.mjs"]],
  ["Rate limits", ["test/ratelimit.test.mjs"]],
  ["Per-IP login limit (last)", ["test/ratelimit-ip.test.mjs"]],
];

let failed = false;
try {
  await waitUp();
  for (const [name, args] of steps) {
    console.log(`\n=== ${name} ===`);
    const r = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
    if (r.status !== 0) {
      failed = true;
      console.log(`!! ${name} FAILED`);
      break;
    }
  }
} catch (e) {
  failed = true;
  console.error(String(e));
} finally {
  stop();
}
console.log(failed ? "\nSOME TESTS FAILED" : "\nALL TESTS PASSED");
process.exit(failed ? 1 : 0);
