// Chain state comes from the deployment's Dusk node, independently of the wallet.
import { createDuskNode as createNode } from "@dusk-network/dusk-node";
import { GAS_PRICE_CEILING_TIMES, GAS_PRICE_MINIMUM, U64_MAX, defaultGasPrice, parseJsonExact, parseTxHash } from "@dusk-network/primitives";

/**
 * A Dusk transaction this page sent, once it's confirmed, as the step after
 * it needs: its record from the `node`. One that failed throws, marked
 * FAILED_ON_DUSK; one not confirmed after `tries` checks `wait` ms apart
 * throws saying so, and to check the wallet before reviewing again.
 */
export async function confirmedOnDusk(node, hash, what, { tries = 30, wait = 3_000 } = {}) {
  for (let tried = 0; tried < tries; tried += 1) {
    const tx = await node.transaction(hash).catch(() => null);
    if (tx?.error) throw Object.assign(new Error(`The ${what} failed on Dusk: ${tx.error}`), { code: "FAILED_ON_DUSK" });
    if (tx) return tx;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  throw new Error(`The ${what} isn't confirmed yet. Check Dusk Wallet's activity, then review again.`);
}

// Until dusk-node and primitives publish feeSummary() and defaultGasPrice({ summary }).
function feeSummaryStats(text) {
  // The published exact parser quotes large bare integers. Check original JSON
  // types as well so those cannot stand in for quoted u64/u128 fields.
  const s = JSON.parse(text);
  const exact = parseJsonExact(text, { numbersAsText: true, strictKeys: true });
  const count = (n, token) => Number.isSafeInteger(n) && n >= 0 && String(n) === token;
  const decimal = (n, max = U64_MAX) => typeof n === "string" && /^(?:0|[1-9]\d{0,38})$/.test(n) && BigInt(n) <= max;
  const limits = s?.limits;
  const prices = s?.gas_price;
  if (
    s?.version !== 1 || exact.version !== "1" ||
    !decimal(s.tip_height) || !decimal(s.admission_height) ||
    !count(s.eligible_count, exact.eligible_count) || !count(s.queued_count, exact.queued_count) ||
    !decimal(s.eligible_gas, (1n << 128n) - 1n) || !count(s.eligible_bytes, exact.eligible_bytes) ||
    !decimal(limits?.min_gas_price) || !decimal(limits.block_gas) || limits.block_gas === "0" ||
    !count(limits.block_transactions, exact.limits.block_transactions) || !count(limits.block_bytes, exact.limits.block_bytes) ||
    limits.block_transactions === 0 || limits.block_bytes === 0 ||
    (prices !== null && !["min", "median", "p50", "p75", "p90", "max", "average"].every((key) => decimal(prices?.[key])))
  ) throw new Error("Invalid fee summary");

  const fits = s.eligible_count < limits.block_transactions &&
    BigInt(s.eligible_gas) < BigInt(limits.block_gas) && s.eligible_bytes < limits.block_bytes;
  return { fits, median: prices?.median ?? null, minimum: limits.min_gas_price };
}

export function createDuskNode({ url, fetch = globalThis.fetch }) {
  const node = createNode({ fetch, timeoutMs: 60_000, url });

  // Quote the same price as Dusk Wallet, including its fallback on a failed read.
  async function networkGas() {
    try {
      const signal = AbortSignal.timeout(10_000);
      let response;
      try {
        response = await fetch(`${node.url}/on/node/fee-summary`, { method: "POST", signal });
      } catch (error) {
        // A legacy proxy's 501 without CORS headers looks like a network failure.
        if (error?.name !== "TypeError" || signal.aborted) throw error;
      }
      if (response?.ok) {
        const { fits, median, minimum } = feeSummaryStats(await response.text());
        // The published helper raises a ceiling below its minimum. Bound the node first.
        const ceiling = GAS_PRICE_MINIMUM * GAS_PRICE_CEILING_TIMES;
        if (BigInt(minimum) > ceiling) return { busy: true, price: ceiling };
        const { busy, price } = defaultGasPrice({ ceiling, minimum, median: fits ? null : median });
        return { busy, price };
      }
      await response?.body?.cancel();
      if (response && ![404, 405, 501].includes(response.status)) return { busy: false, price: GAS_PRICE_MINIMUM };

      const { mempoolTxs } = await node.query("query { mempoolTxs { gasPrice gasLimit } }");
      const { busy, price } = defaultGasPrice({ mempool: mempoolTxs });
      return { busy, price };
    } catch {
      return { busy: false, price: GAS_PRICE_MINIMUM };
    }
  }

  // The node batches concurrent lookups. Keep only finalized results across refreshes.
  const final = new Map();
  async function transaction(hash) {
    const id = parseTxHash(hash);
    if (final.has(id)) return final.get(id);
    const tx = await node.transaction(hash);
    if (tx?.isFinal) final.set(tx.hash, tx);
    return tx;
  }

  return Object.freeze({
    account: node.account,
    accountBalance: async (account) => (await node.account(account)).balance,
    gasPrice: async () => (await networkGas()).price,
    latestBlock: node.latestBlock,
    networkGas,
    query: node.query,
    readContract: node.readContract,
    transaction,
    url: node.url,
  });
}
