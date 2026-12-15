import { createHyperlane } from "@dusk-network/protocols/hyperlane";

/**
 * Whether a wallet's error means it couldn't answer a read, so the RPC is
 * asked: a method or parameters it doesn't take, or a connection or node of
 * its that failed. A revert is an answer, however it's wrapped, as is a call
 * its node found the account can't pay for: the RPC, maybe a block behind,
 * isn't asked to say otherwise.
 */
function unanswered(error) {
  for (let each = error, depth = 0; each && typeof each === "object" && depth < 4; each = each.data ?? each.cause, depth += 1)
    if (each.code === 3 || /revert|insufficient funds/iu.test(String(each.message ?? ""))) return false;
  const code = error?.code;
  // No JSON-RPC code: the transport itself failed.
  if (code === undefined || code === null) return true;
  if ([-32601, -32602, 4100, 4200].includes(code)) return true;
  if ([-32603, -32005, -32002, -32000, 4900, 4901].includes(code)) return true;
  return /not supported|unsupported|method not found/iu.test(String(error?.message ?? ""));
}

// Prefer the wallet on the route's chain. A public RPC may be a block behind.
export function createHyperlaneReads({ cfg, node, rpc, wallet = () => ({}) }) {
  const { hyperlane } = cfg;
  async function evm(method, params) {
    const { chainId, provider } = wallet() ?? {};
    if (provider && chainId === hyperlane.chain.id) {
      try {
        return await provider.request({ method, params });
      } catch (error) {
        if (!unanswered(error)) throw error;
      }
    }
    return rpc(hyperlane.network, method, params);
  }

  return createHyperlane({ evm, hyperlane: cfg.network.hyperlane, node });
}
