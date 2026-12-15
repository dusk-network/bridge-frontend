// What each wallet window will show beyond what the review already says, so
// every line can be compared before the window opens. The review says the
// network, the amounts, the accounts, the fee and the total itself, and drops
// any line that repeats it (`reviewReference`, views.js): lines that could only
// repeat it aren't built. EVM wallets word things their own way, so their labels
// are the fields every wallet shows. Dusk Wallet's lines are its approval
// windows' own words and number forms; `gap` starts the window's next group,
// and `fold` is what the window folds under its own Details.

import { labelFor, networkFor, routeForAccount } from "@dusk-network/networks";
import { decodeBridgeCall } from "@dusk-network/protocols/duskevm";
import { formatContractId, shortAccount, toHex } from "@dusk-network/primitives";

import { WEI_PER_LUX, formatLux, formatToken, formatUnitsGrouped } from "./format.js";
import { gasCoin, networkName, tokenName } from "./names.js";

const OLDER_WALLET_NOTE = "Older Dusk Wallets show it as bytes: check the sha256.";

/** "40 bytes · sha256=1f2e3d4c5b6a…01234567", as Dusk Wallet prints call data. */
export async function argsSummary(bytes) {
  const data = Uint8Array.from(bytes);
  const hash = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
  return `${data.length} bytes · sha256=${hash.slice(0, 12)}…${hash.slice(-8)}`;
}

/** A withdrawal's amount: DuskEVM counts 18 decimals, Dusk 9. Anything finer than a Lux keeps all 18. */
export function withdrawalAmount(wei) {
  const value = BigInt(wei);
  if (value % WEI_PER_LUX === 0n) return `${formatLux(value / WEI_PER_LUX)} DUSK`;
  const fraction = (value % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/u, "");
  return `${value / 10n ** 18n}.${fraction} DUSK`;
}

// ---- EVM wallets ------------------------------------------------------------

const tokenLine = (cfg, network) => ({ address: cfg.evmNetworks[network].tokenContract, label: "Token", network, value: tokenName(network) });
const methodLine = (value) => ({ label: "Method", mono: true, value });

/** Approve: which token the migration contract, the step's spender, may take from. */
export const approveLines = ({ cfg, network }) => [tokenLine(cfg, network)];

/** Revoke: an approval of 0, so the migration contract may take no more. */
export const revokeLines = ({ cfg, network }) => [
  tokenLine(cfg, network),
  { address: cfg.evmNetworks[network].migrationContract, label: "Spender", network, value: "Dusk migration contract" },
  { label: "Spending cap", note: "It can take nothing more.", value: `0 ${tokenName(network)}` },
];

/** Migrate: the ERC20 or BEP20 DUSK goes into the contract, which counts it in 18 decimals. */
export const migrateLines = ({ amountLux, cfg, network }) => [
  { address: cfg.evmNetworks[network].migrationContract, label: "Interacting with", network, value: "Dusk migration contract" },
  methodLine("migrate"),
  {
    label: "amount",
    mono: true,
    note: `= ${formatLux(amountLux)} DUSK, in 18 decimals: 18 more digits than you typed.`,
    value: (BigInt(amountLux) * WEI_PER_LUX).toString(),
  },
];

/** The DuskEVM step of a withdrawal: the L2 bridge call with the DUSK as its value. */
export const withdrawLines = ({ cfg }) => [
  { address: cfg.duskEvm.predeploys.l2StandardBridge, label: "Interacting with", network: "dusk-evm", value: "Bridge on DuskEVM" },
  methodLine("bridgeETHTo"),
];

/**
 * A Hyperlane transfer back to Dusk: `transferRemote` on the chain's token,
 * which burns what it sends. The Dusk account is paid by its hash, which the
 * wallet shows as the call's `recipient`. The call's value is the bridge's
 * fee for delivery.
 */
export function transferRemoteLines({ amount, cfg, recipientHash, token, value }) {
  const { network } = cfg.hyperlane;
  return [
    { address: token.evmToken, label: "Interacting with", network, value: `${token.symbol} on ${networkName(cfg, network)}` },
    methodLine("transferRemote"),
    { label: "destination", mono: true, note: "Dusk's Hyperlane domain.", value: String(cfg.hyperlane.dusk.domain) },
    { label: "recipient", mono: true, note: "The hash of the Dusk account it pays.", value: recipientHash },
    {
      label: "amount",
      mono: true,
      note: `= ${formatToken(amount, token)}, in the token's smallest unit.`,
      value: BigInt(amount).toString(),
    },
    { label: "Value", note: "The bridge fee.", value: `${formatUnitsGrouped(value, 18)} ${gasCoin(cfg, network)}` },
  ];
}

// ---- Dusk Wallet ------------------------------------------------------------

/**
 * The paying account and its rail: "alice.dusk · Public" by the .dusk name
 * Dusk Wallet sent, or "21n5nc…fMMLNz · Public" without one.
 */
const fromLine = (from, name) =>
  name
    ? { full: from, label: "From", suffix: "Public", value: name }
    : { full: from, label: "From", mono: true, note: "Or your .dusk name.", suffix: "Public", value: shortAccount(from) };

/**
 * A public transfer: who pays it and the bridge's account it goes to, named
 * with the chain it pays out on where Dusk Wallet knows it as one of its
 * network's service routes.
 */
export function duskTransferLines({ chainId, from, fromName = "", to }) {
  const net = networkFor(chainId);
  const route = net ? routeForAccount(net, to, "out") : null;
  return [
    { ...fromLine(from, fromName), gap: true },
    { address: to, label: "To", network: "dusk", ...(route ? { value: `The bridge's account for ${route.chain.name}` } : {}) },
  ];
}

/**
 * What a call to the DuskEVM bridge does, read from its own bytes as Dusk
 * Wallet reads them: the review says the same, so these show only where the
 * call carries anything else, as an amount finer than a Lux.
 */
function bridgeCallLines(known) {
  if (known.kind === "deposit")
    return [
      { address: known.recipient, label: "DuskEVM recipient", network: "dusk-evm" },
      { label: "Amount", value: `${formatLux(known.amountLux)} DUSK` },
    ];
  // A Dusk account (`account`) or a contract (`contractId`).
  const { account, contractId } = known.recipient;
  return [
    account ? { address: account, label: "Pays to", network: "dusk" } : { label: "Pays to contract", mono: true, value: contractId },
    { label: "Amount", value: withdrawalAmount(known.amountWei) },
    { address: known.from, label: "Sent from DuskEVM", network: "dusk-evm" },
  ];
}

/**
 * A contract call. One to the DuskEVM bridge on its network lists what its
 * arguments say, a deposit or the withdrawal a proof or claim is for; any
 * other shows as its bytes and their hash. Then the contract, by the name its
 * network gives it and its ID without 0x, 6…6, its method and its call data.
 */
export async function duskCallLines({ chainId, contractId, depositLux, fnArgs, fnName, from, fromName = "", note }) {
  const deposit = BigInt(depositLux ?? 0n);
  const net = networkFor(chainId);
  const known = net ? decodeBridgeCall(net, { args: Uint8Array.from(fnArgs), contractId, fnName }) : null;
  const id = formatContractId(contractId);
  const name = net ? labelFor(net, id) : null;
  return [
    ...(known ? bridgeCallLines(known) : []),
    // The window for a proof or claim names no payer: it moves none of its DUSK.
    ...(known && known.kind !== "deposit" ? [] : [fromLine(from, fromName)]),
    { full: id, gap: Boolean(known), label: "Contract", mono: true, ...(name ? { name } : { note }), value: formatContractId(id, { short: true }) },
    ...(deposit > 0n ? [{ label: "Deposit", value: `${formatLux(deposit)} DUSK` }] : []),
    { fold: true, ...methodLine(fnName) },
    {
      fold: true,
      label: "Call data",
      mono: true,
      note: known ? OLDER_WALLET_NOTE : "Dusk Wallet shows it as bytes: check the sha256.",
      value: await argsSummary(fnArgs),
    },
  ];
}
