// The protocol checks the route, balances, fees and gas limits. The page adds
// wallet display fields and explains refusals in the same units as the review.
import { HYPERLANE_GAS, HyperlaneError, evmRecipient } from "@dusk-network/protocols/hyperlane";

import { formatDusk, formatToken, formatUnitsGrouped } from "./format.js";
import { gasCoin, networkName } from "./names.js";

export const NOT_CARRIED = "Enter an amount above 0 that one transfer can carry.";
export const NOTHING_TO_CLAIM = "Nothing is waiting for this account on this route.";
export const NOT_AN_EVM_RECIPIENT = "Only a 20-byte EVM address can receive on the EVM side.";
export const ROUTE_NOT_AS_BOOKED = "This route on Dusk doesn't send where this page expects, so nothing was sent.";
export const MAILBOX_FULL = "The bridge's Mailbox on Dusk takes no new transfers right now, so nothing was sent.";
export const feeChanged = (fee) => `Bridge fee is now ${fee}`;

export function inWords(error, { cfg, token, account, signer }, step) {
  if (!(error instanceof HyperlaneError)) return error;
  const { code, fee, held, needed } = error;
  switch (code) {
    case "fee-changed": {
      const shown = step === "inbound" ? `${formatUnitsGrouped(fee, 18)} ${gasCoin(cfg, cfg.hyperlane.network)}` : formatDusk(fee);
      return Object.assign(new Error(feeChanged(shown)), { code: "FEE_CHANGED", fee });
    }
    case "mailbox-full": return new Error(MAILBOX_FULL);
    case "native": return new Error("DUSK needs no approval.");
    case "not-an-account": return new Error("That isn't a Dusk account.");
    case "not-approved": return new Error(`The route may take ${formatToken(held, token)} of yours, less than this transfer. Approve it first.`);
    case "not-carried": return new Error(NOT_CARRIED);
    case "not-enough":
      if (step === "claim" && account === signer)
        return new Error(`Your account has ${formatDusk(held)}, and the claim's fee can be up to ${formatDusk(needed)}. Another Dusk account can claim it for you.`);
      return new Error(`It needs ${formatDusk(needed)}, with its fees, and you have ${formatDusk(held)}. Nothing was sent.`);
    case "not-evm-recipient": return new Error(NOT_AN_EVM_RECIPIENT);
    case "not-held": return new Error(`You have ${formatToken(held, token)}, less than this transfer. Nothing was sent.`);
    case "nothing-to-claim": return new Error(NOTHING_TO_CLAIM);
    case "other-token-fee": return new Error("The bridge would also charge another token, which this page can't show, so nothing was sent.");
    case "over-gas-ceiling": {
      const what = step === "approval" && cfg.gasLimitUpper >= HYPERLANE_GAS.approve.limit ? "transfer" : step;
      return new Error(`This ${what} needs more gas than the wallet allows, so it wasn't sent.`);
    }
    case "paused": return new Error(step === "inbound"
      ? `${token.symbol} is paused on Dusk, so it couldn't be paid out there. Nothing was sent.`
      : `${token.symbol} is paused on Dusk, so nothing was sent.`);
    case "route-not-as-booked": return new Error(ROUTE_NOT_AS_BOOKED);
    case "token-fee": return new Error(`The bridge would also take ${formatToken(fee, token)} as a fee, which this page can't show yet, so nothing was sent.`);
    default: return error;
  }
}

async function duskRequest(step, options, build) {
  const { amount, cfg, gasPrice, node, recipient, token } = options;
  try {
    const { deposit, gasLimit, gasPrice: price, ...call } = await build({
      ...options,
      gasLimitUpper: cfg?.gasLimitUpper,
      gasPrice: gasPrice ?? await node.gasPrice(),
    });
    const gas = { limit: String(gasLimit), price: String(price) };
    if (step === "transfer") {
      const display = { label: `Bridge ${formatToken(amount, token)} to ${networkName(cfg, cfg.hyperlane.network)}`, recipient: evmRecipient(recipient) };
      return { ...call, depositLux: deposit, display, gas };
    }
    const label = step === "approval" ? `Let the bridge take ${formatToken(amount, token)}` : `Claim ${formatToken(call.pending, token)} from the bridge`;
    return { ...call, display: { label }, gas };
  } catch (error) {
    throw inWords(error, options, step);
  }
}

export const transferRemoteRequest = (options) => duskRequest("transfer", options, options.reads.transferRequest);
export const approveRequest = (options) => duskRequest("approval", options, options.reads.approveRequest);
export const claimRequest = (options) => duskRequest("claim", options, options.reads.claimRequest);
