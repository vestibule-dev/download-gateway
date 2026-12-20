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
