import { formatEvmAddress } from "@dusk-network/primitives";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  http,
} from "viem";
import { config, evmChains } from "./config.js";
import { pageStorage } from "./page-storage.js";

const listeners = new Set();
const discoveredProviders = [];
// EIP-6963 announces each wallet with its name ("MetaMask", "Rabby Wallet").
const providerNames = new WeakMap();
let provider = null;
let account = null;
// Whether the page's side picks the account among those the wallet lists,
// and the wallet signs as the request's `from`: a WalletConnect session
// through Reown. A browser wallet, one reached through Reown's modal too,
// picks it itself, its first; so does one whose connector AppKit doesn't name.
let reownPicks = false;
let chainId = null;
let chainAsked = 0;
let cleanup = () => {};
let discoveryStarted = false;
/** DUSK as a chain's own coin, where a network names none. */
const DUSK_COIN = Object.freeze({ decimals: 18, name: "DUSK", symbol: "DUSK" });
const RECONNECTING = new Set(["connecting", "reconnecting"]);
const RECONNECT_WAIT_MS = 5_000;

let appKit = null;
let appKitPromise = null;

/** The connected wallet's own name, when it gives one. */
export function walletNameOf(candidate) {
  if (!candidate) return "";
  const announced = providerNames.get(candidate);
  if (announced) return announced;
  if (candidate.isRabby) return "Rabby";
  if (candidate.isCoinbaseWallet) return "Coinbase Wallet";
  if (candidate.isMetaMask) return "MetaMask";
  return "";
}

/** The account with its EIP-55 checksum, as every address on the page is written; wallets often give it in lower case. */
const checksummed = (value) => {
  try {
    return formatEvmAddress(value);
  } catch {
    return value;
  }
};

const state = () =>
  Object.freeze({
    account: account ? checksummed(account) : null,
    chainId,
    installed: Boolean(config.reown.projectId || findProvider()),
    provider,
    walletName: walletNameOf(provider) || (appKit?.getWalletInfo?.()?.name ?? ""),
  });

const publish = () => {
  const snapshot = state();
  for (const listener of listeners) listener(snapshot);
};

/** The browser wallets this page's window holds, before any announces itself. */
const injected = () => globalThis.ethereum?.providers ?? (globalThis.ethereum ? [globalThis.ethereum] : []);

const rememberProvider = (candidate) => {
  if (
    candidate?.request &&
    !discoveredProviders.some((entry) => entry === candidate)
  )
    discoveredProviders.push(candidate);
};

function discoverProviders() {
  for (const candidate of injected()) rememberProvider(candidate);

  if (!discoveryStarted && globalThis.addEventListener) {
    discoveryStarted = true;
    globalThis.addEventListener("eip6963:announceProvider", (event) => {
      const announced = event.detail?.provider;
      if (announced && typeof event.detail?.info?.name === "string")
        providerNames.set(announced, event.detail.info.name.slice(0, 40));
      rememberProvider(announced);
      publish();
    });
  }
  globalThis.dispatchEvent?.(new Event("eip6963:requestProvider"));
  return discoveredProviders;
}

const findProvider = () => injected().find((candidate) => candidate?.request) ?? discoveredProviders[0] ?? null;

function parseChainId(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const raw = value.includes(":") ? value.split(":").at(-1) : value;
    return Number.parseInt(raw, raw.startsWith("0x") ? 16 : 10);
  }
  return null;
}

/**
 * What the wallet says it's on, from now: an answer asked for before it comes
 * too late to count.
 */
function setChain(value) {
  chainAsked += 1;
  chainId = value;
}

/** Asks the wallet which chain it's on, and throws where it doesn't say. */
async function askChain() {
  setChain(parseChainId(await provider.request({ method: "eth_chainId" })));
  publish();
}

/**
 * Asks the wallet which chain it's on, for whoever can do without. AppKit's
 * own network can't say: it can be what AppKit saved on an earlier visit, or
 * the first it knows, wherever the wallet is.
 */
async function readWalletChain() {
  const wallet = provider;
  if (!wallet) return;
  chainAsked += 1;
  const asked = chainAsked;
  try {
    const answer = parseChainId(await wallet.request({ method: "eth_chainId" }));
    if (asked !== chainAsked || wallet !== provider) return;
    chainId = answer;
    publish();
  } catch {
    // No answer: what it said last stands.
  }
}

/**
 * The networks Reown offers a WalletConnect wallet: only this deployment's,
 * each EVM chain its routes reach (`evmChains`: Ethereum, BNB Smart Chain,
 * Hyperlane's chain) and DuskEVM, as configured. A session can only switch
 * to a chain on this list.
 */
export function reownNetworks(cfg) {
  const network = ({
    chainId: id,
    chainName: name,
    currency: nativeCurrency,
    explorerUrl,
    rpcUrl,
  }) => ({
    blockExplorers: {
      default: { name: `${name} Explorer`, url: explorerUrl },
    },
    caipNetworkId: `eip155:${id}`,
    chainNamespace: "eip155",
    id,
    name,
    nativeCurrency,
    rpcUrls: {
      default: { http: [rpcUrl] },
      public: { http: [rpcUrl] },
    },
  });
  return [
    ...evmChains(cfg).map((id) => network(cfg.evmNetworks[id])),
    ...(cfg.duskEvm.enabled
      ? [
          network({
            chainId: cfg.duskEvm.chainId,
            chainName: cfg.duskEvm.name,
            currency: { decimals: 18, name: "Dusk", symbol: "DUSK" },
            explorerUrl: cfg.duskEvm.explorerUrl,
            rpcUrl: cfg.duskEvm.rpcUrl,
          }),
        ]
      : []),
  ];
}

export async function initializeReown() {
  if (appKit || !config.reown.projectId) return appKit;
  if (appKitPromise) return appKitPromise;
  appKitPromise = Promise.all([
    import("@reown/appkit"),
    import("@reown/appkit-adapter-wagmi"),
  ]).then(([{ createAppKit }, { WagmiAdapter }]) => {
    const networks = reownNetworks(config);
    const adapter = new WagmiAdapter({
      networks,
      projectId: config.reown.projectId,
    });
    const origin = globalThis.location?.origin ?? "https://bridge.dusk.network";
    appKit = createAppKit({
      adapters: [adapter],
      // AppKit's own sheet for a chain it doesn't know can't be closed, and
      // what it saves opens it on later visits: the card offers the switch.
      allowUnsupportedChain: true,
      enableBaseAccount: false,
      enableCoinbase: false,
      features: {
        analytics: false,
        email: false,
        onramp: false,
        socials: [],
        swaps: false,
      },
      metadata: {
        description: "Bridge DUSK between supported networks.",
        icons: [`${origin}/dusk-glyph.svg`],
        name: "Dusk Bridge",
        url: origin,
      },
      networks,
      projectId: config.reown.projectId,
      themeMode: "dark",
      themeVariables: {
        "--w3m-accent": "#71b1ff",
        "--w3m-border-radius-master": "2px",
      },
    });
    // AppKit 1.8 drops enableBaseAccount from createAppKit's options, so its wagmi
    // adapter would still add Base Account, whose SDK calls Coinbase when it
    // loads. The adapter reads the option once it has set up its own
    // connectors, after this line.
    appKit.updateOptions({ enableBaseAccount: false });
    // The page shows no name or avatar from it, so the connected address stays
    // off WalletConnect's servers.
    appKit.fetchIdentity = async () => ({ avatar: null, name: null });
    // AppKit's type for the connector the account came through, read again
    // on each connect and provider change: `WALLET_CONNECT` for a session.
    const walletConnect = () => Boolean(provider) && appKit.getWalletProviderType?.() === "WALLET_CONNECT";
    const follow = (next) => {
      provider = next;
      reownPicks = walletConnect();
      if (!provider) return;
      watch(provider);
      void readWalletChain();
    };
    const connected = appKit.getAccount("eip155");
    account = connected?.isConnected ? (connected.address ?? null) : null;
    setChain(null);
    follow(connected?.isConnected ? appKit.getWalletProvider() : null);
    appKit.subscribeProviders((providers) => {
      follow(providers.eip155 ?? null);
      publish();
    });
    appKit.subscribeAccount(({ address, isConnected }) => {
      account = isConnected ? (address ?? null) : null;
      if (!isConnected) {
        provider = null;
        setChain(null);
      }
      reownPicks = walletConnect();
      publish();
    }, "eip155");
    appKit.subscribeNetwork(() => void readWalletChain());
    return appKit;
  });
  return appKitPromise;
}

async function refresh() {
  if (!provider) return state();
  const [accounts, currentChain] = await Promise.all([
    provider.request({ method: "eth_accounts" }),
    provider.request({ method: "eth_chainId" }),
  ]);
  account = accounts?.[0] ?? null;
  setChain(parseChainId(currentChain));
  publish();
  return state();
}

function watch(nextProvider) {
  cleanup();
  const accountsChanged = (accounts) => {
    account = accounts?.[0] ?? null;
    publish();
  };
  const chainChanged = (next) => {
    setChain(parseChainId(next));
    publish();
  };
  const disconnected = () => {
    account = null;
    publish();
  };
  nextProvider.on?.("accountsChanged", accountsChanged);
  nextProvider.on?.("chainChanged", chainChanged);
  nextProvider.on?.("disconnect", disconnected);
  cleanup = () => {
    nextProvider.removeListener?.("accountsChanged", accountsChanged);
    nextProvider.removeListener?.("chainChanged", chainChanged);
    nextProvider.removeListener?.("disconnect", disconnected);
  };
}

/** Uses a browser wallet, which picks the account itself. */
function useBrowserWallet(next) {
  provider = next;
  reownPicks = false;
  watch(provider);
}

export async function initializeEvmWallet() {
  discoverProviders();
  const discovered = findProvider();
  if (!discovered) {
    publish();
    return state();
  }
  useBrowserWallet(discovered);
  return refresh();
}

/**
 * Waits out AppKit trying a stored connection again. When that fails, as with
 * a locked wallet on a return visit, AppKit closes its dialog, so a dialog
 * opened meanwhile vanishes and the press seems to do nothing.
 */
async function reconnectSettled(modal) {
  const giveUpAt = Date.now() + RECONNECT_WAIT_MS;
  const pause = (ms) => new Promise((settle) => setTimeout(settle, ms));
  // However AppKit's start goes, the press opens the dialog in the end.
  await Promise.race([Promise.resolve(modal.ready?.()).catch(() => {}), pause(RECONNECT_WAIT_MS)]);
  while (RECONNECTING.has(modal.getAccount("eip155")?.status) && Date.now() < giveUpAt) {
    await pause(100);
  }
}

export async function connectEvmWallet() {
  const modal = await initializeReown();
  if (modal) {
    await reconnectSettled(modal);
    await modal.open({
      view: modal.getAccount("eip155")?.isConnected ? "Account" : "Connect",
    });
    return state();
  }
  discoverProviders();
  const chosen = provider ?? findProvider();
  if (!chosen) throw new Error("Install an EVM wallet extension first.");
  useBrowserWallet(chosen);
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  account = accounts?.[0] ?? null;
  if (!account) throw new Error("The EVM wallet did not expose an account.");
  await askChain();
  return state();
}

export async function ensureEvmChain(network) {
  if (!provider) await connectEvmWallet();
  const hexChainId = `0x${network.chainId.toString(16)}`;
  const select = () =>
    provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: hexChainId }],
    });
  try {
    await select();
  } catch (error) {
    if (error?.code !== 4902 || !network.rpcUrl) throw error;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          blockExplorerUrls: network.explorerUrl
            ? [network.explorerUrl]
            : undefined,
          chainId: hexChainId,
          chainName: network.chainName ?? network.name,
          nativeCurrency: network.currency ?? DUSK_COIN,
          rpcUrls: [network.rpcUrl],
        },
      ],
    });
    // Adding a chain needn't select it.
    await select();
  }
  // The chain the wallet says it's on, not the one asked for: it can say yes and stay.
  await askChain();
  if (chainId !== network.chainId)
    throw new Error(`Your wallet is still on another chain. Switch it to ${network.chainName ?? network.name} and try again.`);
}

// ---------------------------------------------------------------------------
// DUSK added to the wallet, through its own request for it (EIP-747)
// ---------------------------------------------------------------------------

/** DUSK on an EVM chain, as a wallet lists a token: 18 decimals, as its wei are Lux times 10⁹. */
const DUSK_TOKEN = Object.freeze({ decimals: 18, symbol: "DUSK" });
/** Each chain and address DUSK was added for, in this browser. */
const ADDED_KEY = "dusk-bridge:dusk-added:v1";
/** The wallets that answered they don't take the request, this visit. */
const cannotAdd = new WeakSet();

const addedKey = (chain, address) => `${chain}:${String(address).toLowerCase()}`;

function addedList() {
  try {
    const kept = JSON.parse(pageStorage().getItem(ADDED_KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Whether the page offers to add DUSK of `network` to the connected wallet:
 * one that takes the request, a browser wallet or a WalletConnect session
 * that lists it, and hasn't added it for this address and chain here.
 */
export function canAddDusk(network) {
  if (!provider || !account || !network?.tokenContract || cannotAdd.has(provider)) return false;
  if (addedList().includes(addedKey(network.chainId, account))) return false;
  if (!reownPicks) return true;
  const methods = provider.session?.namespaces?.eip155?.methods;
  return Array.isArray(methods) && methods.includes("wallet_watchAsset");
}

/**
 * Asks the connected wallet to add DUSK of `network`, on that chain, for it
 * to show: true once it did, and kept, so it isn't offered again for that
 * address and chain. A refusal is false, and says nothing; a wallet that
 * answers it doesn't take the request isn't asked again; one that can't
 * switch chain from the page still is, once it's on the chain. Where the
 * wallet moved to another account while it asked to switch chain, or to add
 * DUSK, nothing is asked or kept: the offer is for the account now.
 */
export async function addDusk(network) {
  const wallet = provider;
  const owner = account;
  if (!wallet || !owner || !network?.tokenContract || cannotAdd.has(wallet)) return false;
  const same = () => provider === wallet && String(account ?? "").toLowerCase() === String(owner).toLowerCase();
  try {
    // A wallet adds a token to the chain it's on.
    if (chainId !== network.chainId) await ensureEvmChain(network);
  } catch {
    // Not switched, or a wallet that switches only by hand: still offered, for once it's on the chain.
    return false;
  }
  if (!same()) return false;
  let added;
  try {
    added = await wallet.request({
      method: "wallet_watchAsset",
      params: { options: { address: network.tokenContract, ...DUSK_TOKEN }, type: "ERC20" },
    });
  } catch (error) {
    // 4200: not a method it has; -32601: none by that name.
    if (error?.code === 4200 || error?.code === -32601) cannotAdd.add(wallet);
    return false;
  }
  if (added !== true || !same()) return false;
  try {
    pageStorage().setItem(ADDED_KEY, JSON.stringify([...new Set([...addedList(), addedKey(network.chainId, owner)])]));
  } catch {}
  return true;
}

/** Why an EVM request isn't sent: since its review, the wallet switched account. */
export const EVM_ACCOUNT_CHANGED = "Your EVM wallet switched to another account, so nothing was sent. Review it again.";

/**
 * `reviewed` as the wallet's `accounts` hold it now, or undefined: the
 * wallet's selected account, its first; or, in a WalletConnect session
 * through Reown, where the page's side picks the account, any the wallet
 * lists.
 */
export function heldAccount(accounts, reviewed, { reownPicks: picks = false } = {}) {
  const same = (value) => Boolean(value && reviewed) && String(value).toLowerCase() === String(reviewed).toLowerCase();
  return picks ? accounts.find(same) : same(accounts[0]) ? accounts[0] : undefined;
}

/**
 * The account a request goes out from: `reviewed`, the one it was reviewed
 * for, asked of the wallet again right before sending. The wallet can switch
 * account while its chain-switch dialog is open, and say so only later: then
 * nothing is sent.
 */
export async function reviewedEvmAccount(reviewed) {
  const accounts = (await provider?.request({ method: "eth_accounts" })) ?? [];
  const current = heldAccount(accounts, reviewed, { reownPicks });
  // As the page last heard it, and as the wallet says now.
  if (String(account ?? "").toLowerCase() !== String(reviewed ?? "").toLowerCase() || !reviewed || !current)
    throw Object.assign(new Error(EVM_ACCOUNT_CHANGED), { code: "EVM_ACCOUNT_CHANGED" });
  return current;
}

export function getEvmClients(network) {
  if (!provider || !account) throw new Error("Connect an EVM wallet first.");
  const chain = defineChain({
    id: network.chainId,
    name: network.chainName ?? network.name,
    nativeCurrency: network.currency ?? DUSK_COIN,
    rpcUrls: { default: { http: [network.rpcUrl] } },
    blockExplorers: network.explorerUrl
      ? { default: { name: "Explorer", url: network.explorerUrl } }
      : undefined,
  });
  return {
    account,
    chain,
    publicClient: createPublicClient({
      chain,
      transport: http(network.rpcUrl),
    }),
    walletClient: createWalletClient({
      account,
      chain,
      transport: custom(provider),
    }),
  };
}

export const getEvmState = state;
/** What moved between two of the wallet's states: its account, its chain, or the wallet itself (another provider at the same address and chain). */
export const evmMoved = (before, after) => ({
  account: after?.account !== before?.account,
  chain: after?.chainId !== before?.chainId,
  wallet: after?.provider !== before?.provider,
});
export const subscribeEvmWallet = (listener) => {
  listeners.add(listener);
  listener(state());
  return () => listeners.delete(listener);
};
