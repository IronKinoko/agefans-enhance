CREATE TABLE IF NOT EXISTS ip_call (
  ip TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ip_call_ip_ts ON ip_call(ip, ts);