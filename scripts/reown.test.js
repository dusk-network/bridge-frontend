import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "vite";

test("the bundled Reown adapter offers injected wallets and WalletConnect without Base or Coinbase SDKs", async (t) => {
  // Guard the @wagmi/connectors -> @wagmi/connectors/safe alias against future Reown upgrades
  // destructuring a new unchecked export from @wagmi/connectors.
  const helpers = readFileSync("node_modules/@reown/appkit-adapter-wagmi/dist/esm/src/utils/helpers.js", "utf8");
  const connectorImports = [...helpers.matchAll(/const\s*\{\s*([^}]+?)\s*\}\s*=\s*await\s+import\(['"]@wagmi\/connectors['"]\)/gu)]
    .flatMap(([, names]) => names.split(",").map((name) => name.trim()).filter(Boolean))
    .sort();
  assert.deepEqual(connectorImports, ["baseAccount", "coinbaseWallet", "safe"]);

  // Exercise Vite's resolution and the real adapter, including its dynamic imports.
  const outDir = mkdtempSync("node_modules/.wallet-");
  t.after(() => rmSync(outDir, { force: true, recursive: true }));
  const [{ output }] = await build({
    build: {
      copyPublicDir: false,
      lib: { entry: "src/evm-wallet.js", fileName: "wallet", formats: ["es"] },
      outDir,
    },
    logLevel: "error",
  });
  const modules = output.flatMap((chunk) => chunk.moduleIds ?? []);
  assert.ok(modules.some((id) => id.includes("@wagmi/connectors/") && id.endsWith("/safe.js")));
  assert.deepEqual(modules.filter((id) => /\/(?:@base-org\/account|@coinbase\/wallet-sdk|brotli-wasm)\//u.test(id)), []);

  const savedGlobals = new Map(
    ["__DUSK_BRIDGE_CONFIG__", "fetch", "HTMLElement", "document", "window"].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  t.after(() => {
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });

  globalThis.__DUSK_BRIDGE_CONFIG__ = { VITE_REOWN_PROJECT_ID: "test" };
  globalThis.fetch = async () => Response.json({ planLimits: {} });
  // Let Wagmi discover an installed Coinbase wallet over EIP-6963, even
  // though the separate Coinbase SDK connector is disabled.
  globalThis.HTMLElement = class {};
  globalThis.document = { createTreeWalker() {}, getElementsByTagName() { return []; }, querySelector() {} };
  globalThis.window = new EventTarget();
  window.location = new URL("https://bridge.dusk.network");
  const wallet = new EventEmitter();
  wallet.request = async () => [];
  const info = { name: "Coinbase Wallet", rdns: "com.coinbase.wallet", uuid: "test" };
  window.addEventListener("eip6963:requestProvider", () => {
    window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider: wallet } }));
  });
  const { initializeReown } = await import(pathToFileURL(join(outDir, "wallet.js")));
  const kit = await initializeReown();
  // Finish without mounting the UI or opening a live WalletConnect relay.
  delete globalThis.window;
  delete globalThis.document;
  await kit.ready();

  // In a browser AppKit supplies this provider. Stop at the URI for the QR code.
  const provider = new EventEmitter();
  provider.events = provider;
  provider.connect = async () => {
    provider.emit("display_uri", "wc:test");
    throw new Error("cancelled");
  };
  const adapter = kit.getAdapter("eip155");
  await adapter.setUniversalProvider(provider);
  const connectors = kit.getConnectors();
  assert.deepEqual(connectors.map(({ id }) => id).sort(), [info.rdns, "injected", "walletConnect"]);
  assert.equal(connectors.find(({ id }) => id === info.rdns).provider, wallet);
  const connector = adapter.getWagmiConnector("walletConnect");
  let uri;
  connector.emitter.on("message", (message) => {
    if (message.type === "display_uri") uri = message.data;
  });
  await assert.rejects(connector.connect({}), /cancelled/u);
  assert.equal(uri, "wc:test");
});
