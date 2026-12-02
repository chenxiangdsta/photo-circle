# Photo Circle

A small Instagram-style photo sharing app with accounts, friends, and per-post privacy. Python standard library only (no pip, no npm, no build step). Plain HTML/CSS/JS frontend.

## Run

```
python seed.py --demo       # load test users and test posts (see below)
python server.py            # http://127.0.0.1:5175
```

Environment variables: `PORT` (default 5175), `PHOTO_CIRCLE_DATA` (data folder, default `./data`). Use a throwaway data folder for review, e.g. `PHOTO_CIRCLE_DATA=/tmp/pc-demo python seed.py --demo`, with the same variable set when starting the server.

## Test data: see the full product

`seed.py` is the script that generates the test users and test posts. It is safe to run repeatedly (existing users and posts are skipped), and the photos are drawn procedurally, so it needs no internet.

- `python seed.py` creates 4 bot accounts (`sunny_sam`, `ocean_olly`, `night_owl_nia`, `pine_paula`) with 8 public photos, so Explore is never empty. Bots have random passwords and cannot be logged into.
- `python seed.py --demo` does that and also creates 4 logins you can use, with relationships and posts set up so each one sees something different. The password for all of them is `demo-pass-123`.

| Login | Relationships | What to look at |
|---|---|---|
| `alice_demo` | Friends with bob. Has an incoming request from carol. | Accept carol's request on the Friends page, then watch carol's friends-only post appear on Home. |
| `bob_demo` | Friends with alice and carol. | Sees every demo post on Home (both privacy levels). |
| `carol_demo` | Friends with bob. Request to alice is pending. | Sees bob's posts but not alice's friends-only post until alice accepts. |
| `dave_demo` | No friends. | Home is empty. Explore and profile pages show only public posts. |

Posts are labelled in their captions as friends only or everyone. Log in as different users in separate browser windows (or a private window) and compare Home, Explore, Friends, and each profile page. A friends-only post should never be visible to a non-friend, including by direct image URL (`/img/<id>`).

The demo password is public on purpose. Only use `--demo` on a local or throwaway database, never on a real deployment.

## Behaviour

- Register and log in with username and password. Only logged-in users can post or view any image.
- Friends: search by partial username (3+ chars), send request, other side accepts or declines. Mutual. Unfriending takes effect immediately.
- Each post has a privacy setting: `friends` (author and accepted friends) or `everyone` (any logged-in user). Default is `friends`.
- Feeds: Home (own + friends' posts), Explore (public posts by others), and per-user profile pages (that user's posts only, filtered by the viewer's relationship).

Design and architecture details are in `docs/`.

## Where to look when reviewing

- `server.py`: all backend logic. Highest-value areas:
  - Visibility rules: `feed`, `explore`, `profile`, `serve_image` must agree. A `friends` post must never reach a non-friend by any route, including `/img/{id}`.
  - Auth: scrypt hashing, session cookie handling, login rate limiting, Origin check on non-GET requests.
  - Upload handling: type decided by file signature, 5 MB limit, random filenames, multipart parsing.
  - Authorization on delete (author only) and friend actions.
- `static/app.js`: user-supplied text must only be rendered via `textContent` (no `innerHTML`).
- `seed.py`: procedural image generator for demo bots.

## Known limitations (deliberate)

- Runs over plain http locally, so the session cookie is not marked `Secure`. Put it behind https before any real deployment.
- Login attempt tracking is in memory and resets on restart.
- A post's privacy cannot be edited after posting (delete and repost).
- Not in scope: likes, comments, stories, avatars, password reset.
