import assert from "node:assert/strict";
import test from "node:test";
import { APPROVAL, hex, rpc, streams, syncBridgeIndex } from "./indexer.js";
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

test("RPC calls use workerd-safe redirect: manual and reject 3xx redirects without following", async (t) => {
  const seen = [];
  const BRIDGE_DB = database();
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    seen.push(init.redirect);
    return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
  });
  await syncBridgeIndex({ NETWORK: "testnet", BRIDGE_DB });
  assert.ok(seen.length > 0);
  assert.ok(seen.every((value) => value === "manual"));
  assert.equal(BRIDGE_DB.db.prepare("SELECT last_error FROM checkpoints WHERE stream='bsc-payouts'").get().last_error, "eth_blockNumber failed");
});

test("mainnet lagging RPC head preserves imported history instead of wiping", async (t) => {
  const f = fixture(t, "mainnet");
  const s = f.list[0];
  f.db.exec(`INSERT INTO bridge_logs VALUES(56,'${hash(5)}',0,'bsc-payouts','payout',5,'${hash(5)}',5000,'${"0x" + "aa".repeat(20)}','${s.contract}','100',NULL);
    INSERT INTO checkpoints VALUES(56,'bsc-payouts',0,500,436,'${hash(436)}',1000,NULL);
    INSERT INTO scan_bounds VALUES(56,'bsc-payouts',500,1000);`);
  // Lagging backend reports head below finalized_to (436): must NOT delete rows or poison last_error.
  f.head = 350;
  await f.sync();
  assert.equal(f.rows().length, 1);
  assert.equal(f.cp(s).start_block, 0);
  assert.equal(f.cp(s).finalized_to, 436);
  assert.equal(f.cp(s).last_error, null);
});

test("shared timestamp budget exhaustion defers subsequent streams without poisoning last_error", async (t) => {
  const f = fixture(t);
  t.mock.method(Date, "now", () => 0);
  f.head = 200;
  // Pre-seed stream 2 at finalized_to=10 so its first window starts at lo=11;
  // stream 1 consumes all 8 timestamp lookups on blocks 20..27, leaving stream 2
  // with a log right at lo=11 (hi=10 < lo=11) -> Timestamp budget exhausted.
  f.db.exec(`INSERT INTO checkpoints VALUES(745745,'bsc-migrations',0,18,10,'${hash(10)}',100,NULL);
    INSERT INTO scan_bounds VALUES(745745,'bsc-migrations',18,100);`);
  f.logs = [
    ...Array.from({ length: 8 }, (_, i) => log(f.list[0], 20 + i)),
    log(f.list[1], 11),
  ];
  await f.sync();
  assert.equal(f.cp(f.list[0]).last_error, null);
  assert.equal(f.cp(f.list[1]).last_error, null);
  assert.equal(f.cp(f.list[1]).finalized_to, 10);
});

test("payout stream heals missing scan_bounds.start_time after import", async (t) => {
  const f = fixture(t);
  const s = f.list[0];
  f.head = 200;
  f.db.exec(`INSERT INTO checkpoints VALUES(745745,'bsc-payouts',10,150,142,'${hash(142)}',0,NULL);`);
  await f.sync();
  const bounds = f.db.prepare("SELECT * FROM scan_bounds WHERE stream='bsc-payouts'").get();
  assert.equal(bounds.start_time, 110000);
});

test("dense payout initialization records scan_bounds.start_time on the first tick despite exhausting row timestamps", async (t) => {
  const f = fixture(t);
  t.mock.method(Date, "now", () => 0);
  f.head = 200;
  // 10 distinct payout blocks exhaust the 8-timestamp row budget on tick 1;
  // start_time (block 0 -> 100s = 100000ms) must still be recorded without starving.
  f.logs = Array.from({ length: 10 }, (_, i) => log(f.list[0], 10 + i));
  await f.sync();
  const bounds = f.db.prepare("SELECT * FROM scan_bounds WHERE stream='bsc-payouts'").get();
  assert.equal(bounds.start_time, 100000);
  assert.equal(f.cp(f.list[0]).scanned_to, 17);
  assert.equal(f.cp(f.list[0]).last_error, null);
});

test("BSC mainnet falls back when PublicNode rejects eth_getLogs and does not halve on rate limits", async (t) => {
  const BRIDGE_DB = database();
  const env = { NETWORK: "mainnet", BRIDGE_DB };
  const list = streams(env);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { method, params: [p] } = JSON.parse(init.body);
    calls.push({ url, method });
    if (method === "eth_getLogs" && url.includes("bsc-rpc.publicnode.com")) return new Response(null, { status: 403 });
    if (method === "eth_blockNumber") return Response.json({ result: hex(200) });
    if (method === "eth_getBlockByNumber") return Response.json({ result: { number: p, hash: hash(+p), timestamp: hex(+p + 100) } });
    if (method === "eth_getLogs") {
      if (url.includes("nownodes.io") && p.toBlock - p.fromBlock >= 100) {
        return Response.json({ error: { message: "Log response size exceeded" } });
      }
      if (url.includes("fastnode.io") || url.includes("pocket.network")) {
        return Response.json({ error: { message: "Rate limit exceeded" } });
      }
      return Response.json({ result: [] });
    }
    return Response.json({ result: null });
  });
  await syncBridgeIndex(env);
  const cp = BRIDGE_DB.db.prepare("SELECT * FROM checkpoints WHERE stream='bsc-payouts'").get();
  // Two halved 100-block windows from block 0 cover 0..99 and 100..199.
  assert.equal(cp.scanned_to, 199);
  assert.equal(cp.last_error, null);
  assert.ok(calls.some((c) => c.url.includes("public-bsc.nownodes.io") && c.method === "eth_getLogs"));

  // Rate-limit responses must not trigger window halving.
  let rateErr;
  try {
    await rpc(["https://public-bsc-mainnet.fastnode.io"], "eth_getLogs", [{ fromBlock: "0x0", toBlock: "0x10" }]);
  } catch (e) { rateErr = e; }
  assert.equal(rateErr?.message, "eth_getLogs failed");
  assert.equal(rateErr?.range, false);
});
