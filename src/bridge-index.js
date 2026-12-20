import { formatEvmAddress } from "@dusk-network/primitives";
import { serviceTransferOf } from "@dusk-network/protocols/bridge";
import { DETAILS_BATCH, fetchTxDetails, parseHistoryEntry } from "@dusk-network/protocols/history";
import { WEI_PER_LUX } from "./format.js";

const CLOCK_SLACK_MS = 120_000;
const SERVICE_HORIZON_MS = 12 * 3_600_000;
const STALE_MS = 7_200_000;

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
    async history(address, filter = {}) {
      const normalized = address.toLowerCase();
      const events = [];
      let cursor;
      do {
        const query = new URLSearchParams({ address: normalized, limit: "200", ...filter, ...cursor });
        const page = await read("history?" + query);
        if (!Array.isArray(page?.events) || page.address !== normalized) return null;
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
  if (!stream || (stream.contract && stream.contract !== service.payoutAddress.toLowerCase()) || stream.chainId !== chain.chainId || !(stream.scannedTo > 0) ||
      stream.lastError || stream.caughtUp === false || !(now >= stream.updatedAt && now - stream.updatedAt <= STALE_MS)) return null;
  const rawLast = stream.lastPayout;
  if (rawLast && (!/^\d+$/.test(rawLast.amountWei) || !Number.isSafeInteger(rawLast.at) || !Number.isSafeInteger(rawLast.block))) return null;
  let last = rawLast;
  let readSince = typeof stream.readSince === "number" ? stream.readSince : null;
  if (stream.gapCount > 0) {
    const payoutAfterGap = last && Number.isSafeInteger(stream.latestGapTo) && last.block > stream.latestGapTo;
    if (!payoutAfterGap) {
      if (!Number.isSafeInteger(stream.latestGapAt) || now < stream.latestGapAt || now - stream.latestGapAt <= STALE_MS) return null;
      // The gap is older than PublicNode's horizon; rely only on the gap-free tail since then.
      last = null;
      readSince = Math.max(readSince ?? 0, stream.latestGapAt);
    }
  }
  const lastPayout = last && { amount: BigInt(last.amountWei) / WEI_PER_LUX, at: last.at, hash: last.hash, block: last.block };
  const [gas, deposit] = await Promise.all([
    rpc("bsc", "eth_getBalance", [service.payoutAddress, "latest"]).then((wei) => ({ coin: chain.currency.symbol, wei: BigInt(wei) })).catch(() => null),
    newestDeposit(archive, service).catch(() => null),
  ]);
  const waitingSince = deposit !== null && deposit > (last?.at ?? 0) ? deposit : null;
  const typical = service.delaySeconds * 1000;
  // A deposit after the last scan cannot tell us a payout was missed.
  const late = waitingSince !== null && (last || (readSince !== null && readSince <= deposit)) && stream.updatedAt - deposit > (2 * typical || 86400000);
  const recent = last && now - last.at <= Math.max(604800000, 4 * typical);
  return {
    route: "dusk-to-bsc", running: true, gas, lastPayout, readSince, waitingSince, canPay: null, limit: "mints",
    paying: late ? "late" : recent ? "yes" : last || readSince !== null ? "quiet" : "unknown",
  };
}

/**
 * Resolve a confirmed Dusk -> BSC transfer from the D1 payout index when
 * coverage is continuous across the matching horizon, preserving FIFO order
 * among equal-amount transfers to the same EVM recipient.
 */
export async function indexedServicePayout({ archive, cfg, entry, index, netLux, notBefore, recipient, sourceAt, taken }) {
  const chain = cfg.evmNetworks?.bsc;
  const service = cfg.service;
  if (!index || !archive || service?.network !== "bsc" || !service.payoutAddress || !chain?.chainId || !sourceAt || !(netLux > 0n)) return null;
  const stream = (await index.status())?.streams?.["bsc-payouts"];
  if (!stream || (stream.contract && stream.contract !== service.payoutAddress.toLowerCase()) ||
      stream.chainId !== chain.chainId || !(stream.scannedTo > 0) || !Number.isSafeInteger(stream.finalizedTo) || stream.lastError) return null;
  const coveredSince = stream.complete ? 0
    : stream.gapCount === 0 && typeof stream.readSince === "number" ? stream.readSince
    : stream.gapCount > 0 && Number.isSafeInteger(stream.latestGapAt) ? Math.max(stream.readSince ?? 0, stream.latestGapAt)
    : null;
  if (coveredSince === null) return null;
  const horizon = Math.max(SERVICE_HORIZON_MS, 4 * (service.delaySeconds ?? 0) * 1000);
  if (!stream.complete && sourceAt < coveredSince + horizon) return null;

  const to = recipient.toLowerCase();
  const contract = service.payoutAddress.toLowerCase();
  const netWei = (netLux * WEI_PER_LUX).toString();
  const minBlock = notBefore == null ? null : Number(notBefore);
  const events = await index.history(to, { chain: String(chain.chainId), kind: "payout" });
  if (!events?.length) return null;
  const payouts = events
    .filter((e) => e?.stream === "bsc-payouts" && e.kind === "payout" && e.chainId === chain.chainId &&
      e.contract === contract && e.party === to && e.amountWei === netWei &&
      /^0x[0-9a-f]{64}$/.test(e.hash) && Number.isSafeInteger(e.at) && Number.isSafeInteger(e.block) &&
      e.block <= stream.finalizedTo && e.at >= coveredSince)
    .sort((a, b) => a.at - b.at || a.block - b.block || (a.logIndex ?? 0) - (b.logIndex ?? 0));
  if (!payouts.some((p) => p.at >= sourceAt - CLOCK_SLACK_MS && !taken.has(p.hash) && (minBlock === null || p.block >= minBlock))) return null;

  const selfHash = String(entry.hash).toLowerCase();
  const memos = [...new Set([formatEvmAddress(recipient), to])];
  const data = await archive.query(`query { ${memos.map((memo, i) => `m${i}: transactionsByMemo(memo: ${JSON.stringify(memo)}) { json }`).join(" ")} }`);
  const found = memos.flatMap((_, i) => (Array.isArray(data?.[`m${i}`]?.json) ? data[`m${i}`].json : []));
  const peers = new Map([[selfHash, { hash: selfHash, at: sourceAt }]]);
  for (const raw of found) {
    const sender = raw?.events?.find((event) => event?.topic === "moonlight" && typeof event.data?.sender === "string")?.data.sender;
    const facts = sender ? serviceTransferOf(parseHistoryEntry(sender, raw), cfg.network) : null;
    if (!facts || facts.route !== "dusk-to-bsc" || facts.to?.toLowerCase() !== to || facts.sent - service.feeLux !== netLux) continue;
    const hash = facts.hash.toLowerCase();
    if (!peers.has(hash)) peers.set(hash, { hash, at: null });
  }
  const undated = [...peers.values()].filter((p) => p.at === null).map((p) => p.hash);
  for (let i = 0; i < undated.length; i += DETAILS_BATCH) {
    const chunk = undated.slice(i, i + DETAILS_BATCH);
    const details = await fetchTxDetails(archive, chunk);
    for (const hash of chunk) {
      const tx = details.get(hash);
      if (tx?.success === false) { peers.delete(hash); continue; }
      if (typeof tx?.timestamp !== "number") return null;
      peers.get(hash).at = tx.timestamp;
    }
  }
  if (!stream.complete && [...peers.values()].some((t) => t.at < coveredSince && t.at >= coveredSince - horizon)) return null;
  const queue = [...peers.values()]
    .filter((t) => t.at >= coveredSince && t.at <= sourceAt + CLOCK_SLACK_MS)
    .sort((a, b) => a.at - b.at || a.hash.localeCompare(b.hash));
  const assigned = new Set();
  for (const item of queue) {
    const credit = payouts.find((p) => !assigned.has(p.hash) && p.at >= item.at - CLOCK_SLACK_MS &&
      (item.hash !== selfHash || (!taken.has(p.hash) && (minBlock === null || p.block >= minBlock))));
    if (credit) assigned.add(credit.hash);
    if (item.hash === selfHash) return credit ? { amount: netLux, at: credit.at, hash: credit.hash } : null;
  }
  return null;
}
