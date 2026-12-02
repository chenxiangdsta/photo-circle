"""Photo Circle server. Stdlib only, no pip, no npm.

Aiyah, why must I write the whole backend by hand one? Cannot just use Express
ah? Nevermind, boss say stdlib, then stdlib lor. Hais.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from email.parser import BytesParser
from email.policy import default as email_default
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
DATA = os.environ.get("PHOTO_CIRCLE_DATA") or os.path.join(HERE, "data")  # override = throwaway test data
UPLOADS = os.path.join(DATA, "uploads")
DB_PATH = os.path.join(DATA, "photo-circle.db")

# PORT env var lets the preview tool pick another port when 5175 is busy. Default 5175.
HOST, PORT = "127.0.0.1", int(os.environ.get("PORT", 5175))
MAX_IMAGE = 5 * 1024 * 1024
MAX_BODY = MAX_IMAGE + 64 * 1024  # a bit extra for multipart overhead, dont be stingy
SESSION_DAYS = 7
PAGE = 10
USERNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,20}$")

# Wah, so many things to remember. Failed login tracker lives in memory only.
FAILS = {}  # key -> list of timestamps
FAIL_LIMIT, FAIL_WINDOW = 5, 300

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
}


def db():
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    return con


def init():
    os.makedirs(UPLOADS, exist_ok=True)
    con = db()
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY,
            username TEXT NOT NULL UNIQUE COLLATE NOCASE,
            pw_salt BLOB NOT NULL,
            pw_hash BLOB NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS friendships (
            requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            status TEXT NOT NULL CHECK (status IN ('pending','accepted')),
            created_at INTEGER NOT NULL,
            PRIMARY KEY (requester_id, addressee_id)
        );
        CREATE TABLE IF NOT EXISTS posts (
            id INTEGER PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            filename TEXT NOT NULL,
            caption TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL
        );
        """
    )
    # Aiyo, old databases got no visibility column, must migrate. Default friends = safest.
    cols = [r["name"] for r in con.execute("PRAGMA table_info(posts)")]
    if "visibility" not in cols:
        con.execute("ALTER TABLE posts ADD COLUMN visibility TEXT NOT NULL DEFAULT 'friends'")
    con.commit()
    con.close()


def hash_pw(password, salt):
    # scrypt, memory-hard. Slow on purpose, dont complain complain.
    return hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)


def sniff_image(data):
    """Decide type from the bytes, never trust the filename from the client."""
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg", "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png", "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp", "image/webp"
    return None, None


def are_friends(con, a, b):
    row = con.execute(
        "SELECT 1 FROM friendships WHERE status='accepted' AND "
        "((requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?))",
        (a, b, b, a),
    ).fetchone()
    return row is not None


class ApiError(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


class Handler(BaseHTTPRequestHandler):
    server_version = "PhotoCircle/1.0"

    def log_message(self, fmt, *args):  # keep console quiet
        pass

    # ---------- plumbing ----------
    def send_json(self, status, obj, extra_headers=None):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra_headers or []):
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            raise ApiError(413, "Image too big lah. Max 5 MB.")
        return self.rfile.read(length)

    def json_body(self):
        try:
            data = json.loads(self.read_body() or b"{}")
        except ValueError:
            raise ApiError(400, "Bad JSON")
        if not isinstance(data, dict):
            raise ApiError(400, "Bad JSON")
        return data

    def check_origin(self):
        # CSRF on top of SameSite. If Origin is there, it must be us.
        origin = self.headers.get("Origin")
        if origin and urlparse(origin).netloc != self.headers.get("Host"):
            raise ApiError(403, "Bad origin")

    def current_user(self, con):
        raw = cookies.SimpleCookie(self.headers.get("Cookie", "")).get("sid")
        if not raw:
            return None
        th = hashlib.sha256(raw.value.encode()).hexdigest()
        return con.execute(
            "SELECT u.id, u.username FROM sessions s JOIN users u ON u.id=s.user_id "
            "WHERE s.token_hash=? AND s.expires_at>?",
            (th, int(time.time())),
        ).fetchone()

    def require_user(self, con):
        user = self.current_user(con)
        if not user:
            raise ApiError(401, "Please login first")
        return user

    def start_session(self, con, user_id):
        token = secrets.token_urlsafe(32)
        th = hashlib.sha256(token.encode()).hexdigest()
        exp = int(time.time()) + SESSION_DAYS * 86400
        con.execute("INSERT INTO sessions VALUES (?,?,?)", (th, user_id, exp))
        con.commit()
        return (
            "Set-Cookie",
            f"sid={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={SESSION_DAYS * 86400}",
        )

    # ---------- dispatch ----------
    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_DELETE(self):
        self.route("DELETE")

    def route(self, method):
        path = urlparse(self.path).path
        try:
            if method != "GET":
                self.check_origin()
            if path.startswith("/api/") or path.startswith("/img/"):
                con = db()
                try:
                    self.api(con, method, path)
                finally:
                    con.close()
            elif method == "GET":
                self.static(path)
            else:
                raise ApiError(405, "Method not allowed")
        except ApiError as e:
            self.send_json(e.status, {"error": e.message})
        except Exception:  # last resort, dont leak internals
            self.send_json(500, {"error": "Server kena problem"})

    def static(self, path):
        if path == "/":
            path = "/index.html"
        full = os.path.normpath(os.path.join(STATIC, path.lstrip("/")))
        # stop the ../ nonsense
        if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
            raise ApiError(404, "Not found")
        ext = os.path.splitext(full)[1]
        with open(full, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def api(self, con, method, path):
        q = parse_qs(urlparse(self.path).query)

        if method == "POST" and path == "/api/register":
            return self.register(con)
        if method == "POST" and path == "/api/login":
            return self.login(con)
        if method == "POST" and path == "/api/logout":
            raw = cookies.SimpleCookie(self.headers.get("Cookie", "")).get("sid")
            if raw:
                th = hashlib.sha256(raw.value.encode()).hexdigest()
                con.execute("DELETE FROM sessions WHERE token_hash=?", (th,))
                con.commit()
            return self.send_json(
                200, {"ok": True},
                [("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0")],
            )

        # everything below needs login. no login, no entry, simple.
        me = self.require_user(con)

        if method == "GET" and path == "/api/me":
            return self.send_json(200, {"id": me["id"], "username": me["username"]})

        if method == "GET" and path == "/api/users/search":
            term = (q.get("q", [""])[0]).strip()
            if len(term) < 3:
                raise ApiError(400, "Type at least 3 characters")
            like = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
            rows = con.execute(
                "SELECT id, username FROM users WHERE username LIKE ? ESCAPE '\\' "
                "AND id<>? ORDER BY username LIMIT 10",
                (like, me["id"]),
            ).fetchall()
            out = []
            for r in rows:
                rel = self.relation(con, me["id"], r["id"])
                out.append({"id": r["id"], "username": r["username"], "relation": rel})
            return self.send_json(200, {"users": out})

        if method == "GET" and path == "/api/friends":
            return self.list_friends(con, me)

        if method == "POST" and path == "/api/friends/request":
            return self.friend_request(con, me)
        if method == "POST" and path in ("/api/friends/accept", "/api/friends/decline", "/api/friends/remove"):
            return self.friend_change(con, me, path.rsplit("/", 1)[1])

        if method == "GET" and path == "/api/feed":
            return self.feed(con, me, q)
        if method == "GET" and path == "/api/explore":
            return self.explore(con, me, q)
        m = re.fullmatch(r"/api/profile/([A-Za-z0-9_]{3,20})", path)
        if method == "GET" and m:
            return self.profile(con, me, m.group(1), q)
        if method == "POST" and path == "/api/posts":
            return self.create_post(con, me)

        m = re.fullmatch(r"/api/posts/(\d+)", path)
        if method == "DELETE" and m:
            return self.delete_post(con, me, int(m.group(1)))

        m = re.fullmatch(r"/img/(\d+)", path)
        if method == "GET" and m:
            return self.serve_image(con, me, int(m.group(1)))

        raise ApiError(404, "Not found")

    # ---------- accounts ----------
    def register(self, con):
        data = self.json_body()
        username = str(data.get("username", "")).strip()
        password = str(data.get("password", ""))
        if not USERNAME_RE.match(username):
            raise ApiError(400, "Username: 3-20 letters, numbers or underscore")
        if len(password) < 8 or len(password) > 200:
            raise ApiError(400, "Password at least 8 characters")
        salt = secrets.token_bytes(16)
        try:
            cur = con.execute(
                "INSERT INTO users (username, pw_salt, pw_hash, created_at) VALUES (?,?,?,?)",
                (username, salt, hash_pw(password, salt), int(time.time())),
            )
        except sqlite3.IntegrityError:
            raise ApiError(409, "Username taken already")
        con.commit()
        cookie = self.start_session(con, cur.lastrowid)
        self.send_json(200, {"id": cur.lastrowid, "username": username}, [cookie])

    def login(self, con):
        data = self.json_body()
        username = str(data.get("username", "")).strip()
        password = str(data.get("password", ""))
        key = (username.lower(), self.client_address[0])
        now = time.time()
        FAILS[key] = [t for t in FAILS.get(key, []) if now - t < FAIL_WINDOW]
        if len(FAILS[key]) >= FAIL_LIMIT:
            raise ApiError(429, "Too many tries. Wait 5 minutes lah.")
        row = con.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
        # hash even when user missing, so timing dont tell attacker who exists
        salt = row["pw_salt"] if row else b"\0" * 16
        attempt = hash_pw(password, salt)
        if not row or not hmac.compare_digest(attempt, row["pw_hash"]):
            FAILS[key].append(now)
            raise ApiError(401, "Wrong username or password")
        FAILS.pop(key, None)
        cookie = self.start_session(con, row["id"])
        self.send_json(200, {"id": row["id"], "username": row["username"]}, [cookie])

    # ---------- friends ----------
    def relation(self, con, me, other):
        row = con.execute(
            "SELECT requester_id, status FROM friendships WHERE "
            "(requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)",
            (me, other, other, me),
        ).fetchone()
        if not row:
            return "none"
        if row["status"] == "accepted":
            return "friend"
        return "sent" if row["requester_id"] == me else "incoming"

    def list_friends(self, con, me):
        uid = me["id"]
        friends = con.execute(
            "SELECT u.id, u.username FROM friendships f JOIN users u ON u.id = "
            "CASE WHEN f.requester_id=? THEN f.addressee_id ELSE f.requester_id END "
            "WHERE f.status='accepted' AND (f.requester_id=? OR f.addressee_id=?) ORDER BY u.username",
            (uid, uid, uid),
        ).fetchall()
        incoming = con.execute(
            "SELECT u.id, u.username FROM friendships f JOIN users u ON u.id=f.requester_id "
            "WHERE f.addressee_id=? AND f.status='pending' ORDER BY f.created_at",
            (uid,),
        ).fetchall()
        sent = con.execute(
            "SELECT u.id, u.username FROM friendships f JOIN users u ON u.id=f.addressee_id "
            "WHERE f.requester_id=? AND f.status='pending' ORDER BY f.created_at",
            (uid,),
        ).fetchall()
        self.send_json(200, {
            "friends": [dict(r) for r in friends],
            "incoming": [dict(r) for r in incoming],
            "sent": [dict(r) for r in sent],
        })

    def friend_request(self, con, me):
        name = str(self.json_body().get("username", "")).strip()
        target = con.execute("SELECT id FROM users WHERE username=?", (name,)).fetchone()
        if not target:
            raise ApiError(404, "No such user")
        if target["id"] == me["id"]:
            raise ApiError(400, "Cannot friend yourself lah")
        rel = self.relation(con, me["id"], target["id"])
        if rel == "friend":
            raise ApiError(409, "Already friends")
        if rel == "sent":
            raise ApiError(409, "Request already sent")
        if rel == "incoming":
            # they asked first, so just accept. no need make people wait.
            con.execute(
                "UPDATE friendships SET status='accepted' WHERE requester_id=? AND addressee_id=?",
                (target["id"], me["id"]),
            )
        else:
            con.execute(
                "INSERT INTO friendships VALUES (?,?,'pending',?)",
                (me["id"], target["id"], int(time.time())),
            )
        con.commit()
        self.send_json(200, {"ok": True})

    def friend_change(self, con, me, action):
        try:
            other = int(self.json_body().get("user_id"))
        except (TypeError, ValueError):
            raise ApiError(400, "user_id needed")
        if action == "accept":
            cur = con.execute(
                "UPDATE friendships SET status='accepted' WHERE requester_id=? "
                "AND addressee_id=? AND status='pending'",
                (other, me["id"]),
            )
            if cur.rowcount == 0:
                raise ApiError(404, "No such request")
        elif action == "decline":
            cur = con.execute(
                "DELETE FROM friendships WHERE requester_id=? AND addressee_id=? AND status='pending'",
                (other, me["id"]),
            )
            if cur.rowcount == 0:
                raise ApiError(404, "No such request")
        else:  # remove = unfriend or cancel my own pending request
            cur = con.execute(
                "DELETE FROM friendships WHERE (requester_id=? AND addressee_id=?) OR "
                "(requester_id=? AND addressee_id=? AND status='accepted')",
                (me["id"], other, other, me["id"]),
            )
            if cur.rowcount == 0:
                raise ApiError(404, "Nothing to remove")
        con.commit()
        self.send_json(200, {"ok": True})

    # ---------- posts ----------
    def post_json(self, r):
        return {
            "id": r["id"],
            "user_id": r["user_id"],
            "username": r["username"],
            "caption": r["caption"],
            "visibility": r["visibility"],
            "created_at": r["created_at"],
            "image": f"/img/{r['id']}",
        }

    def feed(self, con, me, q):
        uid = me["id"]
        try:
            before = int(q.get("before", ["0"])[0]) or 2**62
        except ValueError:
            raise ApiError(400, "Bad cursor")
        # Home = my own posts + friends' posts. Friends see EVERYTHING of friends,
        # public or friends-only, so no need filter visibility here.
        rows = con.execute(
            "SELECT p.id, p.user_id, p.caption, p.visibility, p.created_at, u.username FROM posts p "
            "JOIN users u ON u.id=p.user_id WHERE p.id<? AND (p.user_id=? OR p.user_id IN ("
            "SELECT CASE WHEN requester_id=? THEN addressee_id ELSE requester_id END "
            "FROM friendships WHERE status='accepted' AND (requester_id=? OR addressee_id=?))) "
            "ORDER BY p.id DESC LIMIT ?",
            (before, uid, uid, uid, uid, PAGE + 1),
        ).fetchall()
        more = len(rows) > PAGE
        self.send_json(200, {
            "posts": [self.post_json(r) for r in rows[:PAGE]],
            "more": more,
        })

    def profile(self, con, me, name, q):
        # One person's posts ONLY. Stranger gets 'everyone' posts, friend/self gets all.
        # Aiyah, same filter must be right here, else friends-only photo leak. Careful hor.
        target = con.execute("SELECT id, username FROM users WHERE username=?", (name,)).fetchone()
        if not target:
            raise ApiError(404, "No such user")
        try:
            before = int(q.get("before", ["0"])[0]) or 2**62
        except ValueError:
            raise ApiError(400, "Bad cursor")
        is_me = target["id"] == me["id"]
        relation = "self" if is_me else self.relation(con, me["id"], target["id"])
        full_access = is_me or relation == "friend"
        sql = ("SELECT p.id, p.user_id, p.caption, p.visibility, p.created_at, u.username FROM posts p "
               "JOIN users u ON u.id=p.user_id WHERE p.id<? AND p.user_id=? ")
        if not full_access:
            sql += "AND p.visibility='everyone' "
        rows = con.execute(sql + "ORDER BY p.id DESC LIMIT ?", (before, target["id"], PAGE + 1)).fetchall()
        self.send_json(200, {
            "user": {"id": target["id"], "username": target["username"], "relation": relation},
            "posts": [self.post_json(r) for r in rows[:PAGE]],
            "more": len(rows) > PAGE,
        })

    def explore(self, con, me, q):
        # Explore = every 'everyone' post by other people. Logged-in users only, still.
        try:
            before = int(q.get("before", ["0"])[0]) or 2**62
        except ValueError:
            raise ApiError(400, "Bad cursor")
        rows = con.execute(
            "SELECT p.id, p.user_id, p.caption, p.visibility, p.created_at, u.username FROM posts p "
            "JOIN users u ON u.id=p.user_id WHERE p.id<? AND p.visibility='everyone' AND p.user_id<>? "
            "ORDER BY p.id DESC LIMIT ?",
            (before, me["id"], PAGE + 1),
        ).fetchall()
        self.send_json(200, {
            "posts": [self.post_json(r) for r in rows[:PAGE]],
            "more": len(rows) > PAGE,
        })

    def create_post(self, con, me):
        ctype = self.headers.get("Content-Type", "")
        if not ctype.startswith("multipart/form-data"):
            raise ApiError(400, "Need multipart upload")
        body = self.read_body()
        msg = BytesParser(policy=email_default).parsebytes(
            b"Content-Type: " + ctype.encode() + b"\r\nMIME-Version: 1.0\r\n\r\n" + body
        )
        image, caption, visibility = None, "", "friends"
        for part in msg.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if name == "image":
                image = part.get_payload(decode=True)
            elif name == "caption":
                caption = (part.get_content() or "").strip()
            elif name == "visibility":
                visibility = (part.get_content() or "").strip()
        if visibility not in ("friends", "everyone"):
            raise ApiError(400, "Visibility must be friends or everyone")
        if not image:
            raise ApiError(400, "Pick an image first")
        if len(image) > MAX_IMAGE:
            raise ApiError(413, "Image too big lah. Max 5 MB.")
        if len(caption) > 300:
            raise ApiError(400, "Caption max 300 characters")
        ext, _ = sniff_image(image)
        if not ext:
            raise ApiError(400, "Only JPEG, PNG or WebP")
        filename = secrets.token_hex(16) + ext
        with open(os.path.join(UPLOADS, filename), "wb") as f:
            f.write(image)
        cur = con.execute(
            "INSERT INTO posts (user_id, filename, caption, visibility, created_at) VALUES (?,?,?,?,?)",
            (me["id"], filename, caption, visibility, int(time.time())),
        )
        con.commit()
        self.send_json(200, {"id": cur.lastrowid})

    def delete_post(self, con, me, post_id):
        row = con.execute("SELECT user_id, filename FROM posts WHERE id=?", (post_id,)).fetchone()
        # 404 for both missing and not-yours, dont tell people what exists
        if not row or row["user_id"] != me["id"]:
            raise ApiError(404, "No such post")
        con.execute("DELETE FROM posts WHERE id=?", (post_id,))
        con.commit()
        try:
            os.remove(os.path.join(UPLOADS, row["filename"]))
        except OSError:
            pass
        self.send_json(200, {"ok": True})

    def serve_image(self, con, me, post_id):
        row = con.execute("SELECT user_id, filename, visibility FROM posts WHERE id=?", (post_id,)).fetchone()
        # same 404 whether missing or forbidden. visibility checked EVERY request.
        # Allowed: author, friend of author, or anyone logged in if post is 'everyone'.
        if not row or not (
            row["visibility"] == "everyone"
            or row["user_id"] == me["id"]
            or are_friends(con, me["id"], row["user_id"])
        ):
            raise ApiError(404, "Not found")
        full = os.path.join(UPLOADS, row["filename"])
        try:
            with open(full, "rb") as f:
                data = f.read()
        except OSError:
            raise ApiError(404, "Not found")
        _, mime = sniff_image(data)
        self.send_response(200)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    init()
    print(f"Photo Circle on http://{HOST}:{PORT}  (ok lah, running already, happy?)")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
