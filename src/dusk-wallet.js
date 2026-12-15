import {
  createDuskWallet,
  createWebPopupProviderDetail,
  isDuskError,
  isWebPopupProvider,
} from "@dusk-network/connect";
import { toHex } from "@dusk-network/primitives";

import { config } from "./config.js";

// Dusk Connect is used for the account, signing and sending only. Chain state
// is read from the deployment's own node (see dusk-node.js).
let wallet;

function webWalletProvider({
  allowLocalHttp = config.dusk.webWalletAllowLocalHttp,
  connectUrl = config.dusk.webWalletConnectUrl,
  onPopupBlocked,
}) {
  if (!connectUrl || !globalThis.window) return null;
  try {
    return createWebPopupProviderDetail({ allowLocalHttp, connectUrl, onPopupBlocked });
  } catch {
    return null;
  }
}

export async function createDuskConnection(options = {}) {
  if (!wallet) {
    const webWallet = webWalletProvider(options);
    wallet = createDuskWallet(webWallet ? { providers: [webWallet] } : {});
  }
  return {
    get choices() {
      const installed = wallet.state.providers;
      const open = !wallet.provider || (installed.length > 1 && wallet.state.session.status === "disconnected");
      return open ? installed.map(({ name, rdns, transport, uuid }) => ({ id: uuid, name, rdns, transport })) : [];
    },
    get preferredMissing() {
      return Boolean(wallet.state.preferredProviderMissing);
    },
    /** Connects, with the wallet chosen (`id`) where there was a choice. */
    connect: (id) => wallet.connect(id ? { providerId: id } : {}),
    disconnect: () => wallet.disconnect(),
    get isWebPopup() {
      return isWebPopupProvider(wallet?.provider);
    },
    get state() {
      return wallet.state;
    },
    subscribe: (listener) => wallet.subscribe(listener),
    wallet,
  };
}

/** Prepare the selected wallet synchronously, before any awaits consume the user's activation on Safari/iOS. */
export function prepareDuskGesture({ keepOpenForFlow = false, providerId } = {}) {
  return wallet?.prepareProviderGesture?.(providerId, { keepOpenForFlow }) ?? false;
}

/** Close an idle popup opened by {@link prepareDuskGesture} when preflight aborts before submitting. */
export function closePreparedDuskPopup(providerId) {
  wallet?.closePreparedPopup?.(providerId);
}

/** Whether the user dismissed Bridge's blocked-popup recovery sheet before Dusk Wallet opened. */
export const isPopupBlockedCancelledError = (error) =>
  isDuskError(error, "popup_blocked_cancelled") || error?.data?.reason === "popup_blocked_cancelled";

/** Why this page is still connected to Dusk Wallet after asking it to let go. */
const NOT_DISCONNECTED = "Dusk Wallet didn't disconnect this page. Try again, or disconnect it in Dusk Wallet.";

/**
 * Lets go of the profile this page uses (`connection`, `createDuskConnection`'s):
 * "" once Dusk Wallet did, else why not, as one that refuses or doesn't
 * answer may still have this page connected.
 */
export async function disconnectDusk(connection, { cancelled = "Cancelled. Dusk Wallet wasn't opened." } = {}) {
  try {
    if (!connection) throw new Error("no wallet");
    // Dusk Connect resolves with the wallet's answer: false where it didn't let go.
    if ((await connection.disconnect()) === false) throw new Error("not disconnected");
    return "";
  } catch (error) {
    return isPopupBlockedCancelledError(error) ? cancelled : NOT_DISCONNECTED;
  }
}

export function getDuskWallet() {
  if (!wallet) throw new Error("The Dusk wallet is not initialized.");
  return wallet;
}

/** For tests: a stand-in for the Dusk Connect wallet. */
export function useDuskWallet(next) {
  wallet = next;
}

/**
 * Whether a send popup disconnected or timed out after the request was
 * dispatched to Dusk Web Wallet (`4900` with `data.reason === "outcome_unknown"`).
 * Never safe to auto-retry: the transaction may have been broadcast.
 */
export function isOutcomeUnknownError(error) {
  return (
    isDuskError(error, "outcome_unknown") ||
    error?.submission === "unknown" ||
    error?.data?.sent === "unknown" ||
    (error?.code === 4900 && error?.data?.reason === "outcome_unknown")
  );
}

export function isRecoverableDuskSessionError(error) {
  return (
    !isOutcomeUnknownError(error) &&
    (isDuskError(error, "unauthorized") || error?.code === 4100)
  );
}

export async function ensureDuskConnected(chainId = config.dusk.chainId, { keepOpenForFlow = false } = {}) {
  const current = getDuskWallet();
  await current.refresh().catch(() => {});
  if (current.state.session.status !== "connected") {
    await current.connect(keepOpenForFlow ? { keepOpenForFlow: true } : undefined);
  }
  await current.ensureChain({ chainId });
  if (current.state.session.status !== "connected") {
    throw new Error("Select a Dusk wallet profile first.");
  }
  return current.state.session.profile;
}

/** Why a request isn't sent again after a reconnect: it was reviewed for another account. */
export const DUSK_ACCOUNT_CHANGED = "Dusk Wallet switched to another account, so nothing was sent. Review it again.";

/**
 * Sends with Dusk Wallet's session, connecting again once if it lapsed.
 * `reviewed` is the account the request was reviewed for; without one, it's
 * the account connected when sending starts. A connect can come back with
 * another profile: the request is only sent as the reviewed account.
 * `beforeSend` runs right before the request goes to the wallet, after every
 * wait on the way, with the account that will sign it, and sends nothing
 * where it throws.
 */
async function withDuskSession(operation, reviewed, beforeSend = () => {}, chainId = config.dusk.chainId) {
  const context = (account) => ({ account, ...(chainId ? { chainId } : {}) });
  prepareDuskGesture({ keepOpenForFlow: true });
  let account;
  try {
    ({ account } = await ensureDuskConnected(chainId, { keepOpenForFlow: true }));
  } catch (error) {
    closePreparedDuskPopup();
    throw error;
  }
  const moved = () => {
    closePreparedDuskPopup();
    return Object.assign(new Error(DUSK_ACCOUNT_CHANGED), { code: "DUSK_ACCOUNT_CHANGED" });
  };
  if (reviewed && account !== reviewed) throw moved();
  const expected = context(account);
  try {
    beforeSend({ account });
    return await operation(expected);
  } catch (error) {
    if (!isRecoverableDuskSessionError(error)) {
      if (!isOutcomeUnknownError(error)) closePreparedDuskPopup();
      throw error;
    }
    const current = getDuskWallet();
    await current.refresh().catch(() => {});
    prepareDuskGesture({ keepOpenForFlow: true });
    try {
      await current.connect({ keepOpenForFlow: true });
      if ((await ensureDuskConnected(chainId, { keepOpenForFlow: true })).account !== account) throw moved();
      beforeSend({ account });
    } catch (retryError) {
      closePreparedDuskPopup();
      throw retryError;
    }
    return operation(expected);
  }
}

/** A public transfer; without `gas`, the wallet applies its own. */
export function buildTransferRequest({ amountLux, gas, memo, to }) {
  return {
    amount: BigInt(amountLux).toString(),
    ...(gas ? { gas: { limit: String(gas.limit), price: String(gas.price) } } : {}),
    memo: String(memo ?? ""),
    privacy: "public",
    to,
  };
}

export async function sendDuskTransfer(request, { account, beforeSend, chainId } = {}) {
  return withDuskSession(
    (expected) => getDuskWallet().sendTransaction({ kind: "transfer", ...buildTransferRequest(request), expected }),
    account,
    beforeSend,
    chainId,
  );
}

export function buildContractCallRequest({
  contractId,
  depositLux,
  display,
  fnArgs,
  fnName,
  gas,
}) {
  return {
    ...(depositLux === undefined
      ? {}
      : { deposit: BigInt(depositLux).toString() }),
    contractId: `0x${String(contractId).replace(/^0x/iu, "")}`,
    display,
    fnArgs: `0x${toHex(fnArgs)}`,
    fnName,
    gas: { limit: String(gas.limit), price: String(gas.price) },
    privacy: "public",
  };
}

export async function sendDuskContractCall(request, { account, beforeSend, chainId } = {}) {
  return withDuskSession(
    (expected) => getDuskWallet().sendTransaction({ kind: "contract_call", ...buildContractCallRequest(request), expected }),
    account,
    beforeSend,
    chainId,
  );
}
