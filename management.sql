CREATE TABLE IF NOT EXISTS gateway_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  revision INTEGER NOT NULL CHECK(revision>0),
  settings TEXT NOT NULL DEFAULT '{}',
  secrets TEXT NOT NULL DEFAULT '{}'
);
INSERT OR IGNORE INTO gateway_config(id,revision) VALUES(1,1);
CREATE TABLE IF NOT EXISTS products (
  product TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repository TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default=0 OR enabled=1)
);
CREATE UNIQUE INDEX IF NOT EXISTS default_product ON products(is_default) WHERE is_default=1;
CREATE TABLE IF NOT EXISTS node_config (
  node TEXT PRIMARY KEY REFERENCES download_nodes(node),
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  digest TEXT UNIQUE,
  overrides TEXT NOT NULL DEFAULT '{}',
  desired INTEGER NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  restart INTEGER NOT NULL DEFAULT 0,
  legacy INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS live_origin ON node_config(origin) WHERE deleted IS NULL;
CREATE TABLE IF NOT EXISTS node_products (
  node TEXT NOT NULL REFERENCES node_config(node),
  product TEXT NOT NULL REFERENCES products(product),
  PRIMARY KEY(node,product)
);
CREATE INDEX IF NOT EXISTS product_nodes ON node_products(product);
CREATE TABLE IF NOT EXISTS withdrawn (
  product TEXT NOT NULL, os TEXT NOT NULL, arch TEXT NOT NULL, version TEXT NOT NULL,
  PRIMARY KEY(product,os,arch,version),
  FOREIGN KEY(product,os,arch,version) REFERENCES releases(product,os,arch,version)
);
CREATE VIEW IF NOT EXISTS published AS
  SELECT releases.* FROM releases JOIN products USING(product)
  LEFT JOIN withdrawn USING(product,os,arch,version)
  WHERE products.enabled=1 AND withdrawn.product IS NULL;
CREATE TABLE IF NOT EXISTS admin_sessions(digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS login_limits(client TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS operations (
  id INTEGER PRIMARY KEY, created INTEGER NOT NULL, action TEXT NOT NULL,
  target TEXT NOT NULL, revision INTEGER
);
CREATE INDEX IF NOT EXISTS grant_lifecycle ON download_grants(node,state);
CREATE INDEX IF NOT EXISTS grant_issued ON download_grants(issued);
