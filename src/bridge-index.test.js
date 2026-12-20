import assert from "node:assert/strict";
import test from "node:test";
import { bridgeIndex, indexedStatus } from "./bridge-index.js";
import { ACCOUNT, TESTNET_BSC_BRIDGE_ACCOUNT } from "./test-helpers/kit.js";

test("static mirrors, errors and mismatched networks fail soft", async () => {
  for (const request of [async () => new Response(null, { status: 503 }), async () => new Response(null, { status: 404 }),
    async () => new Response("<html>"), async () => { throw new Error("offline"); }, async () => Response.json({ network: "testnet" })]) {
    const index = bridgeIndex("mainnet", request);
    assert.equal(await index.status(), null);
    assert.equal(await index.history("0xaa"), null);
  }
});

test("history follows the server cursor on the same origin", async () => {
  let calls = 0;
  const index = bridgeIndex("mainnet", async (path, { signal }) => {
    assert.ok(signal);
    assert.match(path, /^\/api\/bridge\/history\?address=0xAA/);
    if (calls++) assert.match(path, /beforeBlock=3&beforeLogIndex=1/);
    return Response.json({ network: "mainnet", address: "0xaa", events: [calls], nextCursor: calls === 1 ? { beforeBlock: 3, beforeLogIndex: 1 } : null });
  });
  assert.deepEqual(await index.history("0xAA"), [1,2]);
});


test("a confirmed deposit after the last payout is late only if the scan covers the delay", async () => {
  const account = TESTNET_BSC_BRIDGE_ACCOUNT;
  const service = { account, delaySeconds: 30, feeLux: 1n };
  const chain = { chainId: 745745, currency: { symbol: "ETH" } };
  const cfg = { service, evmNetworks: { bsc: chain } };
  const stream = { chainId: chain.chainId, gapCount: 0, scannedTo: 100, lastPayout: null, readSince: 1000, updatedAt: 200000 };
  const index = { status: async () => ({ streams: { "bsc-payouts": stream } }) };
  const archive = {
    async query(q) {
      if (q.includes("lastBlockPair")) return { pair: { json: { last_finalized_block: [100] } } };
      if (q.includes("moonlightHistory")) return { w: { json: [{
        block_height: 42, origin: "1".repeat(64), events: [{
          data: { memo: Buffer.from("0x"+"1".repeat(40)).toString("hex"), receiver: account, sender: ACCOUNT, value: "50000000000" },
          reverted: false, target: "01"+"0".repeat(62), topic: "moonlight",
        }],
      }] } };
      return { t0: { blockTimestamp: 100, err: null, gasSpent: 1, tx: { gasLimit: 1, gasPrice: 1 } } };
    },
  };
  const deps = { archive, cfg, index, rpc: async () => "0x0" };
  const result = await indexedStatus(deps, 210000);
  assert.equal(result.waitingSince, 100000);
  assert.equal(result.paying, "late");
  stream.updatedAt = 120000;
  assert.equal((await indexedStatus(deps, 210000)).paying, "quiet");
  stream.gapCount = 1;
  assert.equal(await indexedStatus(deps, 210000), null);
});
