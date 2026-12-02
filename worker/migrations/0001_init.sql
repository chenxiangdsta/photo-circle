-- Photo Circle schema for D1. Additive migrations only, never drop data, bots must survive.

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pw_salt TEXT NOT NULL,      -- hex
  pw_hash TEXT NOT NULL,      -- hex, PBKDF2-SHA256
  pw_iter INTEGER NOT NULL,   -- iteration count used, so we can raise it later
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,   -- sha256 of cookie token
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE friendships (
  requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (requester_id, addressee_id)
);
CREATE INDEX idx_friend_addressee ON friendships(addressee_id, status);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  caption TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'friends' CHECK (visibility IN ('friends','everyone')),
  mime TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_posts_user ON posts(user_id, id);
CREATE INDEX idx_posts_visibility ON posts(visibility, id);

-- Image bytes kept in their own table so feed queries never drag blobs around.
CREATE TABLE post_images (
  post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  data BLOB NOT NULL
);

-- Failed logins and failed invite codes, so rate limiting survives restarts.
CREATE TABLE login_attempts (
  key TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX idx_attempts ON login_attempts(key, at);
