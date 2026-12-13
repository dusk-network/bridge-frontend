import assert from "node:assert/strict";
import test from "node:test";

import { DuskError, isDuskError } from "@dusk/connect";

import {
  DUSK_ACCOUNT_CHANGED,
  buildContractCallRequest,
  buildTransferRequest,
  createDuskConnection,
  disconnectDusk,
  isOutcomeUnknownError,
  isRecoverableDuskSessionError,
  prepareDuskGesture,
  sendDuskContractCall,
  sendDuskTransfer,
  useDuskWallet,
} from "./dusk-wallet.js";
import { notSent } from "./review-session.js";

test("native bridge value is attached as a contract deposit, with the call's gas", () => {
  const request = buildContractCallRequest({
    contractId: "11".repeat(32),
    depositLux: 42n,
    display: { label: "Bridge" },
    fnArgs: new Uint8Array([1, 255]),
    fnName: "depositETHToWithValue",
    gas: { limit: 5_000_000n, price: 1n },
  });
  assert.equal(request.deposit, "42");
  assert.equal(request.fnArgs, "0x01ff");
  assert.equal(request.contractId, `0x${"11".repeat(32)}`);
  assert.deepEqual(request.gas, { limit: "5000000", price: "1" });
  assert.equal("amount" in request, false);
  assert.equal("chainId" in request, false);
});

test("a transfer is public and carries its memo", () => {
  assert.deepEqual(buildTransferRequest({ amountLux: 5n, memo: "0xabc", to: "acct" }), {
    amount: "5",
    memo: "0xabc",
    privacy: "public",
    to: "acct",
  });
});

test("only a refused locked-session request is safe to retry", () => {
  const unknown = new DuskError("outcome_unknown", "Lost connection", { code: 4900, data: { reason: "outcome_unknown", method: "dusk_sendTransaction", requestId: "req-1" } });
  assert.equal(isRecoverableDuskSessionError({ code: 4100 }), true);
  assert.equal(isRecoverableDuskSessionError({ code: 4900 }), false);
  assert.equal(isRecoverableDuskSessionError(unknown), false);
  assert.equal(isOutcomeUnknownError(unknown), true);
  assert.equal(isOutcomeUnknownError({ code: 4900, data: { reason: "outcome_unknown" } }), true);
  assert.equal(isOutcomeUnknownError({ code: 4900, data: { reason: "popup_closed" } }), false);
  assert.equal(isRecoverableDuskSessionError({ code: 4001 }), false);
  assert.equal(isRecoverableDuskSessionError(new Error("failed")), false);
});

const connectedState = (account, chainId = "dusk:2") => ({
  providers: [{ name: "Dusk Wallet", rdns: "network.dusk.wallet", transport: "extension", uuid: "ext-1" }],
  selectedProvider: { name: "Dusk Wallet", rdns: "network.dusk.wallet", transport: "extension", uuid: "ext-1" },
  preferredProviderMissing: false,
  ready: true,
  capabilities: null,
  session: account
    ? { status: "connected", profile: { account, profileId: "p0" }, profiles: [{ account, profileId: "p0" }], network: { chainId } }
    : { status: "disconnected" },
});

test("an outcome_unknown disconnect after send dispatch is never retried in withDuskSession", async () => {
  let transferAttempts = 0;
  let callAttempts = 0;
  let reconnects = 0;
  const unknown = () => new DuskError("outcome_unknown", "Lost connection", { code: 4900, data: { reason: "outcome_unknown", method: "dusk_sendTransaction", requestId: "req-42" } });
  useDuskWallet({
    connect: async () => {
      reconnects += 1;
    },
    ensureChain: async () => ({ chainId: "dusk:2" }),
    refresh: async () => {},
    sendTransaction: async (tx) => {
      if (tx.kind === "contract_call") callAttempts += 1;
      else transferAttempts += 1;
      throw unknown();
    },
    state: connectedState("A"),
  });
  await assert.rejects(
    sendDuskTransfer({ amountLux: 1n, memo: "m", to: "B" }, { account: "A", chainId: "dusk:2" }),
    (error) => isDuskError(error, "outcome_unknown") && error.code === 4900 && error.data?.reason === "outcome_unknown",
  );
  await assert.rejects(
    sendDuskContractCall(
      { contractId: "11".repeat(32), fnArgs: new Uint8Array([1]), fnName: "deposit", gas: { limit: 1n, price: 1n } },
      { account: "A", chainId: "dusk:2" },
    ),
    (error) => isDuskError(error, "outcome_unknown") && error.code === 4900 && error.data?.reason === "outcome_unknown",
  );
  assert.deepEqual([transferAttempts, callAttempts, reconnects], [1, 1, 0]);
});

test("a locked session's retry goes only to the account the request was made for", async () => {
  const wallet = (afterReconnect, authorized = true) => {
    const sent = [];
    let locked = authorized;
    const fake = {
      state: connectedState(authorized ? "A" : null),
      refresh: async () => {},
      ensureChain: async () => ({ chainId: "dusk:2" }),
      connect: async () => {
        fake.state = connectedState(afterReconnect);
      },
      sendTransaction: async () => {
        sent.push(fake.state.session.profile.account);
        if (locked) {
          locked = false;
          throw Object.assign(new Error("locked"), { code: 4100 });
        }
        return { hash: "h" };
      },
    };
    useDuskWallet(fake);
    return sent;
  };
  const request = { amountLux: 1n, memo: "m", to: "B" };
  const same = wallet("A");
  assert.deepEqual(await sendDuskTransfer(request), { hash: "h" });
  assert.deepEqual(same, ["A", "A"]);
  // The reconnect came back as another profile: nothing is sent as it.
  const switched = wallet("B");
  await assert.rejects(sendDuskTransfer(request), { code: "DUSK_ACCOUNT_CHANGED", message: DUSK_ACCOUNT_CHANGED });
  assert.deepEqual(switched, ["A"]);
  // Reviewed for A, but the wallet had lapsed and connects as B: not sent.
  const lapsed = wallet("B", false);
  await assert.rejects(sendDuskTransfer(request, { account: "A" }), { code: "DUSK_ACCOUNT_CHANGED" });
  assert.deepEqual(lapsed, []);
  const kept = wallet("A");
  assert.deepEqual(await sendDuskTransfer(request, { account: "A" }), { hash: "h" });
  assert.deepEqual(kept, ["A", "A"]);
});

// ---------------------------------------------------------------------------
// The page's Dusk Connect (the real package) with wallet extensions stood in
// for: each answers discovery on `window` and the requests the page makes.
// ---------------------------------------------------------------------------

const ALICE = "qxwSidLBa1rJ74ngfP4GUCaNsAYjMboDPHzbmiVEMmNNK26hVkYe8QccH6ipYdVRsUDnx9QS1KBeu8ZoMDFpXJJE6YCcHy2AykvJ7eEAGc7PGDgCZFV5YJBxzukADkQ2Bgr";
const BOB = "21n5ncyuJkRr9JRoxvWRLMcqcWxmVSSLdefDMTwQeNyZZikU5dcXuawf9kNuG1CxFvz32oBM965PQ2PCcWrwX8YX9a7fqaaQ6fabDhxW5mveEyAt4LgdY3KLH9iKtSfMMLNz";

/** A page load: a window the wallets announce themselves on, and storage that lasts across loads where given. */
function openPage({ storage = null } = {}) {
  globalThis.window = Object.assign(new EventTarget(), {
    clearTimeout: (id) => globalThis.clearTimeout(id),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  });
  if (storage) globalThis.localStorage = storage;
  else delete globalThis.localStorage;
  useDuskWallet(null);
}

function webStorage() {
  const items = new Map();
  return { getItem: (key) => items.get(key) ?? null, removeItem: (key) => items.delete(key), setItem: (key, value) => items.set(key, String(value)) };
}

/**
 * A wallet extension: `account` is its profile once the site is connected,
 * with `profileName` as its .dusk name. `during(method, wallet)` runs while a
 * request is answered; `stall` leaves its reads unanswered.
 */
function installWallet({ account = ALICE, during, name = "Dusk Wallet", profileName, rdns = "network.dusk.wallet", stall = false } = {}) {
  const listeners = new Map();
  const wallet = {
    authorized: false,
    emit: (event, payload) => (listeners.get(event) ?? []).forEach((fn) => fn(payload)),
    sent: [],
  };
  const profiles = () => (wallet.authorized ? [{ account, profileId: "profile:0", ...(profileName ? { name: profileName } : {}) }] : []);
  const provider = {
    chainId: "dusk:2",
    isDusk: true,
    get isAuthorized() {
      return wallet.authorized;
    },
    get profiles() {
      return profiles();
    },
    off: (event, fn) => listeners.set(event, (listeners.get(event) ?? []).filter((item) => item !== fn)),
    on: (event, fn) => listeners.set(event, [...(listeners.get(event) ?? []), fn]),
    async request({ method, params }) {
      if (stall && ["dusk_chainId", "dusk_getCapabilities", "dusk_profiles"].includes(method)) return new Promise(() => {});
      await during?.(method, wallet);
      if (method === "dusk_getCapabilities") return { chainId: "dusk:2", methods: [], nodeUrl: "https://testnet.nodes.dusk.network", provider: rdns };
      if (method === "dusk_chainId") return "dusk:2";
      if (method === "dusk_profiles") return profiles();
      if (method === "dusk_requestProfiles") {
        wallet.authorized = true;
        return profiles();
      }
      if (method === "dusk_disconnect") {
        wallet.authorized = false;
        return true;
      }
      if (method === "dusk_switchNetwork") return null;
      if (method === "dusk_sendTransaction") {
        wallet.sent.push(params);
        return { hash: "ab".repeat(32) };
      }
      throw Object.assign(new Error(`Unsupported: ${method}`), { code: 4200 });
    },
  };
  const info = { icon: "", name, rdns, uuid: `${rdns}:${Math.random()}` };
  window.addEventListener("dusk:requestProvider", () => window.dispatchEvent(new CustomEvent("dusk:announceProvider", { detail: { info, provider } })));
  return wallet;
}

test("with two Dusk wallets installed, Connect asks which one, and the page keeps to it on the next visit", async () => {
  const storage = webStorage();
  openPage({ storage });
  installWallet();
  const pie = installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" });
  const dusk = await createDuskConnection();
  // Neither is taken on the page's behalf: extensions and Dusk Web Wallet are offered, in transport order.
  assert.deepEqual(
    dusk.choices.map(({ name, rdns, transport }) => [name, rdns, transport ?? "extension"]),
    [
      ["Dusk Wallet", "network.dusk.wallet", "extension"],
      ["Piewallet", "com.piewallet", "extension"],
      ["Dusk Web Wallet", "network.dusk.web-wallet", "web"],
    ],
  );
  assert.equal(dusk.state.session.status, "disconnected");
  await dusk.connect(dusk.choices.find((choice) => choice.name === "Piewallet").id);
  assert.equal(dusk.state.session.profile.account, BOB);
  assert.equal(pie.authorized, true);
  assert.deepEqual(dusk.choices, []);

  // The next visit, with both still installed: the one chosen, without asking.
  openPage({ storage });
  installWallet();
  installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" }).authorized = true;
  const again = await createDuskConnection();
  assert.deepEqual(again.choices, []);
  assert.equal(again.state.session.profile.account, BOB);
  await again.connect();
  assert.equal(again.state.session.profile.account, BOB);
});

const pick = (connection, name) => connection.choices.find((choice) => choice.name === name).id;

test("with two wallets, a connection cancelled in the wallet leaves the choice open: Connect asks again, also on the next visit", async () => {
  const refuse = (method) => {
    if (method === "dusk_requestProfiles") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
  };
  const storage = webStorage();
  openPage({ storage });
  installWallet({ during: refuse });
  installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" });
  const dusk = await createDuskConnection();
  await assert.rejects(dusk.connect(pick(dusk, "Dusk Wallet")), { code: 4001 });
  // Nothing connected: the next Connect offers all wallets again.
  assert.deepEqual(dusk.choices.map(({ name }) => name), ["Dusk Wallet", "Piewallet", "Dusk Web Wallet"]);

  openPage({ storage });
  installWallet({ during: refuse });
  installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" });
  const next = await createDuskConnection();
  assert.deepEqual(next.choices.map(({ name }) => name), ["Dusk Wallet", "Piewallet", "Dusk Web Wallet"]);
  await next.connect(pick(next, "Piewallet"));
  assert.equal(next.state.session.profile.account, BOB);
  assert.deepEqual(next.choices, []);
});

test("with two wallets, one that rejects when chosen leaves the choice open, also after a reload", async () => {
  const storage = webStorage();
  openPage({ storage });
  installWallet({
    during: (method) => {
      if (method === "dusk_requestProfiles") throw Object.assign(new Error("Timed out"), { code: 4900, data: { reason: "request_timeout" } });
    },
  });
  installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" });
  const dusk = await createDuskConnection();
  await assert.rejects(dusk.connect(pick(dusk, "Dusk Wallet")), (err) => isDuskError(err, "timeout"));
  assert.deepEqual(dusk.choices.map(({ name }) => name), ["Dusk Wallet", "Piewallet", "Dusk Web Wallet"]);

  // Reloaded, with Dusk Wallet answering again: still not taken for you.
  openPage({ storage });
  installWallet();
  installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" });
  const next = await createDuskConnection();
  assert.deepEqual(next.choices.map(({ name }) => name), ["Dusk Wallet", "Piewallet", "Dusk Web Wallet"]);
});

test("a wallet chosen before that's gone isn't swapped for the one installed now: Connect asks", async () => {
  const storage = webStorage();
  openPage({ storage });
  installWallet();
  installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" });
  const before = await createDuskConnection();
  await before.connect(before.choices.find((choice) => choice.name === "Piewallet").id);

  // Piewallet was removed; Dusk Wallet and Dusk Web Wallet remain, and neither is substituted silently.
  openPage({ storage });
  const left = installWallet();
  const dusk = await createDuskConnection();
  assert.equal(dusk.preferredMissing, true);
  assert.deepEqual(dusk.choices.map((choice) => choice.name), ["Dusk Wallet", "Dusk Web Wallet"]);
  assert.equal(dusk.state.session.status, "disconnected");
  await dusk.connect(pick(dusk, "Dusk Wallet"));
  assert.equal(dusk.state.session.profile.account, ALICE);
  assert.equal(left.authorized, true);
});

test("the .dusk name Dusk Wallet sends reaches the page whole, however long; anything else isn't taken as a name", async () => {
  const long = `${"a".repeat(63)}.${"b".repeat(63)}.dusk`;
  openPage();
  installWallet({ profileName: long });
  const dusk = await createDuskConnection();
  await dusk.connect(pick(dusk, "Dusk Wallet"));
  assert.equal(dusk.state.session.profile.name, long);
  for (const sent of ["Alice.dusk", "alice.dusk<b>", "alice"]) {
    openPage();
    installWallet({ profileName: sent });
    const other = await createDuskConnection();
    await other.connect(pick(other, "Dusk Wallet"));
    assert.equal(other.state.session.profile.account, ALICE);
    assert.equal(other.state.session.profile.name, undefined, sent);
  }
});

test("a wallet that locks while the page connects it to send sends nothing, and the review must be opened again", async () => {
  openPage();
  const wallet = installWallet({
    // Asked to connect, it locks before it answers: the site's session ended.
    during: (method, self) => method === "dusk_requestProfiles" && self.emit("disconnect", { code: 4900 }),
  });
  const dusk = await createDuskConnection({ connectUrl: "" });
  assert.equal(dusk.state.session.status, "disconnected");
  const review = { busy: true };
  const said = [];
  await assert.rejects(sendDuskTransfer({ amountLux: 1n, memo: "m", to: BOB }, { account: ALICE }), (error) => {
    notSent(review, error, { announce: (text) => said.push(text) });
    return true;
  });
  assert.deepEqual(wallet.sent, []);
  assert.equal(review.stale, true);
  assert.deepEqual(said, ["Dusk Wallet locked or changed accounts, so nothing was sent. Close it and review again."]);
});

test("a wallet slow to answer as the page opens shows as installed, not missing", async () => {
  openPage();
  installWallet({ stall: true });
  const dusk = await createDuskConnection({ connectUrl: "" });
  assert.equal(dusk.state.providers.length, 1);
  assert.deepEqual(dusk.choices, []);
  dusk.wallet.destroy();
});

test("Dusk Web Wallet auto-selects when alone, coexists with an unauthorized extension via chooser + providerId gesture prep, and yields to a returning authorized extension until disconnect", async () => {
  const opened = [];
  openPage();
  globalThis.window.open = (url) => {
    const win = { closed: false, close() { this.closed = true; }, focus() {}, postMessage() {} };
    opened.push({ url, win });
    return win;
  };
  // 1. 0 extensions -> 1-click Dusk Web Wallet auto-selected.
  const webOnly = await createDuskConnection({ connectUrl: "https://apps.testnet.dusk.network/wallet/connect.html" });
  assert.equal(webOnly.state.providers.length, 1);
  assert.equal(webOnly.isWebPopup, true);
  assert.deepEqual(webOnly.choices, []);
  assert.equal(prepareDuskGesture({ expected: { account: ALICE, chainId: "dusk:2" }, keepOpenForFlow: true }), true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, "https://apps.testnet.dusk.network/wallet/connect.html");
  webOnly.wallet.destroy();

  // 2. 1 unauthorized extension + Web Wallet -> both offered in choices; choosing Web Wallet prepares popup synchronously by providerId.
  opened.length = 0;
  openPage();
  globalThis.window.open = (url) => {
    const win = { closed: false, close() { this.closed = true; }, focus() {}, postMessage() {} };
    opened.push({ url, win });
    return win;
  };
  installWallet();
  const both = await createDuskConnection({ connectUrl: "https://apps.testnet.dusk.network/wallet/connect.html" });
  assert.equal(both.state.providers.length, 2);
  assert.equal(both.preferredMissing, false);
  assert.deepEqual(
    both.choices.map(({ name, transport }) => [name, transport]),
    [
      ["Dusk Wallet", "extension"],
      ["Dusk Web Wallet", "web"],
    ],
  );
  const extChoice = both.choices.find((choice) => choice.name === "Dusk Wallet");
  const webChoice = both.choices.find((choice) => choice.name === "Dusk Web Wallet");
  assert.equal(prepareDuskGesture({ keepOpenForFlow: false, providerId: extChoice.id }), false);
  assert.deepEqual(opened, []);
  assert.equal(prepareDuskGesture({ keepOpenForFlow: false, providerId: webChoice.id }), true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, "https://apps.testnet.dusk.network/wallet/connect.html");
  both.wallet.destroy();

  // 3. 1 already-authorized returning extension + Web Wallet -> returning extension reconnects silently; disconnect reopens both choices.
  opened.length = 0;
  openPage();
  globalThis.window.open = () => {
    opened.push("unexpected");
    return null;
  };
  installWallet().authorized = true;
  const returning = await createDuskConnection({ connectUrl: "https://apps.testnet.dusk.network/wallet/connect.html" });
  assert.equal(returning.state.providers.length, 2);
  assert.equal(returning.state.session.status, "connected");
  assert.equal(returning.isWebPopup, false);
  assert.deepEqual(returning.choices, []);
  assert.equal(prepareDuskGesture({ keepOpenForFlow: true }), false);
  assert.deepEqual(opened, []);
  assert.equal(await disconnectDusk(returning), "");
  assert.deepEqual(returning.choices.map(({ name }) => name), ["Dusk Wallet", "Dusk Web Wallet"]);
  returning.wallet.destroy();
});

test("omitting the optional account still pins both resolved account and chainId before the first popup send", async () => {
  const prepared = [];
  const sent = [];
  const fakePopupProvider = {
    [Symbol.for("dusk.connect.webPopupProvider")]: true,
    prepareFromGesture(opts) {
      prepared.push(opts);
      return true;
    },
  };
  let preparedBeforeDispatch = null;
  useDuskWallet({
    connect: async () => {},
    ensureChain: async () => ({ chainId: "dusk:2" }),
    provider: fakePopupProvider,
    refresh: async () => {},
    sendTransaction: async (tx) => {
      preparedBeforeDispatch = structuredClone(prepared);
      sent.push(tx);
      return { hash: "ab".repeat(32) };
    },
    state: connectedState(ALICE),
  });
  await sendDuskTransfer({ amountLux: 5n, memo: "m", to: BOB }, { chainId: "dusk:2" });
  assert.equal(sent.length, 1);
  // First prep keeps flow open without an incomplete partial expected; once account resolves, expected pins BOTH account and chainId BEFORE dispatch.
  assert.equal(preparedBeforeDispatch[0].expected, undefined);
  assert.deepEqual(preparedBeforeDispatch.at(-1), { expected: { account: ALICE, chainId: "dusk:2" }, keepOpenForFlow: true });
  assert.deepEqual(sent[0].expected, { account: ALICE, chainId: "dusk:2" });
});
