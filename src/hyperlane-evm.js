import { isAccount } from "@dusk-network/primitives";
import { HyperlaneError, carries, isNative } from "@dusk-network/protocols/hyperlane";

import { ensureEvmChain, getEvmClients, reviewedEvmAccount } from "./evm-wallet.js";
import { NOT_CARRIED, inWords } from "./hyperlane-requests.js";

/** Quote the review without simulating a transaction before the wallet switches chain. */
export async function inboundCharge(reads, token, { amount, recipientHash }) {
  try {
    const [, paused, charge] = await Promise.all([
      reads.checkRoute(token),
      isNative(token) ? false : reads.paused(token),
      reads.transferCharge(token, { amount, recipient: recipientHash }),
    ]);
    if (paused) throw new HyperlaneError("paused");
    return charge;
  } catch (error) {
    throw inWords(error, { token }, "inbound");
  }
}

/** Recheck the fee and simulate through the same transport, then send those exact bytes. */
export async function sendToDusk(cfg, { account, amount, beforeSend = () => {}, reads, recipient, reviewedFee = null, token }) {
  if (!carries(amount)) throw new Error(NOT_CARRIED);
  if (!isAccount(recipient)) throw new Error("That isn't a Dusk account.");
  const network = cfg.evmNetworks[cfg.hyperlane.network];
  await ensureEvmChain(network);
  const { walletClient } = getEvmClients(network);
  let request;
  try {
    request = await reads.inboundRequest({ amount, from: account, recipient, reviewedFee, token });
  } catch (error) {
    throw inWords(error, { cfg, token }, "inbound");
  }
  const from = await reviewedEvmAccount(account);
  beforeSend({ account: from });
  return walletClient.sendTransaction({ account: from, data: request.data, to: request.to, value: request.value });
}
