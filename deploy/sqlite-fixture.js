import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { hex, TRANSFER } from "./indexer.js";

export function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./migrations/0001_bridge_index.sql", import.meta.url), "utf8"));
  function prepare(sql, args = []) {
    const stmt = db.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
      first: () => stmt.get(...args),
      all: () => ({ results: stmt.all(...args) }),
      run: () => stmt.run(...args),
    };
  }
  return {
    db, prepare,
    batch(queries) {
      db.exec("BEGIN");
      try {
        const results = queries.map((query) => query.all());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export const hash = (n) => "0x" + n.toString(16).padStart(64, "0");
export const party = "0x" + "a".repeat(40);
export function log(s, block, index = 0, amount = 1000000000, event = TRANSFER) {
  const user = hash(BigInt(party));
  return {
    address: s.token, blockNumber: hex(block), blockHash: hash(block), transactionHash: hash(block * 100 + index),
    logIndex: hex(index), topics: s.payout ? [event, s.topics[1], user] : [event, user, s.topics[2]],
    data: hash(amount), timeStamp: hex(block + 100),
  };
}
