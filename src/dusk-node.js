// Chain state comes from the deployment's Dusk node, independently of the wallet.
import { createDuskNode as createNode } from "@dusk-network/dusk-node";
import { GAS_PRICE_MINIMUM, defaultGasPrice, isFault, parseTxHash } from "@dusk-network/primitives";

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

export function createDuskNode({ url, fetch = globalThis.fetch }) {
  const node = createNode({ fetch, timeoutMs: 60_000, url });

  // Quote the same price as Dusk Wallet, including its fallback on a failed read.
  async function networkGas() {
    try {
      const summary = await node.feeSummary({ timeoutMs: 10_000 }).catch((error) => {
        // A legacy proxy's 501 without CORS headers looks like a network failure.
        if (isFault(error, "unreachable") && error.cause instanceof TypeError) return null;
        throw error;
      });
      if (summary !== null) {
        const { busy, price } = defaultGasPrice({ summary });
        return { busy, price };
      }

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
