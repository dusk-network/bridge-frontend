import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streams, TRANSFER, hex, APPROVAL } from "../deploy/indexer.js";
import { database, hash, log } from "../deploy/sqlite-fixture.js";
import { backfill, explorerRows, statements } from "./backfill-bridge-index.mjs";

test("explorer splits saturated ranges, includes revokes and produces deterministic replayable SQL", async () => {
  const s = streams({ NETWORK: "mainnet" })[2];
  const calls = [];
  const rows = await explorerRows(s, 1, 4, async (p) => {
    calls.push([p.topic0,p.fromBlock,p.toBlock]);
    assert.equal(p.chainid, 1);
    assert.equal(p.topic2, s.topics[2]);
    const result = p.topic0 === APPROVAL ? [log(s, 2, 1, 0, APPROVAL)]
      : p.toBlock === 4 && p.fromBlock === 1 ? Array(1000).fill(null) : [log(s, p.fromBlock)];
    return { status: "1", result };
  });
  assert.deepEqual(calls, [[TRANSFER,1,4],[TRANSFER,1,2],[TRANSFER,3,4],[APPROVAL,1,4]]);
  const { db } = database();
  const stream = { ...s, name: "test'one" };
  const output = statements(stream, 1, 4, rows);
  assert.equal(output, statements(stream, 1, 4, rows.reverse()));
  db.exec(output);
  db.exec(output);
  assert.equal(db.prepare("SELECT count(*) n FROM bridge_logs").get().n, 3);
  assert.equal(db.prepare("SELECT sum(n) n FROM totals").get().n, 3);
  assert.equal(db.prepare("SELECT stream FROM checkpoints").get().stream, stream.name);
  assert.equal(db.prepare("SELECT amount_wei FROM bridge_logs WHERE kind='approval'").get().amount_wei,"0");
});

test("RPC CLI checks chain, shrinks windows and writes real block times", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-sql-"));
  t.after(() => rm(dir, { recursive: true }));
  const out = join(dir, "index.sql");
  const s = streams({ NETWORK: "testnet" })[0];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://rpc.example");
    const { method, params: [p] } = JSON.parse(init.body);
    if (method === "eth_chainId") return Response.json({ result: hex(s.chain) });
    if (method === "eth_getBlockByNumber") return Response.json({ result: { hash: hash(+p), number: p, timestamp: hex(123) } });
    if (+p.toBlock - +p.fromBlock >= 50) return Response.json({ error: { message: "range too large" } });
    return Response.json({ result: [log(s, +p.fromBlock)] });
  });
  await backfill(["--network","testnet","--source","rpc","--stream",s.name,"--rpc","https://rpc.example","--from-block","1","--to-block","100","--out",out]);
  const { db } = database();
  db.exec(await readFile(out,"utf8"));
  assert.deepEqual(db.prepare("SELECT block_time FROM bridge_logs").all().map((r) => r.block_time), [123000,123000]);
  assert.equal(db.prepare("SELECT finalized_hash FROM checkpoints").get().finalized_hash, hash(100));
});
