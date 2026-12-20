import assert from "node:assert/strict";
import test from "node:test";

import { buildRoutes } from "./bridge-routes.js";
import { config } from "./config.js";
import { createRpcBatch, createServices } from "./services.js";

test("a batch keeps a call that wasn't answered apart from one that found nothing", async () => {
  const bodies = [];
  const rpcBatch = createRpcBatch({ ethereum: "https://rpc.example" }, async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify([
        { id: 0, jsonrpc: "2.0", result: null },
        { error: { code: -32005, message: "limit exceeded" }, id: 1, jsonrpc: "2.0" },
        { id: 2, jsonrpc: "2.0", result: { to: "0x01" } },
      ]),
    );
  });
  const results = await rpcBatch("ethereum", [
    { method: "eth_getTransactionByHash", params: ["0xaa"] },
    { method: "eth_getTransactionByHash", params: ["0xbb"] },
    { method: "eth_getTransactionByHash", params: ["0xcc"] },
    { method: "eth_getTransactionByHash", params: ["0xdd"] },
  ]);
  // Not found is null; an error, or no answer at all, is undefined.
  assert.deepEqual(results, [null, undefined, { to: "0x01" }, undefined]);
  assert.equal(bodies[0].length, 4);
});


test("service status reads indexed payouts and live balance, falling back only when stale", async (t) => {
  const calls = [];
  const stream = { updatedAt: Date.now(), scannedTo: 4, gapCount: 0, chainId: config.evmNetworks.bsc.chainId, readSince: 100,
    lastPayout: { amountWei: "3000000000", at: Date.now()-1000, block: 3, hash: "0x" + "1".repeat(64) } };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/bridge/status") return Response.json({ network: config.profile, streams: { "bsc-payouts": stream } });
    if (typeof init?.body !== "string" || !init.body.startsWith("{")) return Response.json({});
    const { method } = JSON.parse(init.body);
    calls.push(method);
    const result = method === "eth_getBalance" ? "0x12" : method === "eth_blockNumber" ? "0x100" : [];
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  const services = createServices(config);
  const route = buildRoutes(config).find((route) => route.id === "dusk-to-bsc");
  const status = await services.status(route);
  assert.equal(status.lastPayout.amount, 3n);
  assert.equal(status.paying, "yes");
  assert.equal(status.readSince, 100);
  assert.equal(status.gas.wei, 18n);
  assert.ok(!calls.includes("eth_getLogs"));
  stream.updatedAt -= 7200001;
  await services.status(route);
  assert.ok(calls.includes("eth_getLogs"));
});
