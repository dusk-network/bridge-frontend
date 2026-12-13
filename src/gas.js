// Gas for the bridge's Dusk contract calls: each operation's limit, as every
// Dusk app sets it (@dusk-network/networks/gas), at the price Dusk Wallet
// starts from (@dusk-network/app-core/gas, `defaultGasPrice`). Only the gas
// a transaction uses is charged, but a failed one is charged its whole limit,
// so each operation gets its own limit. A proof's or a claim's comes with its
// call (@dusk-network/app-core/duskevm-withdrawals).

/** Why a proof or claim that needs more gas than the bound isn't sent. */
export const WITHDRAWAL_GAS_REFUSAL =
  "This withdrawal needs more gas than the wallet allows, so it wasn't sent.";

/** The most a request with this gas can cost, in Lux. */
export const maxFee = ({ limit, price }) => BigInt(limit) * BigInt(price);

/**
 * Gas for the wallet: the operation's limit at the price Dusk Wallet starts
 * from, as the page last read it and quoted it (`price`), or else as the
 * node's mempool says it now (`node.gasPrice`). One price for the quote, the
 * review and the request: one fee everywhere, which the wallet's window
 * reads as the network's.
 */
export async function gasAtNodePrice(limit, node, price = null) {
  return Object.freeze({
    limit: BigInt(limit).toString(),
    price: (price ?? (await node.gasPrice())).toString(),
  });
}
