import assert from "node:assert/strict";
import test from "node:test";
import { APPROVAL, hex, streams, syncBridgeIndex } from "./indexer.js";
import { database, hash, log } from "./sqlite-fixture.js";

function fixture(t, NETWORK = "testnet") {
  const BRIDGE_DB = database();
  const env = { NETWORK, BRIDGE_DB };
  const db = BRIDGE_DB.db;
  const list = streams(env);
  const state = {
    db, list, head: 100, logs: [], hashes: {}, calls: [],
    sync: () => syncBridgeIndex(env),
    rows: () => db.prepare("SELECT * FROM bridge_logs ORDER BY block_number,log_index").all(),
    cp: (stream = list[0]) => db.prepare("SELECT * FROM checkpoints WHERE stream=?").get(stream.name),
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { method, params: [p] } = JSON.parse(init.body);
    state.calls.push({ method, p, url });
    if (state.failed || url.includes("ethereum-rpc.")) return new Response(null, { status: 503 });
    let result;
    if (method === "eth_blockNumber") result = hex(state.head);
    if (method === "eth_getBlockByNumber") result = { number: p, hash: state.hashes[+p] ?? hash(+p), timestamp: hex(+p + 100) };
    if (method === "eth_getLogs") {
      if (p.toBlock - p.fromBlock >= (state.max ?? Infinity)) return Response.json({ error: { message: "range too large" } });
      result = state.logs.filter((log) => +log.blockNumber >= +p.fromBlock && +log.blockNumber <= +p.toBlock);
    }
    if (method === "eth_getTransactionReceipt") result = {
      transactionHash: p, blockHash: hash(Math.floor(Number(p) / 100)), gasUsed: "0x2", effectiveGasPrice: "0x1000000000000000",
    };
    return Response.json({ result });
  });
  return state;
}

test("tentative logs are replaced once, dropped on rewind and counted exactly", async (t) => {
  const f = fixture(t);
  const a = log(f.list[0], 95);
  f.logs = [a, a, log(f.list[0], 100)];
  await f.sync();
  await f.sync();
  assert.equal(f.rows().length, 2);
  f.head = 98;
  f.hashes[95] = hash(999);
  f.logs = [{ ...a, blockHash: hash(999), transactionHash: hash(1) }];
  await f.sync();
  assert.deepEqual(f.rows().map((r) => [r.block_hash, r.tx_hash]), [[hash(999), hash(1)]]);
  assert.equal(f.db.prepare("SELECT n FROM totals").get().n, 1);
});

for (const reset of ["rewind", "hash"]) test("reset by " + reset + " clears finalized rows and gaps", async (t) => {
  const f = fixture(t);
  f.logs = [log(f.list[0], 30)];
  await f.sync();
  f.db.exec("INSERT INTO gaps VALUES(745745,'bsc-payouts',2,3,4)");
  if (reset === "rewind") f.head = 40;
  else f.hashes[92] = hash(2000);
  f.logs = [log(f.list[0], 31)];
  await f.sync();
  assert.deepEqual(f.rows().map((r) => r.block_number), [31]);
  assert.equal(f.cp().scanned_to, f.head);
  assert.equal(f.db.prepare("SELECT count(*) n FROM gaps").get().n, 0);
});

test("outage preserves the checkpoint and records exactly the lost range on recovery", async (t) => {
  const f = fixture(t);
  await f.sync();
  f.failed = true;
  f.head = 10000;
  await f.sync();
  assert.equal(f.cp().scanned_to, 100);
  assert.match(f.cp().last_error, /failed/);
  f.failed = false;
  await f.sync();
  const gap = f.db.prepare("SELECT * FROM gaps").get();
  assert.deepEqual([gap.from_block, gap.to_block], [93, 500]);
  assert.equal(f.cp().scanned_to, 8500);
  assert.equal(f.cp().last_error, null);
  await f.sync();
  assert.equal(f.cp().scanned_to, 10000);
});

test("a dense prefix stops before the ninth timestamp, resumes and shares timestamps across streams", async (t) => {
  const f = fixture(t);
  f.logs = Array.from({ length: 10 }, (_, i) => log(f.list[1], i + 10));
  await f.sync();
  const cp = f.cp(f.list[1]);
  assert.ok(cp.scanned_to === 16 || cp.scanned_to === 17);
  assert.equal(f.rows().length, cp.scanned_to - 9);
  assert.equal(f.calls.filter((c) => c.method === "eth_getTransactionReceipt").length, f.rows().length);
  await f.sync();
  assert.equal(f.rows().length, 10);
  assert.equal(f.cp(f.list[1]).scanned_to, 100);
  f.calls = [];
  f.logs.push(log(f.list[0], 98), log(f.list[1], 98, 1));
  await f.sync();
  assert.equal(f.calls.filter((c) => c.method === "eth_getBlockByNumber" && +c.p === 98).length, 1);
});

test("zero revokes survive, malformed and removed logs and zero payouts do not", async (t) => {
  const f = fixture(t);
  const a = log(f.list[0], 10);
  f.logs = [log(f.list[0], 10, 0, 0), { ...a, removed: true }, { ...a, address: "bad" }, { ...a, data: "0x1" },
    { ...a, transactionHash: "0x1" }, { ...a, topics: [...a.topics.slice(0, 2), hash(2n ** 200n)] }, log(f.list[1], 12, 0, 0, APPROVAL)];
  await f.sync();
  assert.deepEqual(f.rows().map((r) => [r.kind,r.amount_wei,r.gas_wei]), [["approval","0","2305843009213693952"]]);
});

test("ETH falls back and narrower ranges make progress", async (t) => {
  const f = fixture(t, "mainnet");
  f.max = 50;
  f.logs = [log(f.list[2], 14)];
  await f.sync();
  assert.equal(f.rows()[0].chain_id, 1);
  assert.equal(f.cp(f.list[2]).scanned_to, 99);
  assert.ok(f.calls.some((c) => c.url.includes("eth.drpc.org")));
});

test("rewind exactly to the anchor removes the tentative tail even with no new window", async (t) => {
  const f = fixture(t);
  f.logs = [log(f.list[0], 95)];
  await f.sync();
  f.head = 92;
  await f.sync();
  assert.equal(f.rows().length, 0);
  assert.equal(f.cp().scanned_to, 92);
});

test("one busy block is committed whole with at most eight receipt reads", async (t) => {
  const f = fixture(t);
  f.logs = Array.from({ length: 12 }, (_, i) => log(f.list[1], 41, i));
  await f.sync();
  assert.equal(f.calls.filter((c) => c.method === "eth_getTransactionReceipt").length, 8);
  assert.equal(f.rows().length, 12);
  assert.equal(f.rows().filter((r) => r.gas_wei === null).length, 4);
  assert.equal(f.cp(f.list[1]).scanned_to, 100);
});
