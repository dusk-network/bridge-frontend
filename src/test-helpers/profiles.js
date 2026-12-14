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
