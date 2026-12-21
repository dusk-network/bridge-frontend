import assert from "node:assert/strict";
import test from "node:test";

import { Fault, defaultGasPrice, parseJsonExact } from "@dusk-network/primitives";

import { confirmedOnDusk, createDuskNode } from "./dusk-node.js";

const NODE = "https://testnet.nodes.example";

/**
 * Answers like Rusk's GraphQL endpoint: the body is the query text itself. A
 * JSON body fails to parse ("expected selection"), as the live node answers.
 */
function ruskLike(answers) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ body: init.body, headers: init.headers, method: init.method, url });
    if (url.endsWith("/on/node/fee-summary")) return answers.summary?.() ?? new Response("", { status: 501 });
    if (url.endsWith("/on/graphql/query")) {
      const body = String(init.body);
      const match = /^query \{ (.*) \}$/su.exec(body);
      if (!match)
        return new Response(
          JSON.stringify({ data: null, errors: [{ message: " --> 1:2\n  = expected selection" }] }),
        );
      const answer = answers.graphql(match[1]);
      // Text as the node writes it, for numbers JSON.stringify can't keep.
      return new Response(typeof answer === "string" ? answer : JSON.stringify(answer));
    }
    if (url.endsWith("/on/blocks/gas-price"))
      return answers.gasPrice?.() ?? new Response(JSON.stringify({ median: 3 }));
    return answers.contract(url, init);
  };
  return { fetch, requests };
}

test("node queries send the GraphQL text itself, which Rusk parses", async () => {
  const rusk = ruskLike({
    graphql: (selection) => {
      assert.equal(selection, "block(height: -1) { header { hash height timestamp } }");
      return { block: { header: { hash: "a".repeat(64), height: 4_704_959, timestamp: 1_793_156_989 } } };
    },
  });
  const node = createDuskNode({ fetch: rusk.fetch, url: `${NODE}/` });

  assert.deepEqual({ ...(await node.latestBlock()) }, { hash: "a".repeat(64), height: 4_704_959, timestamp: 1_793_156_989 });
  assert.equal(rusk.requests[0].url, `${NODE}/on/graphql/query`);
  assert.equal(
    rusk.requests[0].body,
    "query { block(height: -1) { header { hash height timestamp } } }",
  );
});

test("a node error comes back as the node's message", async () => {
  const node = createDuskNode({
    fetch: async () =>
      new Response(JSON.stringify({ data: null, errors: [{ message: "Unknown field" }] })),
    url: NODE,
  });
  await assert.rejects(node.query("nope"), /Unknown field/u);
});

test("transaction lookups in one tick share one query", async () => {
  const rusk = ruskLike({
    graphql: (selection) => {
      assert.match(selection, /^ta{64}: tx\(hash: "a{64}"\).* tb{64}: tx\(hash: "b{64}"\)/su);
      return {
        [`t${"a".repeat(64)}`]: {
          blockHeight: 10,
          blockTimestamp: 1_792_980_999,
          err: null,
          gasSpent: 12,
          id: "a".repeat(64),
          tx: {
            callData: { contractId: "11".repeat(32), data: "00", fnName: "f" },
            json: JSON.stringify({ sender: "S", value: 5 }),
            memo: null,
          },
        },
        [`t${"b".repeat(64)}`]: null,
        pair: { json: { last_finalized_block: [10] } },
      };
    },
  });
  const node = createDuskNode({ fetch: rusk.fetch, url: NODE });

  const [found, missing] = await Promise.all([
    node.transaction("A".repeat(64)),
    node.transaction(`0x${"b".repeat(64)}`),
  ]);

  assert.equal(rusk.requests.length, 1);
  assert.equal(found.blockHeight, 10);
  assert.equal(found.blockTimestamp, 1_792_980_999);
  assert.equal(found.callData.fnName, "f");
  assert.equal(found.json.sender, "S");
  assert.equal(missing, null);
  assert.equal(await node.transaction("a".repeat(64)), found);
  assert.equal(rusk.requests.length, 1);
  await assert.rejects(node.transaction("not-a-hash"), { code: "invalid_input" });
});

test("contract queries post rkyv bytes to the configured node", async () => {
  const rusk = ruskLike({
    contract: async (url, init) => {
      assert.equal(url, `${NODE}/on/contracts:${"ab".repeat(32)}/gameCount`);
      assert.equal(new Headers(init.headers).get("content-type"), "application/octet-stream");
      assert.deepEqual([...init.body], [1, 2]);
      return new Response(new Uint8Array([9]));
    },
  });
  const node = createDuskNode({ fetch: rusk.fetch, url: NODE });

  assert.deepEqual([...(await node.readContract(`0x${"AB".repeat(32)}`, "gameCount", new Uint8Array([1, 2])))], [9]);
});

test("a contract query is asked again while the node is busy, and its refusal is the error", async () => {
  const answers = [new Response("", { status: 503 }), new Response(new Uint8Array([7]))];
  const busy = createDuskNode({ fetch: ruskLike({ contract: async () => answers.shift() }).fetch, url: NODE });
  assert.deepEqual([...(await busy.readContract("cd".repeat(32), "paused", new Uint8Array()))], [7]);
  assert.equal(answers.length, 0);

  let asked = 0;
  const refusing = createDuskNode({ fetch: ruskLike({ contract: async () => (asked += 1, new Response("Panic: unknown token", { status: 500 })) }).fetch, url: NODE });
  await assert.rejects(refusing.readContract("cd".repeat(32), "paused", new Uint8Array()), { message: "Panic: unknown token" });
  assert.equal(asked, 1);
});

const summary = {
  version: 1, tip_height: "6073000", admission_height: "6073001", eligible_count: 999, queued_count: 500,
  eligible_gas: "2999999999", eligible_bytes: 1048319,
  limits: { block_gas: "3000000000", block_transactions: 1000, block_bytes: 1048320, min_gas_price: "2" },
  gas_price: { min: "2", median: "15", p50: "15", p75: "16", p90: "18", max: "25", average: "14" },
};

test("fee summary quotes the node minimum until any one block limit is reached", async () => {
  for (const [changes, expected] of [
    [{}, { busy: false, price: 2n }],
    [{ limits: { ...summary.limits, min_gas_price: "18446744073709551615" }, gas_price: null }, { busy: true, price: 5n }],
    [{ limits: { ...summary.limits, min_gas_price: "5" } }, { busy: false, price: 5n }],
    [{ eligible_count: 1001 }, { busy: true, price: 5n }],
    [{ eligible_gas: "3000000000" }, { busy: true, price: 5n }],
    [{ eligible_bytes: 1048320 }, { busy: true, price: 5n }],
    [{ eligible_bytes: 1048321, gas_price: null }, { busy: false, price: 2n }],
  ]) {
    const rusk = ruskLike({ summary: () => Response.json({ ...summary, ...changes }) });
    const node = createDuskNode({ fetch: rusk.fetch, url: NODE });
    assert.deepEqual(await node.networkGas(), expected);
    assert.deepEqual(rusk.requests, [{ url: `${NODE}/on/node/fee-summary`, method: "POST", body: undefined, headers: undefined }]);
  }
});

test("fee summary tries the legacy query once on unsupported endpoints or fetch TypeError", async () => {
  for (const status of [404, 405, 501, "unsupported", "TypeError"]) {
    const rusk = ruskLike({
      summary: () => {
        if (status === "TypeError") throw new TypeError("Failed to fetch");
        if (status === "unsupported") return Response.json({ code: status }, { status: 400 });
        return new Response("", { status });
      },
      graphql: () => ({ mempoolTxs: [{ gasPrice: 3, gasLimit: "3000000000" }] }),
    });
    const node = createDuskNode({ fetch: rusk.fetch, url: NODE });
    assert.deepEqual(await node.networkGas(), { busy: false, price: 3n });
    assert.deepEqual(rusk.requests.map(({ url }) => url), [`${NODE}/on/node/fee-summary`, `${NODE}/on/graphql/query`]);
    assert.equal(rusk.requests[1].body, "query { mempoolTxs { gasPrice gasLimit } }");
  }
});

test("fee summary times out after ten seconds without querying the mempool", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rusk = ruskLike({ summary: () => new Promise(() => {}) });
  const node = createDuskNode({ fetch: rusk.fetch, url: NODE });
  const quote = node.networkGas();
  t.mock.timers.tick(10_000);
  assert.deepEqual(await quote, { busy: false, price: 1n });
  assert.deepEqual(rusk.requests.map(({ url }) => url), [`${NODE}/on/node/fee-summary`]);
});

test("HTTP failures only retry the summary on transient statuses", async () => {
  for (const status of [429, 500, 502, 503, 504]) {
    const rusk = ruskLike({ summary: () => new Response("", { status }) });
    const node = createDuskNode({ fetch: rusk.fetch, url: NODE });
    assert.deepEqual(await node.networkGas(), { busy: false, price: 1n });
    assert.deepEqual(rusk.requests.map(({ url }) => url), Array(status === 500 ? 1 : 3).fill(`${NODE}/on/node/fee-summary`));
  }
});

test("fee summary failures keep the safe default without quoting partial data", async () => {
  for (const response of [
    new Fault("Aborted", { code: "aborted", phase: "read" }),
    new DOMException("Aborted", "AbortError"),
    new DOMException("Timed out", "TimeoutError"),
    Response.json({ ...summary, eligible_gas: "000010" }),
    ...[{ block_gas: "0" }, { block_transactions: 0 }, { block_bytes: 0 }].map((limits) =>
      Response.json({ ...summary, limits: { ...summary.limits, ...limits } })),
    new Response("{"), Response.json({ ...summary, version: 2 }),
    Response.json({ ...summary, eligible_bytes: "1048320" }), Response.json({ ...summary, eligible_gas: 42 }),
    Response.json({ ...summary, gas_price: { median: "1000" } }),
    Response.json({ ...summary, limits: { ...summary.limits, block_bytes: 2 ** 53 } }),
  ]) {
    const rusk = ruskLike({ summary: () => {
      if (response instanceof Fault || response instanceof DOMException) throw response;
      return response;
    } });
    const node = createDuskNode({ fetch: rusk.fetch, url: NODE });
    assert.deepEqual(await node.networkGas(), { busy: false, price: 1n });
    assert.equal(rusk.requests.length, 1);
  }
});

// Dusk Wallet's own check of a site's gas price (src/ui/notification/app.js
// on dusk-network/wallet main): "This site chose a high fee" from twice the
// price it starts from itself, by defaultGasPrice.
const walletWarns = (asked, walletPrice) => asked >= walletPrice * 2n;

test("the gas price is the one Dusk Wallet starts from, so its window doesn't call the bridge's fee high", async () => {
  // One transaction waits, at 2,000 Lux: the node's median says 2,000, which
  // the bridge used to ask. The wallet starts from 1 Lux, the network's
  // minimum, while what waits fits in the next block.
  const waiting = (mempoolTxs) =>
    createDuskNode({
      fetch: ruskLike({
        gasPrice: () => new Response(JSON.stringify({ average: 2000, max: 2000, median: 2000, min: 2000 })),
        graphql: (selection) => {
          assert.equal(selection, "mempoolTxs { gasPrice gasLimit }");
          return { mempoolTxs };
        },
      }).fetch,
      url: NODE,
    });
  const quiet = await waiting([{ gasLimit: 2_500_000, gasPrice: 2_000 }]).gasPrice();
  assert.equal(quiet, 1n);
  assert.equal(walletWarns(quiet, 1n), false);
  // What the node's median would have asked: 2,000 times the wallet's price.
  assert.equal(walletWarns(2_000n, 1n), true);
  assert.equal(await waiting([]).gasPrice(), 1n);

  // Once more waits than a block takes, the mempool's median, as the wallet starts from it too, up to 5 times the minimum.
  const full = (gasPrice, count = 1_000) => Array.from({ length: count }, () => ({ gasLimit: 2_500_000, gasPrice }));
  assert.equal(await waiting(full(3)).gasPrice(), 3n);
  assert.equal(await waiting(full(2_000)).gasPrice(), 5n);
  // Or more gas than a block takes (3,000,000,000), however few they are; the two middle prices' mean, rounded down.
  assert.equal(await waiting([{ gasLimit: "2000000000", gasPrice: "2" }, { gasLimit: "2000000000", gasPrice: "5" }]).gasPrice(), 3n);

  // A node that can't say what waits, or none at all: the minimum, as the wallet falls back to.
  assert.equal(await waiting(null).gasPrice(), 1n);
  const down = createDuskNode({
    fetch: async () => {
      throw new Error("offline");
    },
    url: NODE,
  });
  assert.equal(await down.gasPrice(), 1n);
});

test("the node says the network is busy where what waits asks more than the most the price goes up to", async () => {
  const waiting = (mempoolTxs) => createDuskNode({ fetch: ruskLike({ graphql: () => ({ mempoolTxs }) }).fetch, url: NODE });
  const full = (gasPrice, count = 1_000) => Array.from({ length: count }, () => ({ gasLimit: 2_500_000, gasPrice }));
  // A full mempool at 2,000 Lux: the price stops at 5 Lux, so what's sent may wait. The quote says so.
  assert.deepEqual(defaultGasPrice({ mempool: full(2_000) }), { busy: true, ceiling: 5n, median: 2_000n, minimum: 1n, price: 5n });
  assert.deepEqual(await waiting(full(2_000)).networkGas(), { busy: true, price: 5n });
  // At or under the ceiling, or with room in the next block however high one waits: not busy.
  assert.deepEqual(await waiting(full(5)).networkGas(), { busy: false, price: 5n });
  assert.deepEqual(await waiting(full(3)).networkGas(), { busy: false, price: 3n });
  assert.deepEqual(await waiting([{ gasLimit: 2_500_000, gasPrice: 2_000 }]).networkGas(), { busy: false, price: 1n });
  assert.deepEqual(defaultGasPrice({ mempool: [{ gasLimit: 2_500_000, gasPrice: 2_000 }] }), { busy: false, ceiling: 5n, median: 2_000n, minimum: 1n, price: 1n });
  // A node that can't say: the minimum, not busy.
  assert.deepEqual(await waiting(null).networkGas(), { busy: false, price: 1n });
  const down = createDuskNode({
    fetch: async () => {
      throw new Error("offline");
    },
    url: NODE,
  });
  assert.deepEqual(await down.networkGas(), { busy: false, price: 1n });
});

test("amounts past 2^53 Lux keep every digit, in transactions and in query answers", async () => {
  // Rusk writes a transfer's value and deposit as bare numbers; its fees as text.
  const inner = '{"type":"moonlight","value":18446744073709551615,"nonce":19,"deposit":9007199254740993,"fee":{"gas_limit":"5000000","gas_price":"1"},"memo":"12345678901234567890"}';
  const rusk = ruskLike({
    graphql: (selection) =>
      selection.startsWith("ta")
        ? JSON.stringify({ [`t${"a".repeat(64)}`]: { blockHeight: 10, blockTimestamp: 1_792_980_999, err: null, gasSpent: 1_986_533, id: "a".repeat(64), tx: { json: inner } } })
        : '{"h":{"json":[{"block_height":4688278,"events":[{"topic":"moonlight","data":{"value":12345678901234567891,"memo":"0x"}}]}]}}',
  });
  const node = createDuskNode({ fetch: rusk.fetch, url: NODE });

  const tx = await node.transaction("a".repeat(64));
  assert.equal(BigInt(tx.json.value), 18_446_744_073_709_551_615n);
  assert.equal(BigInt(tx.json.deposit), 9_007_199_254_740_993n);
  assert.equal(tx.json.nonce, 19);
  assert.equal(tx.json.memo, "12345678901234567890");
  assert.equal(tx.gasSpent, 1_986_533n);

  const history = await node.query("query { h: moonlightHistory(sender: \"x\", fromBlock: 0) { json } }");
  assert.equal(BigInt(history.h.json[0].events[0].data.value), 12_345_678_901_234_567_891n);
  assert.equal(history.h.json[0].block_height, 4_688_278);

  // Only whole numbers that can pass 2^53 change; text, decimals and exponents stay.
  assert.deepEqual(parseJsonExact('{"s":"12345678901234567890 \\" 1","d":0.12345678901234567890,"e":1.5e300,"n":-12345678901234567890,"k":[9007199254740991]}'), {
    d: 0.12345678901234568,
    e: 1.5e300,
    k: [9_007_199_254_740_991],
    n: "-12345678901234567890",
    s: '12345678901234567890 " 1',
  });
});

test("a public balance is read from the node as Lux, without losing digits", async () => {
  const calls = [];
  const node = createDuskNode({
    fetch: async (url, init) => {
      calls.push([url, init.method]);
      return new Response('{"balance":18446744073709551615,"next_nonce":19,"nonce":18}');
    },
    url: "https://node.example",
  });
  const account = "21n5ncyuJkRr9JRoxvWRLMcqcWxmVSSLdefDMTwQeNyZZikU5dcXuawf9kNuG1CxFvz32oBM965PQ2PCcWrwX8YX9a7fqaaQ6fabDhxW5mveEyAt4LgdY3KLH9iKtSfMMLNz";
  assert.equal(await node.accountBalance(account), 18_446_744_073_709_551_615n);
  assert.deepEqual(calls, [[`https://node.example/on/account:${account}/status`, "POST"]]);
  await assert.rejects(node.accountBalance("not base58 0OIl"), { code: "invalid_input" });
});

test("a transaction this page sent is waited for until it's confirmed: one that isn't by then says so, and to check the wallet first", async () => {
  // Found: its record, for its fee.
  assert.deepEqual(await confirmedOnDusk({ transaction: async () => ({ gasSpent: "1840717" }) }, "ab", "approval", { wait: 0 }), { gasSpent: "1840717" });
  // Failed on Dusk: said so, and marked, so the approval isn't counted as sent.
  await assert.rejects(confirmedOnDusk({ transaction: async () => ({ error: "Panic" }) }, "ab", "approval", { wait: 0 }), (error) => error.code === "FAILED_ON_DUSK");
  // Not found by then, or the node not answering: not confirmed yet, in plain words, and where to look before trying again.
  for (const transaction of [async () => null, async () => Promise.reject(new Error("offline"))]) {
    let asked = 0;
    const node = { transaction: (...args) => ((asked += 1), transaction(...args)) };
    await assert.rejects(confirmedOnDusk(node, "ab", "approval", { tries: 3, wait: 0 }), (error) => {
      assert.match(error.message, /\bisn't confirmed yet\b/u);
      assert.match(error.message, /\bcheck Dusk Wallet's activity\b/iu);
      assert.doesNotMatch(error.message, /\bblock\b/iu);
      assert.equal(error.code, undefined);
      return true;
    });
    assert.equal(asked, 3);
  }
});
