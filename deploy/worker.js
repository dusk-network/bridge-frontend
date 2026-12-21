import { streams, syncBridgeIndex } from "./indexer.js";

/**
 * The headers deploy/headers gives every file, for its own answers: but the
 * policy, as none of them is a page, so none needs a source of any kind.
 */
export const HEADERS = Object.freeze({
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
});

/**
 * An answer with no body, never cached.
 *
 * @param {number} status
 * @param {Record<string, string>} [headers]
 */
const answer = (status, headers = {}) =>
  new Response(null, {
    headers: { ...HEADERS, "Cache-Control": "no-store", ...headers },
    status,
  });

const cors = { "Access-Control-Allow-Origin": "*" };
const methods = "GET, HEAD, OPTIONS";
const cacheControl = (ttl) => ttl ? `public, max-age=${ttl}, stale-while-revalidate=${2 * ttl}` : "no-store";
const json = (body, status = 200, ttl = 0) => new Response(JSON.stringify(body), {
  status, headers: {
    ...HEADERS, ...cors, "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": cacheControl(ttl),
  },
});

const checkpoints = `SELECT c.*, b.head, b.start_time,
  (SELECT count(*) FROM gaps g WHERE g.chain_id=c.chain_id AND g.stream=c.stream) gapCount,
  (SELECT max(to_block) FROM gaps g WHERE g.chain_id=c.chain_id AND g.stream=c.stream) latestGapTo,
  (SELECT max(recorded_at) FROM gaps g WHERE g.chain_id=c.chain_id AND g.stream=c.stream) latestGapAt
  FROM checkpoints c LEFT JOIN scan_bounds b USING(chain_id,stream)`;

function coverage(rows, list) {
  return Object.fromEntries(list.map(({ name, chain }) => {
    const row = rows.find((r) => r.stream === name && r.chain_id === chain);
    return [name, {
      chainId: chain, startBlock: row?.start_block ?? null, scannedTo: row?.scanned_to ?? null,
      gapCount: row?.gapCount ?? 0,
      complete: Boolean(row && !row.last_error && !row.gapCount && row.start_block === 0 && row.scanned_to === row.head),
    }];
  }));
}

async function status(db, network, list) {
  const [{ results }, { results: totals }, payout] = await db.batch([
    db.prepare(checkpoints), db.prepare("SELECT * FROM totals"),
    db.prepare(`SELECT amount_wei amountWei,block_time at,block_number block,tx_hash hash,party FROM bridge_logs
      WHERE chain_id=? AND stream='bsc-payouts' AND kind='payout' ORDER BY block_number DESC,log_index DESC LIMIT 1`).bind(list[0].chain),
  ]);
  const streams = coverage(results, list);
  let updatedAt = 0;
  for (const [name, item] of Object.entries(streams)) {
    const row = results.find((r) => r.stream === name && r.chain_id === item.chainId);
    const counts = { payout: 0, migration: 0, approval: 0 };
    for (const t of totals) if (t.stream === name && t.chain_id === item.chainId) counts[t.kind] = t.n;
    Object.assign(item, {
      counts, contract: list.find((s) => s.name === name).contract, finalizedTo: row?.finalized_to ?? null, updatedAt: row?.updated_at ?? 0, lastError: row?.last_error ?? null,
      readSince: row?.start_time ?? null, caughtUp: !!row && row.scanned_to === row.head,
      latestGapTo: row?.latestGapTo ?? null, latestGapAt: row?.latestGapAt ?? null,
      lastPayout: name === "bsc-payouts" ? payout.results[0] ?? null : null,
    });
    updatedAt = Math.max(updatedAt, item.updatedAt);
  }
  return { network, updatedAt, streams };
}

const integer = (s) => /^\d+$/.test(s) && Number.isSafeInteger(Number(s));
const ALLOWED_PARAMS = new Map([
  ["status", new Set()],
  ["history", new Set(["address", "beforeBlock", "beforeChain", "beforeLogIndex", "chain", "kind", "limit"])],
  ["events", new Set(["beforeBlock", "beforeChain", "beforeLogIndex", "kind", "limit", "stream"])],
]);

function parseQuery(path, list, params) {
  const allowed = ALLOWED_PARAMS.get(path);
  if (!allowed) return null;
  const seen = new Set();
  for (const [name] of params) {
    if (!allowed.has(name) || seen.has(name)) return null;
    seen.add(name);
  }
  if (path === "status") return { query: "" };
  const history = path === "history";
  const rawAddress = params.get("address");
  const address = rawAddress?.toLowerCase() ?? null;
  const stream = params.get("stream");
  const kind = params.get("kind");
  const chain = params.get("chain");
  const limit = params.get("limit") ?? (history ? "100" : "50");
  const block = params.get("beforeBlock");
  const index = params.get("beforeLogIndex");
  const tie = params.get("beforeChain");
  const chains = [...new Set(list.map((s) => s.chain))];
  const validChain = (value) => chains.some((id) => String(id) === value);
  if ((history && !/^0x[0-9a-fA-F]{40}$/.test(rawAddress ?? "")) ||
      (chain !== null && !validChain(chain)) ||
      (stream !== null && !list.some((s) => s.name === stream)) ||
      (kind !== null && !["payout", "migration", "approval"].includes(kind)) ||
      !integer(limit) || +limit < 1 || +limit > 200 ||
      ((block !== null || index !== null) && (!integer(block) || !integer(index))) ||
      (tie !== null && (block === null || !validChain(tie)))) return null;
  const canonical = new URLSearchParams();
  for (const [k, v] of [
    ["address", address], ["beforeBlock", block === null ? null : String(+block)],
    ["beforeChain", tie === null ? null : String(+tie)], ["beforeLogIndex", index === null ? null : String(+index)],
    ["chain", chain === null ? null : String(+chain)], ["kind", kind], ["limit", String(+limit)], ["stream", stream],
  ]) if (v !== null) canonical.set(k, v);
  return { address, block, chain, chains, history, index, kind, limit: +limit, query: canonical.toString(), stream, tie };
}

async function events(db, network, list, parsed) {
  const { address, block, chain, chains, history, index, kind, limit, stream, tie } = parsed;

  // Separate seeks on each chain let SQLite use the party index even
  // without a chain filter. EVM log indexes are unique within a block.
  const selected = chains.filter((id) => (!chain || id === +chain) && (!stream || list.some((s) => s.chain === id && s.name === stream)));
  const queries = selected.map((id) => {
    const where = ["chain_id=?"];
    const args = [id];
    for (const [column, value] of [["party", history && address], ["stream", stream], ["kind", kind]]) {
      if (value) {
        where.push(column + "=?");
        args.push(value);
      }
    }
    if (block !== null) {
      where.push("(block_number,log_index)" + (id < +tie ? "<=" : "<") + "(?,?)");
      args.push(+block, +index);
    }
    return db.prepare(`SELECT chain_id chainId,stream,kind,tx_hash hash,log_index logIndex,block_number block,
      block_hash blockHash,block_time at,party,contract,amount_wei amountWei,gas_wei gasWei
      FROM bridge_logs WHERE ${where.join(" AND ")} ORDER BY block_number DESC,log_index DESC LIMIT ?`).bind(...args, limit + 1);
  });
  const [state, ...pages] = await db.batch([db.prepare(checkpoints), ...queries]);
  const rows = pages.flatMap((page) => page.results).sort((a,b) => b.block-a.block || b.logIndex-a.logIndex || b.chainId-a.chainId);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const next = rows[limit];
  const nextCursor = next ? { beforeBlock: last.block, beforeLogIndex: last.logIndex } : null;
  if (next && last.block === next.block && last.logIndex === next.logIndex) nextCursor.beforeChain = last.chainId;
  return { network, ...(history && { address }), events: items, nextCursor, coverage: coverage(state.results, list) };
}

async function api(url, env, ctx) {
  if (!env?.BRIDGE_DB) return json({ error: "Bridge index is not configured" }, 503);
  const path = url.pathname.slice("/api/bridge/".length);
  if (!ALLOWED_PARAMS.has(path)) return json({ error: "Not found" }, 404);
  const list = streams(env);
  const parsed = parseQuery(path, list, url.searchParams);
  if (!parsed) return json({ error: "Invalid parameters" }, 400);
  const ttl = path === "history" ? 15 : 30;
  const cache = globalThis.caches?.default;
  const key = new Request(url.origin + url.pathname + (parsed.query ? "?" + parsed.query : ""));
  const hit = await cache?.match(key).catch(() => null);
  if (hit) {
    // Cloudflare's Cache API can raise max-age to the zone Browser Cache TTL
    // on stored responses; restore the endpoint's intended client TTL on hits.
    const response = new Response(hit.body, hit);
    response.headers.set("Cache-Control", cacheControl(ttl));
    return response;
  }
  const result = path === "status" ? await status(env.BRIDGE_DB, env.NETWORK, list)
    : await events(env.BRIDGE_DB, env.NETWORK, list, parsed);
  const response = json(result, 200, ttl);
  if (cache) {
    const saved = cache.put(key, response.clone()).catch(() => {});
    if (ctx) ctx.waitUntil(saved);
    else await saved;
  }
  return response;
}

export default {
  scheduled(_event, env, ctx) {
    if (env?.BRIDGE_DB) ctx.waitUntil(syncBridgeIndex(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/bridge/")) {
      if (request.method === "OPTIONS") return answer(204, { ...cors, "Access-Control-Allow-Methods": methods, "Access-Control-Max-Age": "86400" });
      if (!["GET", "HEAD"].includes(request.method)) {
        const response = json({ error: "Method not allowed" }, 405);
        response.headers.set("Allow", methods);
        return response;
      }
      const response = await api(url, env, ctx).catch(() => json({ error: "Bridge index unavailable" }, 503));
      return request.method === "HEAD" ? new Response(null, response) : response;
    }
    if (!["GET", "HEAD"].includes(request.method)) return answer(405, { Allow: "GET, HEAD" });
    return answer(404);
  },
};
