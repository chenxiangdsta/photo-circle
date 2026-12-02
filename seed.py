"""Seed Photo Circle with demo content.

  python seed.py          4 bot accounts + 8 public landscape photos (Explore is never empty)
  python seed.py --demo   the above, PLUS 4 demo logins with friendships, a pending request,
                          and a mix of friends-only / public posts, to see every feature

Wah lao, now I must be a painter also? Boss never pay me for this one leh.
Photos are drawn procedurally with stdlib only (no Pillow, no downloads, no internet).
Safe to run many times: anything that already exists is left alone.
Bots get random unknown passwords (cannot log in). Demo users get a PUBLIC password,
so only use --demo on a local or throwaway database.
"""
import math
import os
import random
import secrets
import struct
import sys
import time
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import server  # reuse the real DB setup + password hashing, dont reinvent

SIZE = 512


# ---------- tiny drawing kit ----------
def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else hi if v > hi else v


def hexc(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def mix(a, b, t):
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(3))


def grad(stops):
    """stops = [(pos, '#hex'), ...] -> function y -> rgb."""
    st = [(p, hexc(c)) for p, c in stops]

    def f(y):
        if y <= st[0][0]:
            return st[0][1]
        for (p0, c0), (p1, c1) in zip(st, st[1:]):
            if y <= p1:
                return mix(c0, c1, (y - p0) / (p1 - p0))
        return st[-1][1]
    return f


def ridge(rng, base, amp, teeth=0.0, tooth_freq=60):
    """Column heights for a hilly skyline. teeth > 0 adds pine-tree zigzag."""
    terms = [(amp / (i + 1) ** 0.9, 3.0 * 1.9 ** i * (0.8 + rng.random() * 0.4), rng.random() * 6.28)
             for i in range(4)]
    out = []
    for xi in range(SIZE):
        x = xi / SIZE
        h = base + sum(a * math.sin(f * x + p) for a, f, p in terms)
        if teeth:
            h += teeth * (abs((x * tooth_freq) % 1 * 2 - 1) - 0.5)
        out.append(h)
    return out


def flat(h):
    return [h] * SIZE


def hash01(a, b):
    n = (a * 374761393 + b * 668265263) & 0xFFFFFFFF
    n = ((n ^ (n >> 13)) * 1274126177) & 0xFFFFFFFF
    return (n ^ (n >> 16)) / 0xFFFFFFFF


def render(sky, extras=None, layers=()):
    px = 1.5 / SIZE
    rows = []
    for yi in range(SIZE):
        y = yi / SIZE
        base = sky(y)
        row = bytearray()
        for xi in range(SIZE):
            x = xi / SIZE
            c = extras(x, y, base, xi, yi) if extras else base
            for hs, col, shade in layers:
                d = y - hs[xi]
                if d > -px:
                    a = 1.0 if d > px else (d + px) / (2 * px)
                    cc = col if not shade else tuple(v * (1 - shade * min(d * 4, 1)) for v in col)
                    c = (c[0] + (cc[0] - c[0]) * a, c[1] + (cc[1] - c[1]) * a, c[2] + (cc[2] - c[2]) * a)
            row += bytes((max(0, min(255, int(c[0]))), max(0, min(255, int(c[1]))), max(0, min(255, int(c[2])))))
        rows.append(bytes(row))
    return rows


def png_bytes(rows):
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + r for r in rows)
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def sun_glow(sx, sy, r, disc, glow, strength=0.6, spread=0.03):
    disc, glow = hexc(disc), hexc(glow)

    def extras(x, y, c, xi, yi):
        d2 = (x - sx) ** 2 + (y - sy) ** 2
        g = math.exp(-d2 / spread) * strength
        c = (c[0] + glow[0] * g, c[1] + glow[1] * g, c[2] + glow[2] * g)
        a = clamp((r + 0.004 - math.sqrt(d2)) / 0.008)
        return mix(c, disc, a) if a > 0 else c
    return extras


# ---------- scenes ----------
def sunset(seed):
    rng = random.Random(seed)
    sky = grad([(0, "#2b1055"), (0.4, "#b2379b"), (0.62, "#ff8a5c"), (1, "#ffc27a")])
    ex = sun_glow(0.3 + rng.random() * 0.4, 0.6, 0.075, "#fff0c8", "#ff9a50")
    layers = [(ridge(rng, 0.66, 0.05), hexc("#7a3578"), 0),
              (ridge(rng, 0.74, 0.06), hexc("#45215c"), 0),
              (ridge(rng, 0.85, 0.05), hexc("#1a0c2e"), 0)]
    return render(sky, ex, layers)


def ocean(seed):
    rng = random.Random(seed)
    hz = 0.55
    sx = 0.3 + rng.random() * 0.4
    sky = grad([(0, "#1b3a73"), (0.3, "#6a6fb5"), (hz - 0.001, "#ffb578"), (hz, "#16507a"), (1, "#06192e")])
    ph = rng.random() * 6

    def extras(x, y, c, xi, yi):
        if y < hz:
            g = math.exp(-((x - sx) ** 2 + (y - hz + 0.03) ** 2) / 0.02) * 0.5
            c = (c[0] + 255 * g, c[1] + 170 * g, c[2] + 90 * g)
            a = clamp((0.06 - math.hypot(x - sx, y - hz + 0.015)) / 0.006)
            return mix(c, (255, 240, 205), a) if a > 0 else c
        t = y - hz
        streak = math.exp(-((x - sx) / (0.015 + t * 0.35)) ** 2) * (0.45 + 0.55 * math.sin(t * 260 + ph + x * 9))
        streak = max(0.0, streak) * max(0.0, 1 - t * 1.4)
        wave = 0.06 * math.sin(t * 150 + x * 12 + ph)
        return (c[0] * (1 + wave) + 255 * streak, c[1] * (1 + wave) + 190 * streak, c[2] * (1 + wave) + 120 * streak)
    return render(sky, extras)


def dunes(seed):
    rng = random.Random(seed)
    sky = grad([(0, "#f7b27a"), (0.5, "#ffd9a0"), (1, "#fff0cf")])
    ex = sun_glow(0.7 - rng.random() * 0.3, 0.38, 0.05, "#fffbe8", "#ffd9a0", 0.5, 0.05)
    layers = [(ridge(rng, 0.58, 0.045), hexc("#e6a468"), 0.15),
              (ridge(rng, 0.70, 0.06), hexc("#c97b45"), 0.25),
              (ridge(rng, 0.84, 0.07), hexc("#8f4a2b"), 0.3)]
    return render(sky, ex, layers)


def starry(seed):
    rng = random.Random(seed)
    sky = grad([(0, "#03050f"), (0.6, "#10224f"), (1, "#27407d")])
    mx, my = 0.7, 0.24

    def extras(x, y, c, xi, yi):
        g = math.exp(-((x - mx) ** 2 + (y - my) ** 2) / 0.015) * 0.35
        c = (c[0] + 180 * g, c[1] + 200 * g, c[2] + 255 * g)
        h = hash01(xi // 2, yi // 2)
        if h < 0.006:
            b = 120 + 135 * hash01(xi // 2 + 7, yi // 2 + 3)
            c = (max(c[0], b), max(c[1], b), max(c[2], b * 0.95))
        # crescent moon = bright disc minus a shifted disc
        a1 = clamp((0.06 - math.hypot(x - mx, y - my)) / 0.006)
        a2 = clamp((0.055 - math.hypot(x - mx - 0.03, y - my + 0.012)) / 0.006)
        a = max(0.0, a1 - a2)
        return mix(c, (250, 246, 220), a) if a > 0 else c
    layers = [(ridge(rng, 0.82, 0.05), hexc("#101a3a"), 0),
              (ridge(rng, 0.92, 0.04, teeth=0.02, tooth_freq=70), hexc("#050812"), 0)]
    return render(sky, extras, layers)


def forest(seed):
    rng = random.Random(seed)
    sky = grad([(0, "#dcefe9"), (0.55, "#a5d1c6"), (1, "#7fb7ae")])
    layers = [(ridge(rng, 0.52, 0.05, 0.015, 40), hexc("#9ccbbf"), 0),
              (ridge(rng, 0.62, 0.05, 0.02, 50), hexc("#6aa797"), 0),
              (ridge(rng, 0.74, 0.05, 0.025, 60), hexc("#34766a"), 0),
              (ridge(rng, 0.88, 0.04, 0.03, 70), hexc("#0f3a33"), 0)]
    return render(sky, None, layers)


def aurora(seed):
    rng = random.Random(seed)
    sky = grad([(0, "#02030a"), (0.7, "#081a35"), (1, "#0d2b4a")])
    p1, p2 = rng.random() * 6, rng.random() * 6

    def extras(x, y, c, xi, yi):
        r, g, b = c
        for off, ph, col, s in ((0.0, p1, (60, 255, 170), 1.0), (0.12, p2, (150, 90, 255), 0.7)):
            mid = 0.33 + off + 0.07 * math.sin(x * 5 + ph) + 0.03 * math.sin(x * 13 + ph * 2)
            k = math.exp(-((y - mid) / 0.06) ** 2) * (0.65 + 0.35 * math.sin(x * 95 + ph)) * s
            r, g, b = r + col[0] * k * 0.8, g + col[1] * k * 0.8, b + col[2] * k * 0.8
        if hash01(xi // 2, yi // 2) < 0.004 and y < 0.6:
            v = 140 + 115 * hash01(xi // 2 + 5, yi // 2 + 9)
            r, g, b = max(r, v), max(g, v), max(b, v)
        return (r, g, b)
    layers = [(ridge(rng, 0.9, 0.03, teeth=0.03, tooth_freq=55), hexc("#02040a"), 0)]
    return render(sky, extras, layers)


# username, then (scene, seed, caption, minutes_ago). Interleaved so Explore looks natural.
BOTS = ["sunny_sam", "ocean_olly", "night_owl_nia", "pine_paula"]
POSTS = [
    ("pine_paula", forest, 2, "Misty morning on the ridge", 600),
    ("sunny_sam", dunes, 5, "Golden hour on the dunes", 540),
    ("night_owl_nia", starry, 1, "Clear skies and a crescent moon", 470),
    ("ocean_olly", ocean, 3, "Sun going down over the water", 400),
    ("sunny_sam", sunset, 4, "Purple skies tonight", 330),
    ("pine_paula", forest, 9, "Lost in the pines", 240),
    ("night_owl_nia", aurora, 6, "Chasing the northern lights", 150),
    ("ocean_olly", ocean, 8, "Calm evening, no wind", 60),
]


# ---------- demo mode: logins you can actually use, to see every feature ----------
# These passwords are PUBLIC and for local demo only. Never run --demo on a real deployment.
DEMO_PASSWORD = "demo-pass-123"
DEMO_USERS = ["alice_demo", "bob_demo", "carol_demo", "dave_demo"]
# (requester, addressee, status). Gives each login a different view of the app:
#   alice_demo: friends with bob, has an INCOMING request from carol
#   bob_demo:   friends with alice and carol
#   carol_demo: friends with bob, has a SENT (pending) request to alice
#   dave_demo:  no relationships at all (a stranger to everyone)
DEMO_FRIENDSHIPS = [
    ("alice_demo", "bob_demo", "accepted"),
    ("bob_demo", "carol_demo", "accepted"),
    ("carol_demo", "alice_demo", "pending"),
]
# (user, scene, seed, caption, visibility, minutes_ago)
DEMO_POSTS = [
    ("carol_demo", starry, 21, "Carol: stargazing (friends only)", "friends", 300),
    ("alice_demo", dunes, 22, "Alice: desert trip (everyone)", "everyone", 260),
    ("bob_demo", ocean, 23, "Bob: beach day (friends only)", "friends", 200),
    ("alice_demo", sunset, 24, "Alice: sunset from home (friends only)", "friends", 140),
    ("carol_demo", aurora, 25, "Carol: northern lights (everyone)", "everyone", 90),
    ("bob_demo", forest, 26, "Bob: hike (everyone)", "everyone", 30),
]


def uid_of(con, name):
    return con.execute("SELECT id FROM users WHERE username=?", (name,)).fetchone()["id"]


def ensure_user(con, name, password=None):
    """Create user if missing. password None = random unknown one (bots can never log in)."""
    if con.execute("SELECT 1 FROM users WHERE username=?", (name,)).fetchone():
        print(f"{name}: already there, skip")
        return
    salt = secrets.token_bytes(16)
    pw = server.hash_pw(password or secrets.token_urlsafe(24), salt)
    con.execute("INSERT INTO users (username, pw_salt, pw_hash, created_at) VALUES (?,?,?,?)",
                (name, salt, pw, int(time.time())))
    print(f"{name}: created")


def ensure_post(con, name, scene, seed, caption, visibility, mins):
    uid = uid_of(con, name)
    # skip if this user already has this caption, so re-running dont duplicate
    if con.execute("SELECT 1 FROM posts WHERE user_id=? AND caption=?", (uid, caption)).fetchone():
        return
    print(f"drawing {name}: {caption} ...", flush=True)
    filename = secrets.token_hex(16) + ".png"
    with open(os.path.join(server.UPLOADS, filename), "wb") as f:
        f.write(png_bytes(scene(seed)))
    con.execute("INSERT INTO posts (user_id, filename, caption, visibility, created_at) VALUES (?,?,?,?,?)",
                (uid, filename, caption, visibility, int(time.time()) - mins * 60))
    con.commit()


def main():
    demo = "--demo" in sys.argv[1:]
    server.init()
    con = server.db()
    for name in BOTS:
        ensure_user(con, name)
    con.commit()
    for name, scene, seed, caption, mins in POSTS:
        ensure_post(con, name, scene, seed, caption, "everyone", mins)

    if demo:
        for name in DEMO_USERS:
            ensure_user(con, name, DEMO_PASSWORD)
        con.commit()
        for req, addr, status in DEMO_FRIENDSHIPS:
            con.execute("INSERT OR IGNORE INTO friendships VALUES (?,?,?,?)",
                        (uid_of(con, req), uid_of(con, addr), status, int(time.time())))
        con.commit()
        for row in DEMO_POSTS:
            ensure_post(con, *row)
        print(f"\nDemo logins (password for all: {DEMO_PASSWORD}): " + ", ".join(DEMO_USERS))
    con.close()
    print("Done lah. Open Explore to see the bots' public photos." if not demo
          else "Done lah. Log in as each demo user (use separate browser windows) and compare Home, Explore and Friends.")


if __name__ == "__main__":
    main()
