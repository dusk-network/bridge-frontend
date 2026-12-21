import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { database, hash, party } from "./sqlite-fixture.js";
import * as module from "./worker.js";
import worker, { HEADERS } from "./worker.js";

/** The Worker's answer at a path of bridge.testnet.dusk.network. */
const ask = (path, init) => worker.fetch(new Request(`https://bridge.testnet.dusk.network${path}`, init));

const assertOwnAnswer = (response) => {
  for (const [name, value] of Object.entries(HEADERS)) assert.equal(response.headers.get(name), value, name);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
};

/** deploy/headers' rules, by path: each header a rule gives, by name. */
const rules = () =>
  Object.fromEntries(
    readFileSync(new URL("headers", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => line.trim() && !line.startsWith("#"))
      .join("\n")
      .split(/^(?=\/)/mu)
      .map((rule) => {
        const [path, ...lines] = rule.trim().split("\n");
        return [path, Object.fromEntries(lines.map((line) => line.trim().split(/: (.*)/su, 2)))];
      }),
  );

test("the Worker exports only what Cloudflare runs a Worker by: handlers and objects, no other value", () => {
  for (const [name, value] of Object.entries(module)) assert.match(typeof value, /^(function|object)$/u, name);
});

test("what no file answers is missing, with the headers every file has and nothing cached: the page's routes are in its fragment, which no request carries", async () => {
  for (const path of ["/", "/transfer/0xabc", "/move/bsc", "/assets/gone.js", "/assets/", "/drivers/gone.wasm", "/index.htm", "/%2e%2e/etc"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await ask(path, { method });

      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal(await response.text(), "");
      assertOwnAnswer(response);
    }
  }
});

test("nothing but GET and HEAD is answered", async () => {
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
    const response = await ask("/", { method });

    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("Allow"), "GET, HEAD");
    assertOwnAnswer(response);
  }
});

test("its own answers carry the headers deploy/headers gives every file, with a policy that lets nothing in, as they're no pages", () => {
  const every = rules()["/*"];

  assert.equal(every["Content-Security-Policy"], "PAGE_POLICY");
  assert.equal(every["Cross-Origin-Opener-Policy"], "same-origin-allow-popups");
  assert.equal(every["X-Frame-Options"], "DENY");
  assert.deepEqual({ ...every, "Content-Security-Policy": HEADERS["Content-Security-Policy"] }, HEADERS);
  assert.equal(HEADERS["Content-Security-Policy"], "default-src 'none'; frame-ancestors 'none'");
});

test("the build's hashed files are cached for good, and nothing else is", () => {
  assert.deepEqual(Object.keys(rules()), ["/*", "/assets/*"]);
  assert.deepEqual(rules()["/assets/*"], { "Cache-Control": "public, max-age=31536000, immutable" });
});


function apiFixture() {
  const BRIDGE_DB = database();
  const db = BRIDGE_DB.db;
  db.exec(`INSERT INTO checkpoints VALUES(56,'bsc-payouts',0,200,136,NULL,1000,NULL);
    INSERT INTO scan_bounds VALUES(56,'bsc-payouts',200,123);`);
  for (const [chain, stream, kind, height, index] of [
    [56,"bsc-payouts","payout",100,2], [56,"bsc-payouts","payout",100,1],
    [1,"eth-migrations","migration",100,1], [1,"eth-migrations","approval",90,1],
  ]) db.prepare("INSERT INTO bridge_logs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(chain,hash(height),index,stream,kind,height,hash(height),height*1000,party,party,"123",null);
  return (path, method = "GET") => worker.fetch(new Request("https://bridge.example/api/bridge/" + path, { method }), { BRIDGE_DB, NETWORK: "mainnet" });
}

test("unconfigured API, preflight and method restrictions work without D1", async () => {
  const res = await ask("/api/bridge/status");
  assertOwnAnswer(res);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "Bridge index is not configured" });
  assert.equal((await ask("/api/bridge/status", { method: "POST" })).status, 405);
  const options = await ask("/api/bridge/history", { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(options.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");
  assert.equal(options.headers.get("Access-Control-Max-Age"), "86400");
  await worker.scheduled(null, {}, { waitUntil: (work) => work });
});

test("status, GET and HEAD share an edge entry with security headers", async (t) => {
  const api = apiFixture();
  const cache = new Map();
  const previous = globalThis.caches;
  t.after(() => { globalThis.caches = previous; });
  let puts = 0;
  globalThis.caches = { default: {
    match: async (key) => cache.get(key.url)?.clone(),
    put: async (key, value) => { puts++; cache.set(key.url, value); },
  } };
  const res = await api("status");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.updatedAt, 1000);
  assert.deepEqual(data.streams["bsc-payouts"].counts, { payout: 2, migration: 0, approval: 0 });
  assert.equal(data.streams["bsc-payouts"].lastPayout.amountWei, "123");
  assert.equal(data.streams["eth-migrations"].lastPayout, null);
  const head = await api("status", "HEAD");
  assert.equal(await head.text(), "");
  for (const [name, value] of Object.entries(HEADERS)) assert.equal(head.headers.get(name), value);
  assert.equal(head.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(head.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(head.headers.get("Cache-Control"), "public, max-age=30, stale-while-revalidate=60");
  assert.equal(puts, 1);
});

test("history seeks through same-block and cross-chain ties and filters by party, kind and chain", async () => {
  const api = apiFixture();
  const path = "history?address=" + party;
  const res = await api(path + "&limit=2");
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=15, stale-while-revalidate=30");
  const first = await res.json();
  assert.deepEqual(first.events.map((e) => e.logIndex), [2,1]);
  assert.equal(first.coverage["bsc-payouts"].complete, true);
  const second = await (await api(path + "&" + new URLSearchParams(first.nextCursor))).json();
  assert.deepEqual(second.events.map((e) => e.kind), ["migration","approval"]);
  assert.equal(second.nextCursor, null);
  assert.equal((await (await api(path + "&chain=1&kind=approval")).json()).events.length, 1);
  assert.equal((await (await api(path.replaceAll("aa","bb"))).json()).events.length, 0);
  assert.equal((await (await api("events?stream=eth-migrations&kind=migration")).json()).events.length, 1);
  for (const invalid of ["status?junk=1","history","history?address=abc",path+"&chain=2",path+"&zz=random",path+"&limit=1&limit=2",
    "events?stream=no","events?kind=no","events?limit=0","events?zz=random",
    "events?limit=201","events?limit=1.5","events?beforeBlock=1","events?beforeBlock=1&beforeLogIndex=-1","events?beforeBlock=9999999999999999&beforeLogIndex=1"]) {
    const bad = await api(invalid);
    assert.equal(bad.status, 400, invalid);
    assertOwnAnswer(bad);
  }
});

test("canonical cache keys coalesce equivalent history queries and status exposes gap bounds", async (t) => {
  const BRIDGE_DB = database();
  const db = BRIDGE_DB.db;
  db.exec(`INSERT INTO checkpoints VALUES(56,'bsc-payouts',0,200,136,NULL,1000,NULL);
    INSERT INTO scan_bounds VALUES(56,'bsc-payouts',200,123);
    INSERT INTO gaps VALUES(56,'bsc-payouts',10,50,5000);`);
  const cache = new Map();
  const previous = globalThis.caches;
  t.after(() => { globalThis.caches = previous; });
  let puts = 0;
  globalThis.caches = { default: {
    match: async (key) => cache.get(key.url)?.clone(),
    put: async (key, value) => { puts++; cache.set(key.url, value); },
  } };
  const call = (p) => worker.fetch(new Request("https://bridge.example/api/bridge/" + p), { BRIDGE_DB, NETWORK: "mainnet" });
  const upper = "0x" + "AA".repeat(20);
  assert.equal((await call(`history?address=${upper}`)).status, 200);
  assert.equal((await call(`history?limit=100&address=${party}`)).status, 200);
  assert.equal((await call(`history?address=${party}&limit=100`)).status, 200);
  assert.equal(puts, 1);
  // Junk params are rejected before cache or D1.
  assert.equal((await call(`history?address=${party}&rand=123`)).status, 400);
  assert.equal(puts, 1);
  // Inherited Object.prototype names are 404, never aliased to /events or cached.
  for (const proto of ["constructor", "toString", "__proto__", "constructor?x=1"]) {
    const res = await call(proto);
    assert.equal(res.status, 404, proto);
    assertOwnAnswer(res);
  }
  assert.equal(puts, 1);
  const st = await (await call("status")).json();
  assert.equal(st.streams["bsc-payouts"].gapCount, 1);
  assert.equal(st.streams["bsc-payouts"].latestGapTo, 50);
  assert.equal(st.streams["bsc-payouts"].latestGapAt, 5000);
});

test("edge cache hits restore endpoint Cache-Control if the cache layer rewrites max-age", async (t) => {
  const api = apiFixture();
  const cache = new Map();
  const previous = globalThis.caches;
  t.after(() => { globalThis.caches = previous; });
  globalThis.caches = { default: {
    match: async (key) => {
      const stored = cache.get(key.url);
      if (!stored) return undefined;
      const rewritten = new Response(stored.clone().body, stored);
      rewritten.headers.set("Cache-Control", "public, max-age=14400, stale-while-revalidate=60");
      return rewritten;
    },
    put: async (key, value) => { cache.set(key.url, value); },
  } };
  assert.equal((await api("status")).status, 200);
  const statusHit = await api("status");
  assert.equal(statusHit.headers.get("Cache-Control"), "public, max-age=30, stale-while-revalidate=60");
  const statusHead = await api("status", "HEAD");
  assert.equal(statusHead.headers.get("Cache-Control"), "public, max-age=30, stale-while-revalidate=60");
  assert.equal((await api(`history?address=${party}`)).status, 200);
  const historyHit = await api(`history?address=${party}`);
  assert.equal(historyHit.headers.get("Cache-Control"), "public, max-age=15, stale-while-revalidate=30");
});
