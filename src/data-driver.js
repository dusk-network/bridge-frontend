// A contract's data-driver WASM: JSON in, rkyv bytes out, and back. Each is
// loaded from the app's own files, checked against its pinned hash first.

import { createDriverCache, loadWasmDataDriver } from "@dusk/connect";

export function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export function fromHex(hex) {
  const value = String(hex).replace(/^0x/iu, "");
  if (value.length % 2 !== 0 || /[^0-9a-f]/iu.test(value))
    throw new TypeError("Expected hexadecimal bytes.");
  const out = new Uint8Array(value.length / 2);
  for (let index = 0; index < out.length; index += 1)
    out[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return out;
}

export async function sha256Hex(bytes) {
  return toHex(
    new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)),
  );
}

/** Arguments as the driver reads them: JSON with bigints as decimal strings. */
export function driverJson(args) {
  return args === undefined || args === null
    ? "null"
    : JSON.stringify(args, (_key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      );
}

/** A driver from its WASM, run by Dusk Connect: each call's bytes in and out, or its error. */
export async function loadDataDriver(bytes) {
  const driver = await loadWasmDataDriver(bytes);
  try {
    driver.init();
  } catch {
    // Drivers without global state have nothing to initialise.
  }
  return driver;
}

/**
 * Loads each driver once, from the app's own files, as Dusk Connect's driver
 * cache does: none runs unless `sha256` is a 64-hex-digit pin matching the
 * fetched WASM (missing, empty or malformed pins fail closed). Failed fetches,
 * digest mismatches and instantiation errors are evicted so the next call
 * tries again; optional `init()` errors are ignored once instantiated.
 */
export function createDriverLoader({ fetch = globalThis.fetch } = {}) {
  const drivers = createDriverCache();
  return (url, sha256) => drivers.get(url, { fetch, sha256: sha256 ?? "" });
}
