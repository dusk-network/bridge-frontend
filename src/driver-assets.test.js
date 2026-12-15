import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

import { createDriverLoader, driverJson } from "@dusk-network/contracts/driver";
import { networks } from "@dusk-network/networks";
import { toHex } from "@dusk-network/primitives";

import { cfg } from "./test-helpers/profiles.js";

const read = (url) => readFile(new URL(`../public${url}`, import.meta.url));
const portal = cfg.duskEvm.optimismPortalDriver;

test("the only bundled driver is the pinned Portal proof encoder", async () => {
  const { file, sha256 } = networks.testnet.duskEvm.drivers.optimismPortal;
  assert.deepEqual(await readdir(new URL("../public/drivers/", import.meta.url)), [file]);
  assert.equal(sha256, "9220bf0e96f8d1d20ae8c56459c75d402045bb0fa63851b9413c7db57749b360");
  assert.deepEqual(portal, { sha256, url: `/drivers/${file}` });
  assert.equal(createHash("sha256").update(await read(portal.url)).digest("hex"), sha256);
});

test("a driver is only run when it matches its pinned hash", async () => {
  const fetch = async (url) => new Response(await read(url));
  const load = createDriverLoader({ fetch });

  const driver = await load(portal.url, portal.sha256);
  assert.equal(toHex(driver.encodeInputFn("finalizedWithdrawals", driverJson(Array(32).fill(7)))), "07".repeat(32));
  await assert.rejects(load(portal.url, "00".repeat(32)), /SHA-256 mismatch/u);
  // Nor without a pin to check it against (omitted, undefined, or empty).
  await assert.rejects(load(portal.url), /sha256 must be 64 hex digits/u);
  await assert.rejects(load(portal.url, undefined), /sha256 must be 64 hex digits/u);
  await assert.rejects(load(portal.url, ""), /sha256 must be 64 hex digits/u);
});
