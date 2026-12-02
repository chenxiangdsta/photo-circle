-- Pruning does "DELETE ... WHERE at < ?". The old index is (key, at), cannot help a
-- query on at alone, so every failed login scanned the whole table. This index fixes it.
CREATE INDEX idx_attempts_at ON login_attempts(at);
