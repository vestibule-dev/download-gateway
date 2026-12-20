CREATE TABLE IF NOT EXISTS releases (
  product TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  version TEXT NOT NULL,
  url TEXT NOT NULL,
  sha256 TEXT,
  created INTEGER NOT NULL,
  PRIMARY KEY(product, os, arch, version)
);
CREATE TABLE IF NOT EXISTS mirrors(sha256 TEXT PRIMARY KEY,size INTEGER,modified REAL);

CREATE TABLE IF NOT EXISTS download_nodes (
  node TEXT PRIMARY KEY,
  instance TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  seen INTEGER NOT NULL DEFAULT 0,
  inventory TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS download_grants (
  id TEXT PRIMARY KEY,
  proof TEXT NOT NULL UNIQUE,
  client TEXT NOT NULL,
  node TEXT NOT NULL REFERENCES download_nodes(node),
  instance TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL CHECK(size>0 AND size<=2147483648),
  issued INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','active','closed')),
  confirmed INTEGER NOT NULL DEFAULT 0,
  used INTEGER,
  lost INTEGER,
  ended INTEGER,
  reason TEXT,
  settled INTEGER,
  CHECK(used>=0 AND lost>=0 AND used+lost<=3*size)
);
CREATE INDEX IF NOT EXISTS download_rate ON download_grants(client,issued);
CREATE INDEX IF NOT EXISTS download_pending ON download_grants(deadline) WHERE state='pending';
CREATE INDEX IF NOT EXISTS download_delivery ON download_grants(node,instance) WHERE state='active' AND confirmed=0;
