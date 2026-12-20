import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { blockAt, decode, insert, quantity, rpc, streams, values, windowLogs } from "../deploy/indexer.js";

export const sql = (value) => value == null ? "NULL" : typeof value === "number" ? String(value) : "'" + value.replaceAll("'", "''") + "'";

export async function explorerRows(s, lo, hi, get) {
  const rows = [];
  async function range(topic0, from, to, page = 1) {
    const params = {
      module: "logs", action: "getLogs", chainid: s.chain, address: s.token, topic0,
      ...(s.payout ? { topic1: s.topics[1], topic0_1_opr: "and" } : { topic2: s.topics[2], topic0_2_opr: "and" }),
      fromBlock: from, toBlock: to, page, offset: 1000,
    };
    const { status, message, result } = await get(params);
    if (status === "0" && /no (records|logs) found/i.test(message) && Array.isArray(result) && !result.length) return;
    if (status !== "1" || !Array.isArray(result)) throw new Error("Etherscan logs unavailable. Check plan, chain and rate limit.");
    if (result.length >= 1000 && from < to) {
      const mid = Math.floor(from + (to - from) / 2);
      await range(topic0, from, mid);
      await range(topic0, mid + 1, to);
      return;
    }
    for (const log of result) {
      // Etherscan represents zero logIndex as bare 0x.
      const row = decode(s, log.logIndex === "0x" ? { ...log, logIndex: "0x0" } : log, from, to);
      if (!row) {
        if (log.removed || (s.payout && /^0x0{64}$/.test(log.data))) continue;
        throw new Error("Invalid explorer log");
      }
      row.time = quantity(log.timeStamp) * 1000;
      if (!Number.isSafeInteger(row.time)) throw new Error("Invalid explorer time");
      if (!s.payout && log.gasUsed && log.gasPrice) row.gas = String(BigInt(log.gasUsed) * BigInt(log.gasPrice));
      rows.push(row);
    }
    if (result.length >= 1000) await range(topic0, from, to, page + 1);
  }
  for (const topic of s.payout ? [s.topics[0]] : s.topics[0]) await range(topic, lo, hi);
  return rows;
}

async function startTimeOf(call, lo, hi) {
  const origin = await blockAt(call, lo);
  return origin.time === 0 && lo === 0 && hi >= 1 ? (await blockAt(call, 1)).time : origin.time;
}

async function rpcRows(s, lo, hi) {
  const call = (method, params) => rpc(s.urls, method, params);
  if (quantity(await call("eth_chainId", [])) !== s.chain) throw new Error("Wrong RPC chain");
  const startTime = await startTimeOf(call, lo, hi);
  const end = await blockAt(call, hi);
  const rows = [];
  let size = 4000;
  while (lo <= hi) {
    const window = await windowLogs(s, call, lo, hi, size);
    let at;
    for (const row of window.rows) {
      if (at?.hash !== row.blockHash) at = await blockAt(call, row.block);
      if (at.hash !== row.blockHash) throw new Error("Chain changed during backfill");
      row.time = at.time;
      rows.push(row);
    }
    size = window.size;
    lo = window.hi + 1;
  }
  if ((await blockAt(call, hi)).hash !== end.hash) throw new Error("Chain changed during backfill");
  return { rows, hash: end.hash, startTime };
}

export function statements(s, lo, hi, rows, hash = null, startTime = null) {
  rows.sort((a,b) => a.block-b.block || a.index-b.index || a.hash.localeCompare(b.hash));
  const lines = rows.map((row) => insert + " VALUES (" + values(s, row).map(sql).join(",") + ");");
  // Only extend contiguous coverage. An import must never move a live
  // checkpoint backwards or make stale history appear fresh.
  lines.push(`INSERT INTO checkpoints (chain_id,stream,start_block,scanned_to,finalized_to,finalized_hash,updated_at)
VALUES (${s.chain},${sql(s.name)},${lo},${hi},${hi},${sql(hash)},0)
ON CONFLICT(chain_id,stream) DO UPDATE SET
  start_block=min(start_block,excluded.start_block),
  finalized_hash=CASE WHEN excluded.finalized_to>finalized_to THEN excluded.finalized_hash ELSE finalized_hash END,
  finalized_to=max(finalized_to,excluded.finalized_to),
  scanned_to=max(scanned_to,excluded.scanned_to)
WHERE excluded.start_block<=scanned_to+1 AND excluded.scanned_to>=start_block-1;`);
  lines.push(`INSERT INTO scan_bounds (chain_id,stream,head,start_time)
SELECT chain_id,stream,scanned_to,${sql(startTime)} FROM checkpoints
WHERE chain_id=${s.chain} AND stream=${sql(s.name)} AND start_block<=${lo} AND scanned_to>=${hi}
ON CONFLICT(chain_id,stream) DO UPDATE SET
  head=max(head,excluded.head),
  start_time=CASE WHEN excluded.start_time IS NOT NULL AND (start_time IS NULL OR excluded.start_time<start_time) THEN excluded.start_time ELSE start_time END;`);
  return lines.join("\n") + "\n";
}

export async function backfill(args, env = process.env) {
  const options = Object.fromEntries(["source","network","stream","from-block","to-block","rpc","out"].map((key) => [key, { type: "string" }]));
  const { values: flags } = parseArgs({ args, options });
  const { network, stream = "all", source, out } = flags;
  const [lo, hi] = ["from-block", "to-block"].map((key) => /^\d+$/.test(flags[key]) ? Number(flags[key]) : NaN);
  const list = streams({ ...env, NETWORK: network }).filter((s) => stream === "all" || s.name === stream);
  if (!list.length || !out || !["etherscan-v2","rpc"].includes(source) || !Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo > hi)
    throw new Error("Expected --source etherscan-v2|rpc --network mainnet|testnet --stream <name|all> --from-block N --to-block N --out file.sql");
  if (source === "etherscan-v2" && (!env.ETHERSCAN_API_KEY || network !== "mainnet")) throw new Error("Etherscan requires mainnet and ETHERSCAN_API_KEY");
  const get = async (params) => {
    await sleep(550);
    const query = new URLSearchParams({ ...params, apikey: env.ETHERSCAN_API_KEY });
    const res = await fetch("https://api.etherscan.io/v2/api?" + query, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error("Explorer HTTP " + res.status);
    return res.json();
  };
  let output = "";
  for (const s of list) {
    if (flags.rpc) s.urls = [flags.rpc];
    const readBlock = async (method, [tag]) => (await get({ chainid: s.chain, module: "proxy", action: method, tag, boolean: "false" })).result;
    const { rows, hash, startTime } = source === "rpc" ? await rpcRows(s, lo, hi) : {
      startTime: await startTimeOf(readBlock, lo, hi),
      hash: (await blockAt(readBlock, hi)).hash,
      rows: await explorerRows(s, lo, hi, get),
    };
    output += statements(s, lo, hi, rows, hash, startTime);
  }
  await writeFile(out, output);
}

if (import.meta.main) await backfill(process.argv.slice(2));
