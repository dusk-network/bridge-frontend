#!/usr/bin/env node
// Check the compiled Hyperlane routes against the original deployment record.
//
//   node scripts/check-hyperlane-book.mjs <deployment.json> [testnet]

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { compileDeployment } from "@dusk-network/networks";

const [recordPath, network = "testnet"] = process.argv.slice(2);
if (!recordPath) {
  console.error("Usage: node scripts/check-hyperlane-book.mjs <deployment.json> [testnet]");
  process.exit(2);
}

const raw = readFileSync(recordPath);
const record = JSON.parse(raw.toString("utf8"));
const deployment = compileDeployment(network);
const { chain, dusk, evm, source, tokens } = deployment.hyperlane;
const native = tokens.find((token) => !token.token);
const book = {
  evm_chain: deployment.routes.chains[chain].name.toLowerCase(),
  evm_domain: evm.domain,
  dusk_domain: dusk.domain,
  evm: { mailbox: evm.mailbox, token: native.evmToken },
  dusk: { igp: dusk.interchainGasPaymaster, mailbox: dusk.mailbox, warp_native: native.route },
  token_routes: Object.fromEntries(tokens.filter((each) => each.token).map(({ decimals, evmToken, name, route, symbol, token }) =>
    [symbol, { decimals, dusk: { route, token }, evm: { token: evmToken }, name, symbol }],
  )),
};

const differences = [];
function compare(expected, actual, path) {
  if (expected && typeof expected === "object") {
    for (const [key, value] of Object.entries(expected)) compare(value, actual?.[key], `${path}.${key}`);
    return;
  }
  const same = typeof expected === "string" && typeof actual === "string" ? expected.toLowerCase() === actual.toLowerCase() : expected === actual;
  if (!same) differences.push(`${path}: the book has ${JSON.stringify(expected)}, the record ${JSON.stringify(actual)}`);
}
compare(book, record, "");

const sha256 = createHash("sha256").update(raw).digest("hex");
if (sha256 !== source.sha256) console.log(`The record has changed since the book was read (${source.read}): sha256 ${sha256}.`);
if (differences.length) {
  console.error(differences.join("\n"));
  process.exit(1);
}
console.log(`Every value in the ${network} book is the record's.`);
