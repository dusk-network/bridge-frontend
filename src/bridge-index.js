import { fetchTxDetails, parseHistoryEntry } from "@dusk-network/protocols/history";
import { WEI_PER_LUX } from "./format.js";

export function bridgeIndex(profile, request = globalThis.fetch) {
  async function read(path) {
    try {
      const response = await request("/api/bridge/" + path, { signal: AbortSignal.timeout(2500) });
      if (response.ok) {
        const data = await response.json();
        if (data?.network === profile) return data;
      }
    } catch {}
    return null;
  }
  return {
    status: () => read("status"),
    async history(address) {
      const events = [];
      let cursor;
      do {
        const query = new URLSearchParams({ address, limit: 200, ...cursor });
        const page = await read("history?" + query);
        if (!Array.isArray(page?.events) || page.address !== address.toLowerCase()) return null;
        events.push(...page.events);
        if (page.nextCursor && (!page.events.length || JSON.stringify(cursor) === JSON.stringify(page.nextCursor))) return null;
        cursor = page.nextCursor;
      } while (cursor);
      return events;
    },
  };
}

// The archive returns oldest first. Narrow a full page until we know
// we've seen the latest transfer, or leave waitingSince unknown.
async function newestDeposit(archive, service) {
  const pair = await archive.query("query { pair: lastBlockPair { json } }");
  const height = Number(pair.pair.json.last_finalized_block[0]);
  if (!Number.isSafeInteger(height) || height < 0) return null;
  for (const width of [259200, 8640, 360, 30]) {
    const data = await archive.query(`query { w: moonlightHistory(receiver: ${JSON.stringify(service.account)}, fromBlock: ${Math.max(0, height-width)}, maxCount: 50) { json } }`);
    if (data.w.json.length >= 50) continue;
    const entries = data.w.json.map((raw) => parseHistoryEntry(service.account, raw)).reverse()
      .filter((e) => e?.kind === "transfer" && e.direction === "in" && e.value > service.feeLux && !e.memoBinary && /^0x[0-9a-f]{40}$/i.test(e.memo)).slice(0, 5);
    if (!entries.length) return null;
    const details = await fetchTxDetails(archive, entries.map((e) => e.hash));
    for (const entry of entries) {
      const tx = details.get(entry.hash);
      if (tx?.success !== false) return tx?.timestamp ?? null;
    }
    return null;
  }
  return null;
}

export async function indexedStatus({ index, cfg, archive, rpc }, now = Date.now()) {
  const stream = (await index.status())?.streams?.["bsc-payouts"];
  const chain = cfg.evmNetworks.bsc;
  const service = cfg.service;
  if (!stream || (stream.contract && stream.contract !== service.payoutAddress.toLowerCase()) || stream.chainId !== chain.chainId || !(stream.scannedTo > 0) || stream.gapCount !== 0 ||
      stream.lastError || stream.caughtUp === false || !(now >= stream.updatedAt && now - stream.updatedAt <= 7200000)) return null;
  const last = stream.lastPayout;
  if (last && (!/^\d+$/.test(last.amountWei) || !Number.isSafeInteger(last.at))) return null;
  const lastPayout = last && { amount: BigInt(last.amountWei) / WEI_PER_LUX, at: last.at, hash: last.hash, block: last.block };
  const [gas, deposit] = await Promise.all([
    rpc("bsc", "eth_getBalance", [service.payoutAddress, "latest"]).then((wei) => ({ coin: chain.currency.symbol, wei: BigInt(wei) })).catch(() => null),
    newestDeposit(archive, service).catch(() => null),
  ]);
  const readSince = stream.readSince ?? null;
  const waitingSince = deposit > (last?.at ?? 0) ? deposit : null;
  const typical = service.delaySeconds * 1000;
  // A deposit after the last scan cannot tell us a payout was missed.
  const late = waitingSince && (last || (readSince && readSince <= deposit)) && stream.updatedAt - deposit > (2 * typical || 86400000);
  const recent = last && now - last.at <= Math.max(604800000, 4 * typical);
  return {
    route: "dusk-to-bsc", running: true, gas, lastPayout, readSince, waitingSince, canPay: null, limit: "mints",
    paying: late ? "late" : recent ? "yes" : last || readSince ? "quiet" : "unknown",
  };
}
