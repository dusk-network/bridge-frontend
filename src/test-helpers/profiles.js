// A network's settings as its site loads them, for the tests that read them
// through `loadConfig`: not for a test whose modules read the page's own
// settings as they load, which sets them before it imports any.

import { buildRoutes } from "../bridge-routes.js";
import { loadConfig } from "../config.js";

/** The settings of the network `name`, with its site's own (`extra`). */
export function profile(name, extra = {}) {
  globalThis.__DUSK_BRIDGE_CONFIG__ = { VITE_BRIDGE_PROFILE: name, ...extra };
  try {
    return loadConfig();
  } finally {
    delete globalThis.__DUSK_BRIDGE_CONFIG__;
  }
}

// Testnet as its network's file has it, its routes by their IDs, and Hyperlane's tokens by their symbols.
export const cfg = profile("testnet");
export const byId = Object.fromEntries(buildRoutes(cfg).map((route) => [route.id, route]));
export const T = Object.fromEntries(cfg.hyperlane.tokens.map((token) => [token.symbol, token]));

/**
 * Testnet with Sepolia's own DUSK routes, ERC20 DUSK migrated in and paid
 * out, in place of its BSC test chain's, beside Hyperlane's DUSK to Sepolia:
 * as testnet's network file had them until networks 0.3.3. The one network
 * where two kinds of DUSK share a chain, which the card must tell apart.
 * `extra` as `profile` takes it.
 */
export function withSepoliaRoutes(extra = {}) {
  const testnet = profile("testnet", extra);
  const { routes } = testnet.network;
  const onSepolia = (route, id) => ({ ...route, chain: "ethereum", id });
  return Object.freeze({
    ...testnet,
    migrations: ["ethereum"],
    network: {
      ...testnet.network,
      routes: { ...routes, migrations: routes.migrations.map((route) => onSepolia(route, "ethereum-to-dusk")), services: routes.services.map((route) => onSepolia(route, "dusk-to-ethereum")) },
    },
    service: { ...testnet.service, network: "ethereum" },
  });
}
