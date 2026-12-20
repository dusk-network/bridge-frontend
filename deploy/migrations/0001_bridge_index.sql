CREATE TABLE IF NOT EXISTS checkpoints (
  chain_id INTEGER NOT NULL, stream TEXT NOT NULL, start_block INTEGER NOT NULL,
  scanned_to INTEGER NOT NULL, finalized_to INTEGER NOT NULL, finalized_hash TEXT,
  updated_at INTEGER NOT NULL, last_error TEXT,
  PRIMARY KEY (chain_id, stream)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bridge_logs (
  chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
  stream TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('payout','migration','approval')),
  block_number INTEGER NOT NULL, block_hash TEXT NOT NULL, block_time INTEGER NOT NULL,
  party TEXT NOT NULL, contract TEXT NOT NULL, amount_wei TEXT NOT NULL, gas_wei TEXT,
  PRIMARY KEY (chain_id, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_bridge_logs_stream ON bridge_logs(chain_id, stream, kind, block_number DESC, log_index DESC);
CREATE INDEX IF NOT EXISTS idx_bridge_logs_party ON bridge_logs(chain_id, party, block_number DESC, log_index DESC);
CREATE INDEX IF NOT EXISTS idx_bridge_logs_block ON bridge_logs(chain_id, stream, block_number);
CREATE INDEX IF NOT EXISTS idx_bridge_logs_events ON bridge_logs(chain_id, block_number DESC, log_index DESC);
CREATE INDEX IF NOT EXISTS idx_bridge_logs_kind ON bridge_logs(chain_id, kind, block_number DESC, log_index DESC);

CREATE INDEX IF NOT EXISTS idx_bridge_logs_party_kind ON bridge_logs(chain_id, party, kind, block_number DESC, log_index DESC);

CREATE TABLE IF NOT EXISTS gaps (
  chain_id INTEGER NOT NULL, stream TEXT NOT NULL, from_block INTEGER NOT NULL,
  to_block INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, stream, from_block, to_block)
) WITHOUT ROWID;

-- Status cache misses must not count the entire history. Use explicit deletes
-- and INSERT OR IGNORE so these triggers also work with recursive_triggers off.
CREATE TABLE IF NOT EXISTS totals (
  chain_id INTEGER NOT NULL, stream TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (chain_id, stream, kind)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS log_added AFTER INSERT ON bridge_logs BEGIN
  INSERT INTO totals VALUES (NEW.chain_id, NEW.stream, NEW.kind, 1)
  ON CONFLICT DO UPDATE SET n=n+1;
END;
CREATE TRIGGER IF NOT EXISTS log_removed AFTER DELETE ON bridge_logs BEGIN
  UPDATE totals SET n=n-1 WHERE chain_id=OLD.chain_id AND stream=OLD.stream AND kind=OLD.kind;
END;

CREATE TABLE IF NOT EXISTS scan_bounds (
  chain_id INTEGER NOT NULL, stream TEXT NOT NULL, head INTEGER NOT NULL, start_time INTEGER,
  PRIMARY KEY (chain_id, stream)
) WITHOUT ROWID;
