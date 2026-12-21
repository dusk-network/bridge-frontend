import assert from "node:assert/strict";
import test from "node:test";

import { encodeU32, encodeU64 as u64 } from "@dusk-network/contracts/codecs";
import { driverJson } from "@dusk-network/contracts/driver";
import { WithdrawalError } from "@dusk-network/protocols/duskevm-withdrawals";
import { networks } from "@dusk-network/networks";
import { evmAddressOf } from "@dusk-network/protocols/duskevm";
import { encodeAbiParameters, keccak256, toHex, toRlp } from "viem";

import { buildContractCallRequest } from "./dusk-wallet.js";
import { WITHDRAWAL_GAS_REFUSAL } from "./gas.js";
import { NOT_A_DUSK_WITHDRAWAL, PROVED_BY_ANOTHER_ACCOUNT, createPageWithdrawals, inWords } from "./withdrawals.js";
import { TIP, TX, fetchPortal, messagePassedLog, portalDriver, receiptOf, u256, withdrawalInput } from "./withdrawals.fixtures.js";
import { cfg, profile } from "./test-helpers/profiles.js";

const { anchor_state_registry: REGISTRY, dispute_game_factory: FACTORY, optimism_portal: PORTAL } = networks.testnet.duskEvm.contracts;
const HUB = "d5".repeat(32);
// Whom the fixture's withdrawal pays.
const PAID = "213qXNRaEAXrgJTFxXsPMeFasiEtPVJwZ3x2wKgZog2kXtXE7ovGRFfn1spfKBU4AUitAS91nM5T7HSvwRiyYCHLRaTTnJQbZn1TKnDySEiKZxX8vyodtWorbMuybDV5JJ9Y";
const ME = `0x${"2c".repeat(20)}`;
const GAME = Array(20).fill(0x6f);
const L2 = Number(BigInt(messagePassedLog.blockNumber)) + 100;
const BLOCK = { hash: keccak256(toHex("block")), stateRoot: keccak256(toHex("state")) };
const STORAGE = keccak256(toHex("message passer"));
const NODES = [toRlp(["0x20", "0x01"])];
const ZERO = `0x${"00".repeat(32)}`;
const ROOT = keccak256(encodeAbiParameters(Array(4).fill({ type: "bytes32" }), [ZERO, BLOCK.stateRoot, STORAGE, BLOCK.hash]));
const bytes = (hex) => Array.from(Buffer.from(hex.slice(2), "hex"));
const driver = await portalDriver();

/**
 * Testnet's 1,008 DUSK withdrawal, proved by `ME` (`provenAt`, in the
 * contracts' time) against a game resolved for the defender long ago, or not
 * proved (0n); one covering game to prove against. `asked` keeps whose
 * proof each check read.
 */
function chain({ provenAt = 45_252_320n } = {}) {
  const asked = [];
  // One factory result with a 32-byte extra-data prefix, then its two vector headers.
  const latest = Uint8Array.of(...u256(L2), ...u256(0), ...Array(12).fill(0), ...GAME, ...bytes(ROOT), ...u64(45_250_000),
    ...encodeU32(2 ** 32 - 136), ...encodeU32(32), ...encodeU32(2 ** 32 - 112), ...encodeU32(1));
  const answers = {
    [FACTORY.contractId]: {
      findLatestGames: () => latest,
      gameAtIndex: () => [...u64(45_250_000), ...encodeU32(8), ...GAME],
      gameContractId: () => bytes(`0x${HUB}`),
      gameCount: () => u256(1),
      gameMetadataAtIndex: () => [...bytes(ROOT), ...u256(0), ...u256(L2), ...encodeU32(2 ** 32 - 96), ...encodeU32(0)],
      virtualGameHubId: () => bytes(`0x${HUB}`),
    },
    [HUB]: { createdAtForGame: () => u64(45_250_000), maxClockDuration: () => u64(302_400), resolvedAtForGame: () => u64(45_555_010), statusForGame: () => Uint8Array.of(2) },
    [PORTAL.contractId]: {
      checkWithdrawal: () => [],
      disputeGameBlacklist: () => [0],
      disputeGameFinalityDelaySeconds: () => u256(302_400),
      finalizedWithdrawals: () => [0],
      numProofSubmitters: () => u256(provenAt ? 1 : 0),
      proofMaturityDelaySeconds: () => u256(604_800),
      provenWithdrawals: (input) => {
        assert.equal(input.length, 52);
        const who = input.slice(32);
        asked.push(`0x${Buffer.from(who).toString("hex")}`);
        return [...(provenAt ? GAME : Array(20).fill(0)), 0, 0, 0, 0, ...u64(provenAt)];
      },
      respectedGameType: () => encodeU32(8),
    },
    [REGISTRY.contractId]: { isGameProper: () => Uint8Array.of(1), isGameRespected: () => Uint8Array.of(1), respectedGameTypeUpdatedAt: () => u64(0) },
  };
  const fetch = async (url, init) => {
    const [, id, fn] = /\/on\/contracts:([0-9a-f]{64})\/(\w+)$/u.exec(String(url));
    return new Response(Uint8Array.from(answers[id][fn](init.body)));
  };
  const rpc = async (_network, method) =>
    ({
      eth_getBlockByNumber: BLOCK,
      eth_getProof: { storageHash: STORAGE, storageProof: [{ proof: NODES }] },
      eth_getTransactionReceipt: receiptOf(messagePassedLog),
    })[method];
  const node = { gasPrice: async () => 2n, latestBlock: async () => TIP };
  const loaded = [];
  const fetchDriver = async (url) => {
    loaded.push(url);
    return fetchPortal(url);
  };
  return { asked, fetch, fetchDriver, loaded, maxBatch: 64, node, rpc };
}

test("a claim is the call the package checked, at the gas price the page quoted", async () => {
  const setup = chain();
  const withdrawals = createPageWithdrawals(cfg, setup);

  const { claim, decoded, request } = await withdrawals.request("finalize", TX, { price: 1n, submitter: ME });

  // The withdrawal as the Portal's driver encodes it, as the page sent it before.
  assert.deepEqual(request.fnArgs, driver.encodeInputFn("finalizeWithdrawalTransaction", driverJson(withdrawalInput(messagePassedLog))));
  assert.deepEqual(
    { ...request, fnArgs: undefined },
    {
      contractId: PORTAL.contractId,
      display: { label: "Claim a DuskEVM withdrawal" },
      fnArgs: undefined,
      fnName: "finalizeWithdrawalTransaction",
      gas: { limit: "101000000", price: "1" },
    },
  );
  assert.deepEqual([claim, decoded.amountWei, decoded.recipient.account], [null, 1_008n * 10n ** 18n, PAID]);
  // It sends no DUSK: Dusk Wallet gets no deposit at all.
  assert.equal("deposit" in buildContractCallRequest(request), false);
  // Without a quoted price, the node's.
  assert.equal((await withdrawals.request("finalize", TX, { submitter: ME })).request.gas.price, "2");
  assert.deepEqual(setup.loaded, []);
});

test("a proof says when it can be claimed, and is the package's checked call", async () => {
  const setup = chain({ provenAt: 0n });
  const withdrawals = createPageWithdrawals(cfg, setup);
  await withdrawals.status(TX, { submitter: ME });
  assert.deepEqual(setup.loaded, []);

  const { claim, decoded, request } = await withdrawals.request("prove", TX, { price: 1n, submitter: ME });

  assert.deepEqual(setup.loaded, [cfg.duskEvm.optimismPortalDriver.url]);
  const proof = { latest_blockhash: bytes(BLOCK.hash), message_passer_storage_root: bytes(STORAGE), state_root: bytes(BLOCK.stateRoot), version: bytes(ZERO) };
  assert.deepEqual(request.fnArgs, driver.encodeInputFn("proveWithdrawalTransaction", driverJson([withdrawalInput(messagePassedLog), u256(0), proof, NODES.map(bytes)])));
  assert.deepEqual([request.fnName, request.display.label, request.gas], ["proveWithdrawalTransaction", "Prove a DuskEVM withdrawal", { limit: "101000000", price: "1" }]);
  assert.deepEqual([decoded.kind, decoded.disputeGameIndex, decoded.recipient.account], ["prove", 0n, PAID]);
  // Its game resolved long ago: claimable exactly the Portal's maturity after it's proved.
  assert.deepEqual(claim, { at: (TIP.timestamp + 604_800) * 1_000, exact: true, overdue: false });
});

test("a proof uses the deployment's Portal URL and refuses bytes that do not match its pin", async () => {
  const url = "https://drivers.example/portal.wasm";
  const custom = profile("testnet", {
    VITE_DUSKEVM_OPTIMISM_PORTAL_DATA_DRIVER_URL: url,
    VITE_DUSKEVM_OPTIMISM_PORTAL_DATA_DRIVER_SHA256: "00".repeat(32),
  });
  const fetched = [];
  const withdrawals = createPageWithdrawals(custom, {
    ...chain({ provenAt: 0n }),
    fetchDriver: async (target) => {
      fetched.push(target);
      return fetchPortal(cfg.duskEvm.optimismPortalDriver.url);
    },
  });
  await assert.rejects(withdrawals.request("prove", TX, { submitter: ME }), /SHA-256 mismatch/u);
  assert.deepEqual(fetched, [url]);
});

test("a check is for the account given, else Dusk Wallet's, else the withdrawal's recipient's", async () => {
  const setup = chain();
  const wallet = `0x${"3d".repeat(20)}`;
  let connected = null;
  const withdrawals = createPageWithdrawals(cfg, { ...setup, connected: () => connected });

  await withdrawals.status(TX);
  connected = wallet;
  await withdrawals.status(TX);
  await withdrawals.status(TX, { submitter: ME });
  // A proof or claim is the reviewed account's, whoever Dusk Wallet shows.
  await withdrawals.request("finalize", TX, { submitter: ME });

  assert.deepEqual(setup.asked, [evmAddressOf(PAID).toLowerCase(), wallet, ME, ME]);
});

test("a proof or claim the package refuses says why in the page's words", async () => {
  const words = (code, options) => inWords(new WithdrawalError(code, undefined, options)).message;
  const status = (stage, more = {}) => ({ stage, ...more });

  // Through the page: more gas than the bound allows, as transfer-view expects it.
  const bounded = createPageWithdrawals({ ...cfg, gasLimitUpper: 100_999_999n }, chain());
  await assert.rejects(bounded.request("finalize", TX, { submitter: ME }), { message: WITHDRAWAL_GAS_REFUSAL });

  assert.equal(words("claimed"), "This withdrawal is already claimed.");
  assert.equal(words("not-a-withdrawal"), NOT_A_DUSK_WITHDRAWAL);
  assert.equal(words("proven", { status: status("ready_to_finalize") }), "This account already proved this withdrawal. You can claim it now.");
  assert.equal(words("proven", { status: status("proven_waiting", { reason: "game-in-progress" }) }), "This account already proved this withdrawal. Claim it once the waiting period ends.");
  assert.equal(words("proven", { status: status("proven_waiting", { proofRejected: true, reason: "proof-rejected" }) }), "The existing proof was rejected, but no replacement output proposal is available yet.");
  assert.equal(words("no-proof", { reason: "no-games" }), "No dispute games have been proposed yet.");
  assert.equal(words("no-proof", { reason: "no-output" }), "No finalized output proposal covering this withdrawal is ready yet.");
  assert.equal(words("not-ready", { status: status("proven_waiting", { reason: "game-in-progress" }) }), "The proof is accepted. Its dispute game is still in progress.");
  assert.equal(words("not-ready", { status: status("proven_waiting", { reason: "portal-refuses" }) }), "The Portal doesn't take the claim yet.");
  assert.equal(words("not-ready", { status: status("ready_to_prove", { provenByOther: true }) }), PROVED_BY_ANOTHER_ACCOUNT);
  assert.equal(words("bad-call"), "The request didn't match this withdrawal, so it wasn't sent.");
  // Anything else is the error as it came.
  const other = new Error("The node is busy");
  assert.equal(inWords(other), other);
});

test("a check keeps the receipt it read, as it was: what a reverted withdrawal paid comes from the one that showed it", async () => {
  const reverted = { ...receiptOf(messagePassedLog), effectiveGasPrice: "0x2541b2640", gasUsed: "0x21cc7", status: "0x0" };
  const fake = chain();
  let reads = 0;
  const rpc = async (network, method, params) => {
    if (method !== "eth_getTransactionReceipt") return fake.rpc(network, method, params);
    reads += 1;
    return reverted;
  };
  const withdrawals = createPageWithdrawals(cfg, { ...fake, rpc });
  assert.equal(withdrawals.receiptOf(TX), null);
  await assert.rejects(withdrawals.status(TX), { code: "failed" });
  assert.equal(withdrawals.receiptOf(TX.toUpperCase().replace("0X", "0x")), reverted);
  assert.equal(reads, 1);
});
