package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"

	_ "modernc.org/sqlite"
)

type grant struct {
	ID       string `json:"id"`
	SHA256   string `json:"sha256"`
	Filename string `json:"filename"`
	Size     int64  `json:"size"`
	Deadline int64  `json:"deadline"`
	Idle     int64  `json:"idle"`
}

type nodeStore struct {
	db       *sql.DB
	instance string
	identity string
	mu       sync.Mutex
}

func openNodeStore(path, identity string) (*nodeStore, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	store := &nodeStore{db: db}
	if err = store.initialize(identity); err != nil {
		db.Close()
		return nil, err
	}
	return store, nil
}

func (store *nodeStore) initialize(identity string) error {
	_, err := store.db.Exec(`PRAGMA locking_mode=EXCLUSIVE;
		PRAGMA journal_mode=WAL;
		PRAGMA synchronous=FULL;
		CREATE TABLE IF NOT EXISTS identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), name TEXT, instance TEXT);
		CREATE TABLE IF NOT EXISTS links(
			id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, filename TEXT NOT NULL,
			size INTEGER NOT NULL, modified INTEGER NOT NULL, deadline INTEGER NOT NULL,
			used INTEGER NOT NULL DEFAULT 0, lost INTEGER NOT NULL DEFAULT 0, ceiling INTEGER NOT NULL DEFAULT 0,
			ended INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '', ack INTEGER NOT NULL DEFAULT 0,
			CHECK(used>=0 AND lost>=0 AND used+lost<=ceiling AND ceiling<=3*size));
		CREATE INDEX IF NOT EXISTS unsettled ON links(ended) WHERE ack=0;
		CREATE TABLE IF NOT EXISTS grant_idle(id TEXT PRIMARY KEY, idle INTEGER NOT NULL);`)
	if err != nil {
		return err
	}
	var random [32]byte
	rand.Read(random[:])
	if _, err = store.db.Exec("INSERT OR IGNORE INTO identity VALUES(1,?,?)", identity, hex.EncodeToString(random[:])); err != nil {
		return err
	}
	var stored string
	if err = store.db.QueryRow("SELECT name,instance FROM identity WHERE singleton=1").Scan(&stored, &store.instance); err != nil {
		return err
	}
	if stored != identity && !(strings.HasSuffix(identity, "/") && strings.HasPrefix(stored, identity)) {
		return fmt.Errorf("node database identity mismatch")
	}
	store.identity = stored
	if _, err = store.db.Exec("UPDATE links SET lost=ceiling-used WHERE ended=0 AND ceiling>used+lost"); err != nil {
		return err
	}
	rows, err := store.db.Query("SELECT id FROM links WHERE ended=0")
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, id := range ids {
		if err := store.load(id); err != nil {
			return err
		}
	}
	return nil
}

func (store *nodeStore) bind(center, id string) error {
	name := center + "/" + id
	result, err := store.db.Exec("UPDATE identity SET name=? WHERE name IN (?,?)", name, center+"/", name)
	if err != nil {
		return err
	}
	if count, err := result.RowsAffected(); err != nil || count != 1 {
		return errors.New("node database identity mismatch")
	}
	return nil
}

func (store *nodeStore) save(state Snapshot) error {
	result, err := store.db.Exec(`UPDATE links SET used=?,ceiling=?,deadline=?,ended=?,reason=?
		WHERE id=? AND ended=0 AND used<=? AND lost=?`, state.Used, state.Ceiling, state.Deadline,
		state.Ended, state.Reason, state.ID, state.Used, state.Lost)
	if err != nil {
		return err
	}
	if changed, err := result.RowsAffected(); err != nil || changed != 1 {
		return errors.New("checkpoint rejected")
	}
	return nil
}

func (store *nodeStore) load(id string) error {
	link := &Link{save: store.save}
	err := store.db.QueryRow(`SELECT id,sha256,filename,size,modified,deadline,used,lost,ceiling,ended,reason,coalesce(idle,900000)
		FROM links LEFT JOIN grant_idle USING(id) WHERE id=?`, id).Scan(&link.ID, &link.Version, &link.Filename, &link.Size, &link.Modified,
		&link.Deadline, &link.Used, &link.Lost, &link.Ceiling, &link.Ended, &link.Reason, &link.idle)
	if err != nil {
		return err
	}
	if link.Ended == 0 {
		link.File = link.Version + ".bin"
		links.LoadOrStore(id, link)
	}
	return nil
}

func (store *nodeStore) accept(item grant, modified int64) error {
	if !validDigest.MatchString(item.ID) || !validDigest.MatchString(item.SHA256) || item.Size <= 0 ||
		item.Size > maxAssetSize || item.Deadline <= 0 || item.Idle < 30000 || item.Idle > 86400000 {
		return errors.New("invalid download grant")
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if _, ok := links.Load(item.ID); ok {
		return nil
	}
	tx, err := store.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	_, err = tx.Exec(`INSERT INTO links(id,sha256,filename,size,modified,deadline)
		VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`, item.ID, item.SHA256, item.Filename, item.Size, modified, item.Deadline)
	if err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT OR IGNORE INTO grant_idle VALUES(?,?)", item.ID, item.Idle); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	return store.load(item.ID)
}

func (store *nodeStore) pending() ([]Snapshot, error) {
	rows, err := store.db.Query(`SELECT id,used,lost,ended,reason FROM links WHERE ended>0 AND ack=0 ORDER BY ended LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var batch []Snapshot
	for rows.Next() {
		var state Snapshot
		if err := rows.Scan(&state.ID, &state.Used, &state.Lost, &state.Ended, &state.Reason); err != nil {
			return nil, err
		}
		batch = append(batch, state)
	}
	return batch, rows.Err()
}
