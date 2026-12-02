# Photo Circle

A small Instagram-style photo sharing app: accounts, friend requests, per-post privacy, Home / Explore feeds and profile pages. TypeScript on Cloudflare Workers with a D1 database, plain HTML/CSS/JS frontend. It is a demo for about 10 invited users and runs on Cloudflare's free plan.

Live demo: https://photo-circle.photo-circle-worker.workers.dev (signup needs the invite code from the owner).

## Behaviour

- Sign up needs a shared **invite code** (a Cloudflare secret). Only logged-in users can post or view any image.
- Friends: search by partial username (3+ chars), send a request, the other side accepts or declines. Mutual. Unfriending takes effect immediately.
- Each post is `friends` (author and accepted friends) or `everyone` (any logged-in user). Default is `friends`.
- Feeds: Home (own + friends' posts), Explore (public posts by others), and a profile page per user (that user's posts only, filtered by the viewer's relationship).
- The browser resizes photos to 1600 px and re-encodes them before upload, which removes EXIF metadata (GPS location, camera info). The server also strips metadata from every upload (JPEG EXIF/XMP/IPTC/comments, PNG eXIf/text/time chunks, WebP EXIF/XMP) before storing it, so direct API uploads are cleaned too. The ICC colour profile is kept; the EXIF orientation tag is removed with the rest of EXIF.

Design and architecture details are in `docs/`.

## Run it locally

Needs Node 20+. Everything is in `worker/`.

```
cd worker
npm install
echo INVITE_CODE=local-demo-invite > .dev.vars        # local-only invite code (file is gitignored)
npx wrangler d1 migrations apply DB --local
npx wrangler dev                                       # http://localhost:8787
```

On Windows PowerShell where scripts are blocked, use `npx.cmd` instead of `npx`.

## Test data: see the full product

`worker/scripts/seed.mjs` creates test users and test posts through the app's own API, so it exercises the real rules. It needs the invite code in the `INVITE_CODE` environment variable. It is safe to run repeatedly (existing users and posts are skipped), and the photos are pre-drawn files in `worker/seed-assets/`, so it needs no internet.

```
cd worker
INVITE_CODE=local-demo-invite node scripts/seed.mjs --demo --base http://localhost:8787
```

PowerShell: `$env:INVITE_CODE='local-demo-invite'; node scripts/seed.mjs --demo --base http://localhost:8787`

- Without `--demo` it creates 4 bot accounts (`sunny_sam`, `ocean_olly`, `night_owl_nia`, `pine_paula`) with 8 public photos, so Explore is never empty. Bots get random passwords that are discarded, so nobody can log in as them.
- With `--demo` it also creates 4 logins you can use, with relationships and posts set up so each one sees something different. The password for all of them is `demo-pass-123`.

| Login | Relationships | What to look at |
|---|---|---|
| `alice_demo` | Friends with bob. Has an incoming request from carol. | Accept carol's request on the Friends page, then watch carol's friends-only post appear on Home. |
| `bob_demo` | Friends with alice and carol. | Sees every demo post on Home (both privacy levels). |
| `carol_demo` | Friends with bob. Request to alice is pending. | Sees bob's posts but not alice's friends-only post until alice accepts. |
| `dave_demo` | No friends. | Home is empty. Explore and profile pages show only public posts. |

Posts are labelled in their captions as friends only or everyone. Log in as different users in separate browser windows (or a private window) and compare Home, Explore, Friends and each profile page. A friends-only post must never be visible to a non-friend, including by direct image URL (`/img/<id>`).

The demo password is public on purpose. Use `--demo` on local databases only, never on the live site.

To redraw the photos: `python tools/make_demo_images.py` (Python standard library only).

## Automated tests

```
cd worker
npm test
```

Applies the migrations to a throwaway local database, starts a local Worker, and runs 85 checks (accounts, invite code, privacy, friends, profile pages, per-login demo views, rate limits). It touches nothing on Cloudflare.

## Deploy (owner only)

```
cd worker
npx wrangler d1 create photo-circle          # copy the database_id into wrangler.jsonc
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put INVITE_CODE          # you choose the code; it is never committed
npx wrangler deploy
INVITE_CODE=<the same code> node scripts/seed.mjs --base https://<your-worker>.workers.dev   # bots only
```

Migrations are additive, so redeploying never touches existing data, including the bots.

## Where to look when reviewing

- `worker/src/index.ts`: the whole backend. Highest-value areas:
  - Visibility rules: `feed`, `explore`, `profile` and `serveImage` must agree. A `friends` post must never reach a non-friend by any route, including `/img/{id}`.
  - Auth: PBKDF2 hashing, session cookie, rate limiting stored in D1, Origin check on non-GET requests, invite code handling.
  - Upload handling: type decided by file signature, 1.5 MB limit, metadata stripped (`worker/src/strip.ts`), blob storage in D1.
  - Authorization on delete (author only) and friend actions.
- `worker/public/app.js`: user-supplied text must only be rendered via `textContent` (no `innerHTML`), plus the client-side resize and EXIF strip.
- `worker/migrations/0001_init.sql`: schema and indexes.

## Known limitations (deliberate)

- The server strips metadata but cannot rotate pixels, so a raw API upload that relies on the EXIF orientation tag may display sideways (the browser path bakes orientation in before upload).
- The free plan allows 10 ms of CPU per request. Password hashing is the heaviest step, so it is measured after deploy.
- A post's privacy cannot be edited after posting (delete and repost).
- Not built: password reset, email verification, reporting and blocking, account deletion. Fine for an invite-only demo, required before opening signup to the public.
- Not in scope: likes, comments, stories, avatars.

The earlier Python standard-library version of this app (SQLite on local disk) is in git history, before the Cloudflare rewrite.
