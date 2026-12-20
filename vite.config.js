import { defineConfig } from "vite";

import { contentSecurityPolicy } from "./scripts/csp.js";

// Preserve window.opener for the cross-origin Dusk Web Wallet popup transport
// (`dusk.connect.popup` v1) in local dev and preview, matching `deploy/headers`.
const DEV_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
};

// The built page carries its Content-Security-Policy, for the settings it's
// built with (scripts/csp.js), wherever it's served.
export default defineConfig({
  plugins: [contentSecurityPolicy()],
  // Vite follows Reown's connector imports even with Base and Coinbase
  // disabled. Only Safe comes from it here. Injected uses @wagmi/core and
  // WalletConnect uses Reown's own connector.
  resolve: { alias: [{ find: /^@wagmi\/connectors$/, replacement: "@wagmi/connectors/safe" }] },
  preview: { headers: DEV_HEADERS },
  server: { headers: DEV_HEADERS },
});
