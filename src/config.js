// One deployment, one network. A profile names the Dusk network, and its file
// in @dusk-network/networks gives everything a route uses: endpoints, chains,
// contracts, accounts, fees, typical times and whether a route runs. Every
// route stays on that network's counterparts. Values can be overridden from
// Vite env at build time or from `window.__DUSK_BRIDGE_CONFIG__` at runtime.

import { compileDeployment, networks, routes } from "@dusk-network/networks";
import { isEvmAddress, parseContractId, parseServiceUrl } from "@dusk-network/primitives";
import { sepolia } from "viem/chains";

const env = import.meta.env ?? {};

// An empty value means "use the default", so a copied .env.example is safe.
const value = (name, fallback = "") => {
  const runtime = globalThis.__DUSK_BRIDGE_CONFIG__?.[name];
  const raw = String(runtime ?? env[name] ?? "").trim();
  return raw === "" ? String(fallback ?? "").trim() : raw;
};

/** `none` turns an optional route off. */
const NONE = "none";

const positiveInteger = (name, fallback) => {
  const parsed = Number(value(name, fallback));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/**
 * How long a route usually takes on this network, in seconds, or null where
 * it isn't known: empty keeps the network file's value, `none` clears it.
 */
const seconds = (name) => value(name).toLowerCase() === NONE ? null : positiveInteger(name);

const list = (name, fallback) =>
  value(name, fallback.join(","))
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item && item !== NONE);

const url = (name, fallback = "") => {
  const raw = value(name, fallback);
  return /^https?:\/\//iu.test(raw) ? raw : "";
};

/** The chains whose DUSK migrates to Dusk, in the order the card lists them. */
const CHAIN_ORDER = Object.freeze(["ethereum", "bsc"]);

const ENV_PREFIX = Object.freeze({ bsc: "BSC", ethereum: "ETHEREUM" });

// A keyed RPC can include a query, and its trailing slash may matter. Keep
// its exact URL for the transport, even when it isn't a service base URL.
const endpoint = (name) => parseServiceUrl(value(name)) ?? undefined;
const evmContract = (name) => {
  const address = value(name);
  return isEvmAddress(address) ? address : undefined;
};

function deployment(profile) {
  const base = networks[profile];
  const serviceNetwork = value("VITE_SERVICE_NETWORK", base.routes.services[0]?.chain).toLowerCase();
  const paused = value("VITE_PAUSED_ROUTES") ? list("VITE_PAUSED_ROUTES", []) : null;
  const state = (id) => (paused ? { running: !paused.includes(id) } : {});
  const changes = {};
  const chains = {};
  for (const id of Object.keys(base.routes.chains)) {
    const prefix = `VITE_${ENV_PREFIX[id]}`;
    chains[id] = {
      explorerUrl: endpoint(`${prefix}_EXPLORER_URL`),
      rpcUrl: endpoint(`${prefix}_RPC_URL`),
      token: evmContract(`${prefix}_TOKEN_CONTRACT`),
    };
  }
  for (const route of base.routes.migrations) {
    const prefix = `VITE_${ENV_PREFIX[route.chain]}`;
    const payer = value(`${prefix}_PAYOUT_ACCOUNT`, value("VITE_MIGRATION_PAYOUT_ACCOUNT"));
    changes[route.id] = {
      ...state(route.id),
      contract: evmContract(`${prefix}_MIGRATION_CONTRACT`),
      payoutAccount: payer.toLowerCase() === NONE ? null : payer || undefined,
      typicalSeconds: seconds(`${prefix}_MIGRATION_SECONDS`),
    };
  }
  for (const route of base.routes.services) {
    changes[route.id] = state(route.id);
    if (serviceNetwork !== route.chain) continue;
    Object.assign(changes[route.id], {
      account: value("VITE_SERVICE_BRIDGE_ACCOUNT") || undefined,
      feeLux: positiveInteger("VITE_SERVICE_BRIDGE_FEE_LUX"),
      typicalSeconds: seconds("VITE_SERVICE_BRIDGE_DELAY_SECONDS"),
    });
  }
  for (const route of base.routes.duskEvm) {
    changes[route.id] = state(route.id);
    if (route.direction === "deposit") changes[route.id].typicalSeconds = seconds("VITE_DUSKEVM_DEPOSIT_SECONDS");
  }

  const multicall = value("VITE_DUSK_MULTICALL_CONTRACT_ID");
  const overrides = {
    apps: { explorer: endpoint("VITE_DUSK_EXPLORER_URL") },
    chains,
    contracts: { multicall: multicall ? parseContractId(multicall) : undefined },
    routes: changes,
    urls: { node: value("VITE_DUSK_NODE_URL") || undefined },
  };
  if (base.duskEvm) {
    const contracts = {};
    for (const key of ["l1_standard_bridge", "optimism_portal", "dispute_game_factory", "anchor_state_registry"]) {
      const raw = value(`VITE_DUSKEVM_${key.toUpperCase()}_CONTRACT_ID`);
      if (raw) contracts[key] = parseContractId(raw) ?? (key === "anchor_state_registry" ? null : undefined);
    }
    overrides.duskEvm = {
      contracts,
      explorerUrl: endpoint("VITE_DUSKEVM_EXPLORER_URL"),
      l1AdapterUrl: endpoint("VITE_DUSKEVM_L1_BRIDGE_RPC_URL"),
      rpcUrl: endpoint("VITE_DUSKEVM_RPC_URL"),
    };
  }
  if (paused || value("VITE_HYPERLANE_TOKENS")) {
    const book = compileDeployment(profile).hyperlane;
    if (book) {
      const symbols = book.tokens.map((token) => token.symbol.toLowerCase());
      overrides.hyperlane = { tokens: list("VITE_HYPERLANE_TOKENS", symbols).filter((symbol) => symbols.includes(symbol)) };
      for (const token of book.tokens) {
        for (const { id } of Object.values(token.routes)) changes[id] = state(id);
      }
    }
  }
  const network = compileDeployment(profile, overrides);
  const hyperlane = network.hyperlane?.tokens.flatMap((token) => Object.values(token.routes)) ?? [];
  const pausedRoutes = paused ?? [...routes(network), ...hyperlane].filter((route) => !route.running).map((route) => route.id);
  return { network, pausedRoutes: Object.freeze(pausedRoutes), serviceNetwork };
}

function evmNetwork(net, id) {
  const prefix = `VITE_${ENV_PREFIX[id]}`;
  const chain = net.routes.chains[id];
  const migration = net.routes.migrations.find((route) => route.chain === id);
  const rpcUrl = url(`${prefix}_RPC_URL`, chain.rpcUrl);
  const tokenContract = value(`${prefix}_TOKEN_CONTRACT`, chain.token);
  return Object.freeze({
    chainId: positiveInteger(`${prefix}_CHAIN_ID`, chain.chainId),
    chainName: value(`${prefix}_CHAIN_NAME`, chain.name),
    configured: Boolean(rpcUrl && isEvmAddress(tokenContract)),
    currency: chain.currency,
    explorerUrl: url(`${prefix}_EXPLORER_URL`, chain.explorerUrl),
    id,
    migrationContract: value(`${prefix}_MIGRATION_CONTRACT`, migration?.contract),
    migrationSeconds: migration?.typicalSeconds ?? null,
    payoutAccount: migration?.payoutAccount ?? "",
    rpcUrl,
    tokenContract,
  });
}

function duskEvmConfig(net) {
  const evm = net.duskEvm;
  const portal = evm?.drivers.optimismPortal;
  const missing = [];
  function required(key) {
    const name = `VITE_DUSKEVM_${key.toUpperCase()}_CONTRACT_ID`;
    const id = parseContractId(value(name, evm?.contracts[key]?.contractId));
    if (!id) missing.push(name);
    return id ?? "";
  }
  function rpc(name, fallback) {
    const raw = url(name, fallback);
    if (!raw) missing.push(name);
    return raw;
  }
  const chainId = positiveInteger("VITE_DUSKEVM_CHAIN_ID", evm?.chainId ?? 0);
  if (!chainId) missing.push("VITE_DUSKEVM_CHAIN_ID");
  return Object.freeze({
    anchorStateRegistryContractId: evm?.contracts.anchor_state_registry?.contractId ?? "",
    bridgeGameSearchDepth: positiveInteger("VITE_DUSKEVM_BRIDGE_GAME_SEARCH_DEPTH", 64),
    chainId,
    depositSeconds: net.routes.duskEvm.find((route) => route.direction === "deposit")?.typicalSeconds ?? null,
    disputeGameFactoryContractId: required("dispute_game_factory"),
    explorerUrl: rpc("VITE_DUSKEVM_EXPLORER_URL", evm?.explorerUrl),
    l1BridgeRpcUrl: rpc("VITE_DUSKEVM_L1_BRIDGE_RPC_URL", evm?.l1AdapterUrl),
    l1StandardBridgeContractId: required("l1_standard_bridge"),
    name: value("VITE_DUSKEVM_NAME", evm?.name ?? "DuskEVM"),
    optimismPortalContractId: required("optimism_portal"),
    optimismPortalDriver: Object.freeze({
      sha256: value("VITE_DUSKEVM_OPTIMISM_PORTAL_DATA_DRIVER_SHA256", portal?.sha256).toLowerCase(),
      url: value("VITE_DUSKEVM_OPTIMISM_PORTAL_DATA_DRIVER_URL", portal ? `/drivers/${portal.file}` : ""),
    }),
    predeploys: evm?.predeploys ?? networks.testnet.duskEvm.predeploys,
    rpcUrl: rpc("VITE_DUSKEVM_RPC_URL", evm?.rpcUrl),
    missing: Object.freeze(missing),
    enabled: net.routes.duskEvm.length > 0 && missing.length === 0,
  });
}

function hyperlaneConfig(book, evmNetworks) {
  const network = book && evmNetworks[book.chain];
  if (!network?.configured || network.chainId !== book.evm.domain || network.chainId !== sepolia.id)
    return Object.freeze({ enabled: false, tokens: Object.freeze([]) });
  const { driver: _driver, ...rest } = book;
  return Object.freeze({ ...rest, chain: sepolia, enabled: book.tokens.length > 0, network: network.id });
}

function webWalletConnectUrl(profile, wallet) {
  const fallback = wallet ? `${String(wallet).replace(/\/+$/u, "")}/connect.html` : "";
  const raw = value("VITE_DUSK_WEB_WALLET_CONNECT_URL", fallback);
  try {
    const { protocol, hostname } = new URL(raw);
    if (profile === "mainnet" && /testnet|sepolia/iu.test(hostname)) return "";
    return protocol === "http:" || protocol === "https:" ? raw : "";
  } catch {
    return "";
  }
}

export function loadConfig() {
  const requested = value("VITE_BRIDGE_PROFILE", "mainnet").toLowerCase();
  const profile = requested === "testnet" ? "testnet" : "mainnet";
  const { network: net, pausedRoutes, serviceNetwork } = deployment(profile);

  const dusk = Object.freeze({
    chainId: value("VITE_DUSK_CHAIN_ID", `dusk:${net.chainId}`),
    explorerUrl: url("VITE_DUSK_EXPLORER_URL", net.apps.explorer),
    nodeUrl: net.urls.node,
    webWalletAllowLocalHttp: value("VITE_DUSK_WEB_WALLET_ALLOW_LOCAL_HTTP").toLowerCase() === "true",
    webWalletConnectUrl: webWalletConnectUrl(profile, net.apps.wallet),
  });

  // The chains this network's routes reach; a deployment can change their
  // endpoints and contracts, not add others.
  const evmNetworks = Object.freeze(
    Object.fromEntries(Object.keys(net.routes.chains).filter((id) => ENV_PREFIX[id]).map((id) => [id, evmNetwork(net, id)])),
  );
  const usable = (id) => Boolean(evmNetworks[id]?.configured);
  const migrating = net.routes.migrations.map((route) => route.chain);
  const migrations = Object.freeze(
    list("VITE_MIGRATION_NETWORKS", CHAIN_ORDER.filter((id) => migrating.includes(id))).filter(
      (id) => migrating.includes(id) && usable(id) && isEvmAddress(evmNetworks[id].migrationContract),
    ),
  );
  const offered = net.routes.services[0] ?? null;
  const service =
    offered && serviceNetwork === offered.chain && usable(serviceNetwork)
      ? Object.freeze({
          account: offered.account,
          delaySeconds: offered.typicalSeconds,
          feeLux: BigInt(offered.feeLux),
          network: serviceNetwork,
          // The address the route pays out from, where the network's file knows it.
          payoutAddress: offered.payoutAddress ?? "",
        })
      : null;

  // The Terms of use and Privacy policy the network's file links, as on the explorer.
  const { privacyUrl, termsUrl } = net.operator;

  return Object.freeze({
    // Shown only when set: nothing here is guessed.
    links: Object.freeze({
      // Guides written for this page only: the docs' bridge guides describe
      // the web wallet's own bridge.
      docs: Object.freeze({
        duskEvm: url("VITE_DOCS_DUSKEVM_URL"),
        migration: url("VITE_DOCS_MIGRATION_URL"),
        service: url("VITE_DOCS_SERVICE_URL"),
      }),
      // A deployment can link its own.
      privacy: url("VITE_PRIVACY_URL", privacyUrl),
      sites: Object.freeze({
        mainnet: url("VITE_MAINNET_BRIDGE_URL"),
        testnet: url("VITE_TESTNET_BRIDGE_URL"),
      }),
      status: url("VITE_STATUS_URL"),
      support: url("VITE_SUPPORT_URL"),
      supportLabel: value("VITE_SUPPORT_LABEL", "support"),
      terms: url("VITE_TERMS_URL", termsUrl),
    }),
    dusk,
    duskEvm: duskEvmConfig(net),
    evmNetworks,
    gasLimitUpper: BigInt(positiveInteger("VITE_GAS_LIMIT_UPPER", 1_000_000_000)),
    hyperlane: hyperlaneConfig(net.hyperlane, evmNetworks),
    migrations,
    multicall: Object.freeze({ contractId: net.contracts.multicall ?? "" }),
    network: net,
    pausedRoutes,
    profile,
    reown: Object.freeze({ projectId: value("VITE_REOWN_PROJECT_ID") }),
    service,
  });
}

/** The EVM chains a deployment's routes reach: its migrations', its payout's, and Hyperlane's. */
export const evmChains = (cfg) =>
  [...new Set([...cfg.migrations, ...(cfg.service ? [cfg.service.network] : []), ...(cfg.hyperlane?.enabled ? [cfg.hyperlane.network] : [])])];

export const config = loadConfig();
