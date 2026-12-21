export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
export const hex = (n) => "0x" + n.toString(16);
const word = (s) => typeof s === "string" && /^0x[0-9a-f]{64}$/i.test(s);
const topic = (address) => "0x" + address.slice(2).padStart(64, "0");

export function streams({ NETWORK, BSC_RPC_URL, ETHEREUM_RPC_URL }) {
  if (!["mainnet", "testnet"].includes(NETWORK)) throw new Error("Unknown network");
  const test = NETWORK === "testnet";
  const bsc = {
    chain: test ? 745745 : 56, overlap: test ? 8 : 64,
    urls: BSC_RPC_URL ? [BSC_RPC_URL] : test ? ["https://anvil.testnet.dusk.network"]
      : ["https://bsc-rpc.publicnode.com", "https://public-bsc.nownodes.io", "https://public-bsc-mainnet.fastnode.io", "https://bsc.api.pocket.network"],
    token: test ? "0xBCEe5c06Eda885A6471a0E87f513e7492d411B61" : "0xB2BD0749DBE21f623d9BABa856D3B0f0e1BFEc9C",
  };
  const definitions = [
    { ...bsc, name: "bsc-payouts", payout: true, contract: test ? "0xaDDF28c796715F6749A6eEb03a4B0CEFbD05B9FD" : "0xe6D0c4d8CA2C12b357A5b5470c53E86123Ab16da" },
    { ...bsc, name: "bsc-migrations", contract: test ? "0x93d6e214D07e6A548005deD9a3da589C29f830FE" : "0x32979f040fEb67a5223acB0716Fe4c7a5956488c" },
  ];
  if (!test) definitions.push({
    chain: 1, overlap: 32, name: "eth-migrations",
    urls: ETHEREUM_RPC_URL ? [ETHEREUM_RPC_URL] : ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org", "https://cloudflare-eth.com"],
    token: "0x940a2dB1B7008B6C776d4faaCa729d6d4A4AA551", contract: "0x36B8e0B938c0172c20e14cc32E7f0e51dCf1084F",
  });
  return definitions.map((s) => {
    const contract = s.contract.toLowerCase();
    const topics = s.payout ? [TRANSFER, topic(contract)] : [[TRANSFER, APPROVAL], null, topic(contract)];
    return { ...s, contract, token: s.token.toLowerCase(), topics, maxDepth: 9500, resettable: test };
  });
}

export function quantity(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid RPC quantity");
  return Number(value);
}

export function decode(s, log, lo, hi) {
  if (!log || log.removed || typeof log.address !== "string" || log.address.toLowerCase() !== s.token ||
      !word(log.transactionHash) || !word(log.blockHash) || !word(log.data) ||
      !Array.isArray(log.topics) || log.topics.length !== 3 || !log.topics.every(word)) return null;
  const [event, from, to] = log.topics.map((v) => v.toLowerCase());
  if (s.payout ? event !== TRANSFER || from !== s.topics[1] : !s.topics[0].includes(event) || to !== s.topics[2]) return null;
  const party = s.payout ? to : from;
  if (!party.startsWith("0x000000000000000000000000") || (s.payout && BigInt(log.data) === 0n)) return null;
  let block, index;
  try {
    block = quantity(log.blockNumber);
    index = quantity(log.logIndex);
  } catch { return null; }
  if (block < lo || block > hi) return null;
  return {
    hash: log.transactionHash.toLowerCase(), index, block, blockHash: log.blockHash.toLowerCase(),
    party: "0x" + party.slice(-40), amount: BigInt(log.data).toString(),
    kind: s.payout ? "payout" : event === APPROVAL ? "approval" : "migration",
  };
}

export const insert = "INSERT OR IGNORE INTO bridge_logs (chain_id,tx_hash,log_index,stream,kind,block_number,block_hash,block_time,party,contract,amount_wei,gas_wei)";
export const values = (s, r) => [s.chain, r.hash, r.index, s.name, r.kind, r.block, r.blockHash, r.time, r.party, s.contract, r.amount, r.gas ?? null];

const budgetError = (message) => Object.assign(new Error(message), { budget: true });

export async function rpc(urls, method, params, budget, timestamp = false) {
  let failure;
  for (const url of urls) {
    if (timestamp && budget && budget.times <= 0) throw failure ?? budgetError("Timestamp budget exhausted");
    if (budget && method === "eth_getTransactionReceipt" && budget.receipts <= 0) throw failure ?? budgetError("Receipt budget exhausted");
    if (budget && --budget.requests < 0) throw failure ?? budgetError("RPC budget exhausted");
    if (timestamp && budget) budget.times--;
    if (budget && method === "eth_getTransactionReceipt") budget.receipts--;
    try {
      const response = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "manual",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const body = await response.json();
      if (body.error || body.result == null) throw new Error(body.error?.message || "Missing result");
      // Prefer the working fallback for the rest of this run.
      if (url !== urls[0]) urls.unshift(...urls.splice(urls.indexOf(url), 1));
      return body.result;
    } catch (error) {
      // Keep endpoint credentials and provider messages out of public status.
      failure ??= new Error(method + " failed");
      failure.range ||= !/rate.?limit/i.test(error.message) &&
        /range|too many|limit exceeded|size exceeded|too large|HTTP 413/i.test(error.message);
    }
  }
  throw failure ?? new Error(method + " failed");
}

export async function windowLogs(s, call, lo, end, size) {
  for (;;) {
    const hi = Math.min(end, lo + size - 1);
    try {
      const logs = await call("eth_getLogs", [{ address: s.token, topics: s.topics, fromBlock: hex(lo), toBlock: hex(hi) }]);
      if (!Array.isArray(logs)) throw new Error("Invalid logs");
      const rows = logs.map((log) => decode(s, log, lo, hi)).filter(Boolean);
      return { rows: rows.sort((a, b) => a.block - b.block || a.index - b.index), hi, size };
    } catch (error) {
      if (!error.range || hi - lo < 50) throw error;
      size = Math.max(50, Math.floor((hi - lo + 1) / 2));
    }
  }
}

export async function blockAt(call, block) {
  const result = await call("eth_getBlockByNumber", [hex(block), false]);
  if (!word(result.hash) || quantity(result.number) !== block) throw new Error("Invalid block");
  const time = quantity(result.timestamp) * 1000;
  if (!Number.isSafeInteger(time)) throw new Error("Invalid block time");
  return { hash: result.hash.toLowerCase(), time };
}

async function scan(db, s, budget) {
  const key = [s.chain, s.name];
  const query = (sql, ...args) => db.prepare(sql).bind(...key, ...args);
  const call = (method, params) => rpc(s.urls, method, params, budget);
  const timestamp = (method, params) => rpc(s.urls, method, params, budget, true);
  const block = async (n, read = call) => {
    const id = s.chain + ":" + n;
    if (!budget.blocks.has(id)) budget.blocks.set(id, await blockAt(read, n));
    return budget.blocks.get(id);
  };
  let cp = await query(`SELECT c.*, b.start_time FROM checkpoints c
    LEFT JOIN scan_bounds b USING(chain_id,stream) WHERE c.chain_id=? AND c.stream=?`).first();
  let start = -1;
  try {
    if (!budget.heads.has(s.chain)) budget.heads.set(s.chain, quantity(await call("eth_blockNumber", [])));
    const head = budget.heads.get(s.chain);
    if (cp && head < cp.finalized_to) {
      // On mainnet a lagging load-balanced replica must never wipe imported history.
      if (!s.resettable) return;
      await db.batch(["bridge_logs", "gaps", "checkpoints", "scan_bounds"].map((table) =>
        query("DELETE FROM " + table + " WHERE chain_id=? AND stream=?")));
      cp = null;
    } else if (cp && cp.finalized_hash && (await block(cp.finalized_to)).hash !== cp.finalized_hash) {
      await db.batch(["bridge_logs", "gaps", "checkpoints", "scan_bounds"].map((table) =>
        query("DELETE FROM " + table + " WHERE chain_id=? AND stream=?")));
      cp = null;
    }
    let hasStart = cp?.start_time != null;
    start = cp && cp.start_block >= 0 ? cp.start_block : Math.max(0, head - 3999);
    const next = cp && cp.start_block >= 0 ? cp.finalized_to + 1 : start;
    const readOriginTime = async () => {
      const origin = await block(start);
      return origin.time === 0 && start === 0 && head >= 1 ? (await block(1)).time : origin.time;
    };
    if (next > head) {
      const since = s.payout && !hasStart && start >= head - s.maxDepth ? await readOriginTime() : null;
      // The tip can rewind exactly to the saved anchor, leaving no window.
      await db.batch([
        query("DELETE FROM bridge_logs WHERE chain_id=? AND stream=? AND block_number>?", head),
        query("INSERT INTO scan_bounds VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET head=excluded.head,start_time=coalesce(start_time,excluded.start_time)", head, since),
        db.prepare("UPDATE checkpoints SET scanned_to=?,updated_at=?,last_error=NULL WHERE chain_id=? AND stream=?").bind(head, Date.now(), ...key),
      ]);
      return;
    }
    let lo = Math.max(next, head - s.maxDepth + 1);
    let since = s.payout && !hasStart && (lo === start || start >= head - s.maxDepth) ? await readOriginTime() : null;
    let size = 4000;
    for (let count = 0; count < 2 && lo <= head; count++) {
      const window = await windowLogs(s, call, lo, head, size);
      size = window.size;
      let hi = window.hi;
      const writes = [];
      for (const row of window.rows) {
        const id = s.chain + ":" + row.block;
        if (!budget.blocks.has(id) && budget.times <= 0) {
          hi = row.block - 1;
          break;
        }
        const canonical = await block(row.block, timestamp);
        if (row.blockHash !== canonical.hash) throw new Error("Chain changed during scan");
        row.time = canonical.time;
        if (!s.payout) {
          const gasKey = s.chain + ":" + row.hash;
          if (!budget.gas.has(gasKey) && budget.receipts > 0) {
            const receipt = await call("eth_getTransactionReceipt", [row.hash]);
            if (receipt.blockHash?.toLowerCase() !== row.blockHash || receipt.transactionHash?.toLowerCase() !== row.hash)
              throw new Error("Receipt changed during scan");
            if (receipt.gasUsed && receipt.effectiveGasPrice)
              budget.gas.set(gasKey, String(BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)));
          }
          row.gas = budget.gas.get(gasKey);
        }
        writes.push(db.prepare(insert + " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").bind(...values(s, row)));
      }
      if (hi < lo) throw budgetError("Timestamp budget exhausted");
      // Only the live tip needs replay. Behind the tip even a short prefix
      // must advance, otherwise a dense run of blocks can starve forever.
      const finalized = Math.max(next - 1, Math.min(hi, head - s.overlap));
      const hash = finalized >= 0 ? (await block(finalized)).hash : null;
      const now = Date.now();
      if (!count && next < lo) writes.push(query("INSERT OR IGNORE INTO gaps VALUES (?,?,?,?,?)", next, lo - 1, now));
      await db.batch([
        // Drop the previous tentative tail too if the head moved backwards
        // or this run could only resolve a shorter prefix.
        query("DELETE FROM bridge_logs WHERE chain_id=? AND stream=? AND block_number BETWEEN ? AND ?", count ? lo : next, Math.max(hi, cp?.scanned_to ?? -1)),
        ...writes,
        query("INSERT INTO scan_bounds VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET head=excluded.head,start_time=coalesce(start_time,excluded.start_time)", head, since),
        query("INSERT OR REPLACE INTO checkpoints VALUES (?,?,?,?,?,?,?,NULL)", start, hi, finalized, hash, now),
      ]);
      if (since != null) {
        hasStart = true;
        since = null;
      }
      if (hi !== window.hi) break;
      lo = hi + 1;
    }
  } catch (error) {
    // Shared budget exhaustion defers this stream to the next rotated tick without poisoning status.
    if (error?.budget) return;
    const message = /^eth_\w+ failed$/.test(error?.message) ? error.message : "Bridge scan failed";
    await query("INSERT INTO checkpoints VALUES (?,?,?,?,?,NULL,0,?) ON CONFLICT DO UPDATE SET last_error=excluded.last_error",
      start, start - 1, start - 1, message).run();
  }
}

export async function syncBridgeIndex(env) {
  if (!env?.BRIDGE_DB) return;
  const budget = { requests: 48, times: 8, receipts: 8, heads: new Map(), blocks: new Map(), gas: new Map() };
  const list = streams(env);
  // Rotate priority when multiple streams are busy.
  const first = Math.floor(Date.now() / 600000) % list.length;
  for (const s of [...list.slice(first), ...list.slice(0, first)]) await scan(env.BRIDGE_DB, s, budget);
}
