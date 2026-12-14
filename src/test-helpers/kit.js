// What the tests share that reads none of the page's settings: the accounts
// they name, the settings a test's network is loaded with, and their waits.

import { networks } from "@dusk-network/networks";

// Two Dusk accounts no network's file names: the one most tests connect, and another.
export const ACCOUNT = "21n5ncyuJkRr9JRoxvWRLMcqcWxmVSSLdefDMTwQeNyZZikU5dcXuawf9kNuG1CxFvz32oBM965PQ2PCcWrwX8YX9a7fqaaQ6fabDhxW5mveEyAt4LgdY3KLH9iKtSfMMLNz";
export const OTHER = "213qXNRaEAXrgJTFxXsPMeFasiEtPVJwZ3x2wKgZog2kXtXE7ovGRFfn1spfKBU4AUitAS91nM5T7HSvwRiyYCHLRaTTnJQbZn1TKnDySEiKZxX8vyodtWorbMuybDV5JJ9Y";
// Two accounts the networks' files name: mainnet's BSC and testnet's BSC test chain bridge accounts.
export const MAINNET_BSC_BRIDGE_ACCOUNT = networks.mainnet.routes.services[0].account;
export const TESTNET_BSC_BRIDGE_ACCOUNT = networks.testnet.routes.services[0].account;
// Testnet's live Hyperlane transfers: the Dusk account that sent them, and its Sepolia address.
export const LIVE_ACCOUNT = "xGX8tZ9zvamEVKM9vb8GeUQ3xihLd7fQP4w3RSZMD1R61YasXZsgRYRmjStAePvqd4ykZ3mGQhk76e4rvRQ35U2fdS1NGJEvxzKYjB8fD9zShiYphcMmgL6LowdnTzQjkw9";
export const LIVE_EVM = "0x8A51d0619286d937699D85c1a2c88D67A5a1B75d";

/** DuskEVM's contracts on Dusk, where a test's network needs some and any three IDs do. */
export const DUSKEVM = {
  VITE_DUSKEVM_DISPUTE_GAME_FACTORY_CONTRACT_ID: "33".repeat(32),
  VITE_DUSKEVM_L1_STANDARD_BRIDGE_CONTRACT_ID: "11".repeat(32),
  VITE_DUSKEVM_OPTIMISM_PORTAL_CONTRACT_ID: "22".repeat(32),
};

/** Lets what's under way go on: a turn of the event loop. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A Dusk transaction's page on testnet's explorer. */
export const DUSK_TX = (hash) => `https://explorer.testnet.dusk.network/transactions/transaction?id=${hash}`;

/** A receipt with its Details opened, as a press on Details shows them. */
export const opened = (page) => page.replace(/<details(?![^>]*\bopen\b)/gu, "<details open");
