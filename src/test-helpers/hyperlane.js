// Feed the real request builders replies from both chains. The state may
// change between opening a review and confirming it.
import { encodeU32, encodeU64 } from "@dusk-network/contracts/codecs";
import { fromHex } from "@dusk-network/primitives";
import { HYPERLANE_EVM_ABI, isNative } from "@dusk-network/protocols/hyperlane";
import { decodeFunctionData, encodeFunctionResult, numberToHex, pad, zeroAddress } from "viem";

import { createHyperlaneReads } from "../hyperlane-reads.js";

export function hyperlaneChain(cfg, state = {}) {
  const { tokens } = cfg.hyperlane;
  const calls = [];
  const node = {
    account: async () => ({ balance: state.balance ?? 10n ** 13n }),
    gasPrice: async () => 3n,
    async readContract(id, fn, args) {
      calls.push({ fn, args });
      const token = tokens.find((each) => each.route === id || each.token === id);
      switch (fn) {
        case "enrolled_router": return fromHex(pad(token.evmToken).slice(2));
        case "state_version": return encodeU32(isNative(token) ? 5 : 7);
        case "wrapped_token": return fromHex(token.token);
        case "quote_transfer_remote": return encodeU64(state.fee ?? 1_000_000n);
        case "fee_credit": return encodeU64(0);
        case "memory_bytes": return encodeU64(state.mailbox ? 3n * 1024n ** 3n : 393_216n);
        case "allowance": return encodeU64(state.allowance ?? 10n ** 12n);
        case "balance_of": return encodeU64(state.held ?? 10n ** 12n);
        case "paused": return Uint8Array.of(state.paused ? 1 : 0);
        case "is_registered": return Uint8Array.of(0);
        case "pending_balance": return encodeU64(state.pending ?? 0n);
        default: throw new Error(fn);
      }
    },
  };
  const provider = {
    async request({ method, params }) {
      if (method === "eth_getBalance") return numberToHex(10n ** 18n);
      if (method === "eth_gasPrice") return "0x1";
      if (method === "eth_estimateGas") return numberToHex(150_000n);
      if (method !== "eth_call") throw new Error(method);
      const [{ data, to }] = params;
      const token = tokens.find((each) => each.evmToken === to);
      const { functionName, args } = decodeFunctionData({ abi: HYPERLANE_EVM_ABI, data });
      const result = (value) => encodeFunctionResult({ abi: HYPERLANE_EVM_ABI, functionName, result: value });
      switch (functionName) {
        case "routers": return result(state.route ? pad("0x00") : `0x${token.route}`);
        case "balanceOf": return result(10n ** 12n);
        case "quoteGasPayment": return result(state.native ?? 7n);
        case "quoteTransferRemote": return result([
          { amount: state.native ?? 7n, token: zeroAddress },
          { amount: args[2] + (state.tokenFee ?? 0n), token: to },
        ]);
        case "transferRemote":
          calls.push({ fn: functionName, ...params[0] });
          return result(pad("0x01"));
        default: throw new Error(functionName);
      }
    },
  };
  const wallet = () => ({ chainId: cfg.hyperlane.chain.id, provider });
  const reads = createHyperlaneReads({ cfg, node, rpc: async () => { throw new Error("Unexpected RPC fallback"); }, wallet });
  return { calls, node, reads };
}
