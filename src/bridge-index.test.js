import assert from "node:assert/strict";
import test from "node:test";
import { bridgeIndex, indexedServicePayout, indexedStatus } from "./bridge-index.js";
import { createTracking } from "./tracking.js";
import { ACCOUNT, TESTNET_BSC_BRIDGE_ACCOUNT } from "./test-helpers/kit.js";
import { profile } from "./test-helpers/profiles.js";

const testnet = profile("testnet");

test("static mirrors, errors and mismatched networks fail soft", async () => {
  for (const request of [async () => new Response(null, { status: 503 }), async () => new Response(null, { status: 404 }),
    async () => new Response("<html>"), async () => { throw new Error("offline"); }, async () => Response.json({ network: "testnet" })]) {
    const index = bridgeIndex("mainnet", request);
    assert.equal(await index.status(), null);
    assert.equal(await index.history("0xaa"), null);
  }
});

test("history follows the server cursor on the same origin with lowercased address and optional filters", async () => {
  let calls = 0;
  const index = bridgeIndex("mainnet", async (path, { signal }) => {
    assert.ok(signal);
    assert.match(path, /^\/api\/bridge\/history\?address=0xaa&limit=200&chain=56&kind=payout/);
    if (calls++) assert.match(path, /beforeBlock=3&beforeLogIndex=1/);
    return Response.json({ network: "mainnet", address: "0xaa", events: [calls], nextCursor: calls === 1 ? { beforeBlock: 3, beforeLogIndex: 1 } : null });
  });
  assert.deepEqual(await index.history("0xAA", { chain: "56", kind: "payout" }), [1,2]);
});


test("a confirmed deposit after the last payout is late only if the scan covers the delay", async () => {
  const account = TESTNET_BSC_BRIDGE_ACCOUNT;
  const service = { account, delaySeconds: 30, feeLux: 1n, payoutAddress: "0x" + "99".repeat(20) };
  const chain = { chainId: 745745, currency: { symbol: "ETH" } };
  const cfg = { service, evmNetworks: { bsc: chain } };
  const stream = { chainId: chain.chainId, gapCount: 0, scannedTo: 100, lastPayout: null, readSince: 0, updatedAt: 200000 };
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
  // readSince === 0 (genesis) is treated as valid coverage, not falsy.
  const result = await indexedStatus(deps, 210000);
  assert.equal(result.waitingSince, 100000);
  assert.equal(result.paying, "late");
  stream.updatedAt = 120000;
  assert.equal((await indexedStatus(deps, 210000)).paying, "quiet");

  // Recent gap with no payout after it falls back to RPC.
  stream.gapCount = 1;
  stream.latestGapTo = 50;
  stream.latestGapAt = 110000;
  assert.equal(await indexedStatus(deps, 210000), null);

  // A payout strictly after latestGapTo self-heals status immediately.
  stream.lastPayout = { amountWei: "1000000000000000000", at: 150000, block: 60, hash: "0x" + "ab".repeat(32) };
  const healed = await indexedStatus(deps, 210000);
  assert.equal(healed.paying, "yes");
  assert.equal(healed.lastPayout.block, 60);

  // Quiet bridge >2h after an old gap drops pre-gap lastPayout and uses latestGapAt as readSince.
  stream.lastPayout = { amountWei: "1000000000000000000", at: 50000, block: 40, hash: "0x" + "cd".repeat(32) };
  stream.latestGapAt = 1_000_000;
  stream.updatedAt = 9_000_000;
  const oldGap = await indexedStatus(deps, 9_000_000);
  assert.equal(oldGap.lastPayout, null);
  assert.equal(oldGap.readSince, 1_000_000);
  // Pre-gap deposit (at 100000 < readSince 1000000) is NOT falsely called late.
  assert.equal(oldGap.paying, "quiet");
});

test("indexedServicePayout matches equal-amount Dusk -> BSC transfers in FIFO order and refuses unfinalized or boundary-ambiguous payouts", async () => {
  const recipient = "0x" + "22".repeat(20);
  const payoutAddr = testnet.service.payoutAddress.toLowerCase();
  const chainId = testnet.evmNetworks.bsc.chainId;
  const feeLux = testnet.service.feeLux;
  const netLux = 10_000_000_000n;
  const sentLux = (netLux + feeLux).toString();
  const netWei = (netLux * 1_000_000_000n).toString();
  const tx1 = "1".repeat(64);
  const tx2 = "2".repeat(64);
  const pay1 = "0x" + "a1".repeat(32);
  const pay2 = "0x" + "a2".repeat(32);
  const t1 = 1_700_000_000_000;
  const t2 = 1_700_000_600_000;
  const stream = {
    chainId, contract: payoutAddr, complete: true, gapCount: 0, scannedTo: 1000, finalizedTo: 900,
    readSince: 1_600_000_000_000, updatedAt: t2 + 100_000, lastError: null,
  };
  const payouts = [
    { stream: "bsc-payouts", kind: "payout", chainId, contract: payoutAddr, party: recipient, amountWei: netWei, hash: pay1, block: 500, logIndex: 0, at: t1 + 60_000 },
    { stream: "bsc-payouts", kind: "payout", chainId, contract: payoutAddr, party: recipient, amountWei: netWei, hash: pay2, block: 600, logIndex: 0, at: t2 + 60_000 },
  ];
  const index = {
    status: async () => ({ streams: { "bsc-payouts": stream } }),
    history: async () => payouts,
  };
  const memoTx = (origin, height) => ({
    block_height: height, origin, events: [{
      data: { memo: Buffer.from(recipient).toString("hex"), receiver: testnet.service.account, sender: ACCOUNT, value: sentLux },
      reverted: false, target: "01" + "0".repeat(62), topic: "moonlight",
    }],
  });
  const archive = {
    async query(q) {
      if (q.includes("transactionsByMemo")) return { m0: { json: [memoTx(tx1, 10), memoTx(tx2, 20)] } };
      return { t0: { blockTimestamp: q.includes(tx1) ? t1 / 1000 : t2 / 1000, err: null, gasSpent: 1, tx: { gasLimit: 1, gasPrice: 1 } } };
    },
  };
  const m1 = await indexedServicePayout({ archive, cfg: testnet, entry: { hash: tx1 }, index, netLux, notBefore: null, recipient, sourceAt: t1, taken: new Set() });
  const m2 = await indexedServicePayout({ archive, cfg: testnet, entry: { hash: tx2 }, index, netLux, notBefore: null, recipient, sourceAt: t2, taken: new Set([pay1]) });
  assert.equal(m1?.hash, pay1);
  assert.equal(m2?.hash, pay2);

  // Unfinalized payout (block > finalizedTo) is never prematurely locked in.
  stream.finalizedTo = 550;
  assert.equal(await indexedServicePayout({ archive, cfg: testnet, entry: { hash: tx2 }, index, netLux, notBefore: null, recipient, sourceAt: t2, taken: new Set([pay1]) }), null);

  // Partial history without full horizon margin fails closed.
  stream.finalizedTo = 900;
  stream.complete = false;
  stream.readSince = t1 - 1_000;
  assert.equal(await indexedServicePayout({ archive, cfg: testnet, entry: { hash: tx1 }, index, netLux, notBefore: null, recipient, sourceAt: t1, taken: new Set() }), null);
});

test("createTracking completes an older dusk-to-bsc transfer from D1 without calling BSC RPC", async () => {
  const recipient = "0x" + "22".repeat(20);
  const payoutAddr = testnet.service.payoutAddress.toLowerCase();
  const chainId = testnet.evmNetworks.bsc.chainId;
  const feeLux = testnet.service.feeLux;
  const netLux = 10_000_000_000n;
  const sentLux = (netLux + feeLux).toString();
  const netWei = (netLux * 1_000_000_000n).toString();
  const duskHash = "3".repeat(64);
  const payHash = "0x" + "b1".repeat(32);
  const t1 = 1_700_000_000_000;
  const stream = { chainId, contract: payoutAddr, complete: true, gapCount: 0, scannedTo: 1000, finalizedTo: 900, readSince: 1_600_000_000_000, updatedAt: t1 + 100_000, lastError: null };
  const index = {
    status: async () => ({ streams: { "bsc-payouts": stream } }),
    history: async () => [{ stream: "bsc-payouts", kind: "payout", chainId, contract: payoutAddr, party: recipient, amountWei: netWei, hash: payHash, block: 500, logIndex: 0, at: t1 + 60_000 }],
  };
  const archive = {
    async query(q) {
      if (q.includes("transactionsByMemo")) return { m0: { json: [] } };
      return {};
    },
  };
  const node = {
    async transaction() {
      return {
        blockTimestamp: t1 / 1000, err: null, gasSpent: 1000,
        json: { fee: { gas_price: 1 }, receiver: testnet.service.account, sender: ACCOUNT, value: sentLux },
        memo: Buffer.from(recipient).toString("hex"),
      };
    },
  };
  const tracking = createTracking({
    archive, config: testnet, index, node,
    fetch: async () => { throw new Error("unexpected BSC RPC fetch"); },
    rpc: async () => { throw new Error("unexpected RPC call"); },
  });
  const route = { from: { id: "dusk" }, id: "dusk-to-bsc", mode: "service-transfer", to: { id: "bsc" } };
  const result = await tracking.refresh({ hash: duskHash, id: `dusk-to-bsc:${duskHash}`, routeId: "dusk-to-bsc", status: "pending" }, route, []);
  assert.equal(result.status, "completed");
  assert.equal(result.destinationHash, payHash);
  assert.equal(result.destinationAt, t1 + 60_000);
  assert.equal(result.receivedLux, netLux.toString());
});
