import assert from "node:assert/strict";
import test from "node:test";

import { DuskError } from "@dusk-network/connect";

import { rebuilding } from "./hyperlane-review.js";
import { SIGNER_MOVED, createReviewSession, notSent, sameSigner, sentActionPatch } from "./review-session.js";
import { NOT_SENT, partsOf, textOf } from "./pages.fixtures.js";
import { LATER_STEP_CANCELLED, OUTCOME_UNKNOWN_ERROR, PUBLIC_LINE, WALLET_CANCELLED, friendlyWalletError } from "./transfer-view.js";
import { reviewSheet } from "./views.js";

test("a request prepared for a closed review never fills the next one, even on the same route", async () => {
  const reviews = createReviewSession();
  const first = reviews.start({ amountLux: 1_000_000_000n, routeId: "dusk-to-dusk-evm" });
  let release;
  const filling = reviews.fill(
    first,
    () => new Promise((resolve) => (release = resolve)),
    // As the sheet does: the request goes to the review on screen.
    (request) => {
      reviews.current.request = request;
    },
  );

  // Closed while the request was being built, then reopened with another amount.
  reviews.end();
  const second = reviews.start({ amountLux: 2_000_000_000n, routeId: "dusk-to-dusk-evm" });
  release({ amountLux: 1_000_000_000n });

  assert.equal(await filling, false);
  assert.equal(second.request, undefined);
  assert.equal(reviews.current, second);
});

test("the open review gets its own request, and a failure only while it's open", async () => {
  const reviews = createReviewSession();
  const review = reviews.start({ routeId: "dusk-to-ethereum" });
  assert.equal(await reviews.fill(review, async () => "request", (request) => (review.request = request)), true);
  assert.equal(review.request, "request");

  const errors = [];
  const closing = reviews.start({ routeId: "dusk-to-ethereum" });
  const failing = reviews.fill(closing, () => Promise.reject(new Error("node down")), () => {}, (error) => errors.push(error.message));
  reviews.end();
  await failing;
  assert.deepEqual(errors, []);
  await reviews.fill(reviews.start({}), () => Promise.reject(new Error("node down")), () => {}, (error) => errors.push(error.message));
  assert.deepEqual(errors, ["node down"]);
});

test("a review can be confirmed only by the account it was opened for", () => {
  const dusk = { signer: { account: "21n5ncAbC", wallet: "dusk" } };
  assert.equal(sameSigner(dusk, "21n5ncAbC"), true);
  // Base58 tells cases apart; a switched or disconnected wallet doesn't match.
  assert.equal(sameSigner(dusk, "21n5ncabc"), false);
  assert.equal(sameSigner(dusk, ""), false);
  const evm = { signer: { account: "0xAbC0", wallet: "evm" } };
  assert.equal(sameSigner(evm, "0xabc0"), true);
  assert.equal(sameSigner(evm, "0xabc1"), false);
  // Still preparing: no account was shown yet.
  assert.equal(sameSigner({ signer: null }, "0xabc1"), true);
});

test("a sent proof records the account its review was for, not the one connected by then", () => {
  const review = { kind: "prove", signer: { account: "A", wallet: "dusk" } };
  const patch = sentActionPatch(review, "aa".repeat(32), (account) => `submitter of ${account}`);
  assert.deepEqual(patch, {
    actionError: null,
    pendingAction: "prove",
    pendingHash: "aa".repeat(32),
    proofAccount: "A",
    proofSubmitter: "submitter of A",
    stage: "prove_submitted",
  });
  assert.equal(sentActionPatch({ kind: "finalize", signer: { account: "A" } }, "h", () => "x").stage, "finalize_submitted");
});

test("a request that wasn't sent says why on the review and in the page's live region alike", () => {
  // Joost's deposit, rejected in the wallet: the live region says that, never
  // an older transfer's arrival.
  const said = [];
  const announce = (text) => said.push(text);
  const deposit = notSent({ busy: true }, { code: 4001, message: "User rejected the request." }, { announce });
  assert.deepEqual([deposit.busy, deposit.error, deposit.stale], [false, WALLET_CANCELLED, undefined]);
  // Refused after an earlier step went out: that step stands, as it says.
  const later = notSent({ busy: true, current: 1 }, { code: 4001 }, { announce: () => {} });
  assert.equal(later.error, LATER_STEP_CANCELLED);
  // The wallet came back as another account: the review can't be confirmed.
  const moved = notSent({ busy: true }, { code: "DUSK_ACCOUNT_CHANGED" }, { announce });
  assert.deepEqual([moved.error, moved.stale], [SIGNER_MOVED.dusk, true]);
  // The EVM wallet switched account while it switched chain: the same.
  const switched = notSent({ busy: true }, { code: "EVM_ACCOUNT_CHANGED" }, { announce, wallet: "evm" });
  assert.deepEqual([switched.busy, switched.error, switched.stale], [false, SIGNER_MOVED.evm, true]);
  // Anything else in plain words, naming the wallet that refused.
  notSent({}, { code: 4100 }, { announce, wallet: "evm" });
  assert.deepEqual(said, [WALLET_CANCELLED, SIGNER_MOVED.dusk, SIGNER_MOVED.evm, friendlyWalletError({ code: 4100 }, "evm")]);
});

test("a send Dusk Connect refused because Dusk Wallet changed network or account leaves the review stale, in plain words", () => {
  // As Dusk Connect refuses: nothing went to the wallet.
  const refused = (reason) => new DuskError(reason, "Wallet changed before sending", { data: { reason } });
  const said = [];
  const network = notSent({ busy: true }, refused("network_changed"), { announce: (text) => said.push(text) });
  const session = notSent({ busy: true }, refused("session_changed"), { announce: (text) => said.push(text) });
  // Nothing went out, and nothing says it did: no longer busy, stale, no transaction kept, and the same words on the review as announced.
  for (const review of [network, session]) {
    assert.deepEqual(Object.keys(review).sort(), ["busy", "error", "stale"]);
    assert.deepEqual([review.busy, review.stale], [false, true]);
    assert.match(review.error, NOT_SENT);
  }
  // Each for its own reason: the network, or the account; never the other.
  assert.match(network.error, /\bnetwork\b/iu);
  assert.doesNotMatch(network.error, /\baccounts?\b/iu);
  assert.match(session.error, /\baccounts?\b/iu);
  assert.doesNotMatch(session.error, /\bnetwork\b/iu);
  assert.deepEqual(said, [network.error, session.error]);
  // Each said as itself, never as Dusk Connect's own words, also when it refused while connecting, outside a review.
  for (const words of [network.error, session.error, friendlyWalletError(refused("session_changed"))]) assert.ok(words && words !== "Wallet changed before sending", words);
  assert.notEqual(network.error, session.error);
  // Any other refusal leaves the review as it was.
  assert.equal(notSent({ busy: true }, new DuskError("internal", "Wallet network changed", { data: { reason: "other" } }), { announce: () => {} }).stale, undefined);

  // Post-dispatch popup disconnect (outcome_unknown) marks the review stale so Confirm can't be blindly re-clicked,
  // and never claims "nothing was sent".
  const unknownSaid = [];
  const unknown = notSent(
    { busy: true },
    new DuskError("outcome_unknown", "Lost connection", { code: 4900, data: { reason: "outcome_unknown", method: "dusk_sendTransaction", requestId: "req-9" } }),
    { announce: (text) => unknownSaid.push(text) },
  );
  assert.deepEqual([unknown.busy, unknown.stale, unknown.error], [false, true, OUTCOME_UNKNOWN_ERROR]);
  assert.deepEqual(unknownSaid, [OUTCOME_UNKNOWN_ERROR]);
  assert.doesNotMatch(unknown.error, NOT_SENT);

  // Uncertainty with a conflicting 4001 code or cause MUST show OUTCOME_UNKNOWN_ERROR on step 1 AND step 2 (never "Cancelled").
  for (const current of [0, 1]) {
    for (const err of [
      new DuskError("outcome_unknown", "Uncertain", {
        code: 4900,
        submission: "unknown",
        data: { reason: "outcome_unknown", sent: "unknown" },
        cause: { code: 4001, message: "User rejected" },
      }),
      { code: 4001, message: "User rejected", data: { sent: "unknown" } },
    ]) {
      const rev = notSent({ busy: true, current }, err, { announce: () => {} });
      assert.deepEqual([rev.busy, rev.stale, rev.error], [false, true, OUTCOME_UNKNOWN_ERROR]);
    }
  }
});

test("Confirm takes no click in the moment a review comes up, nor its next step, and takes one half a second on", () => {
  let now = 1_000;
  const reviews = createReviewSession({ now: () => now });
  // Review pressed twice: the second click lands on Confirm as the sheet opens.
  reviews.start({ routeId: "ethereum-to-dusk" });
  assert.equal(reviews.confirmable, false);
  now += 499;
  assert.equal(reviews.confirmable, false);
  now += 1;
  assert.equal(reviews.confirmable, true);

  // The approval went through: step 2's Confirm, where the first one was, waits again.
  reviews.stepShown();
  assert.equal(reviews.confirmable, false);
  now += 500;
  assert.equal(reviews.confirmable, true);

  // A review opened again starts over.
  reviews.end();
  reviews.start({ routeId: "dusk-evm-to-dusk" });
  assert.equal(reviews.confirmable, false);
});

test("a step that couldn't be prepared stops saying it's being prepared; built again, as when its fee moved, it says so until it's ready", async () => {
  let now = 0;
  const reviews = createReviewSession({ now: () => now });
  const EVM = "0x75685f9D88749B583732B40d56fe007cD404b72D";
  const review = reviews.start({
    checks: [],
    current: 0,
    error: "",
    feeRows: [],
    privacy: PUBLIC_LINE,
    receive: { account: EVM, amount: "25", chain: "ethereum", full: true, unit: "EURd", where: "Sepolia" },
    send: { account: "21n5nc…fMMLNz", amount: "25", chain: "dusk", unit: "EURd", where: "Dusk" },
    steps: [{ confirmLabel: "Send 25 EURd", kind: "send", ready: false, title: "Send from Dusk", wait: "Preparing…", walletName: "Dusk Wallet" }],
    sub: "",
  });
  // The sheet as the page draws it from the review.
  const sheet = () =>
    reviewSheet({ ...review, canConfirm: false, confirmLabel: review.steps[review.current].confirmLabel, steps: review.steps.map((step, index) => ({ ...step, current: index === review.current })) });
  const waits = () => partsOf(sheet(), "waiting").map(textOf);
  now = 1_000;
  assert.deepEqual(waits(), ["Preparing…"]);

  // The node didn't answer: why shows, and no wait beside it; there's nothing to confirm.
  assert.equal(await reviews.fill(review, () => Promise.reject(new Error("The node didn't answer")), () => {}, (error) => (review.error = error.message)), false);
  assert.deepEqual(waits(), []);
  assert.deepEqual(partsOf(sheet(), "message").map(textOf), ["The node didn't answer"]);
  assert.equal(reviews.confirmable, false);

  // Built again, as when its fee moved: its wait shows until the request is ready.
  rebuilding(review);
  let release;
  const again = reviews.fill(review, () => new Promise((resolve) => (release = resolve)), (request) => {
    review.request = request;
    review.steps[0] = { ...review.steps[0], ready: true };
  });
  assert.deepEqual(waits(), [review.steps[0].wait]);
  release({ fee: 1n });
  assert.equal(await again, true);
  assert.deepEqual(waits(), []);
  assert.equal(reviews.confirmable, true);
});
