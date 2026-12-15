import assert from "node:assert/strict";
import test from "node:test";

import { DuskError, isDuskError } from "@dusk-network/connect";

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

const unknown = new DuskError("outcome_unknown", "Lost connection", {
  code: 4900, data: { reason: "outcome_unknown", method: "dusk_sendTransaction", requestId: "req-1" },
});

test("only a refused locked-session request is safe to retry", () => {
  assert.equal(isRecoverableDuskSessionError({ code: 4100 }), true);
  assert.equal(isRecoverableDuskSessionError({ code: 4900 }), false);
  assert.equal(isRecoverableDuskSessionError(unknown), false);
  // Refused as unauthorized, but after it may have gone out: uncertain comes first.
  assert.equal(isRecoverableDuskSessionError({ code: 4100, data: { sent: "unknown" } }), false);
  assert.equal(isOutcomeUnknownError(unknown), true);
  assert.equal(isOutcomeUnknownError({ code: 4900, data: { reason: "outcome_unknown" } }), true);
  assert.equal(isOutcomeUnknownError({ code: 4900, data: { reason: "popup_closed" } }), false);
  assert.equal(isRecoverableDuskSessionError({ code: 4001 }), false);
  assert.equal(isRecoverableDuskSessionError(new Error("failed")), false);
});

const connectedState = (account) => ({
  session: account ? { status: "connected", profile: { account } } : { status: "disconnected" },
});

test("an outcome_unknown disconnect after send dispatch is never retried in withDuskSession", async () => {
  const calls = [];
  useDuskWallet({
    connect: async () => calls.push("reconnect"),
    ensureChain: async () => {},
    refresh: async () => {},
    sendTransaction: async ({ kind }) => {
      calls.push(kind);
      throw unknown;
    },
    state: connectedState("A"),
  });
  const signer = { account: "A", chainId: "dusk:2" };
  const call = { contractId: "11".repeat(32), fnArgs: new Uint8Array([1]), fnName: "deposit", gas: { limit: 1n, price: 1n } };
  await assert.rejects(sendDuskTransfer({ amountLux: 1n, memo: "m", to: "B" }, signer), (err) => err === unknown);
  await assert.rejects(sendDuskContractCall(call, signer), (err) => err === unknown);
  assert.deepEqual(calls, ["transfer", "contract_call"]);
});

test("a locked session's retry goes only to the account the request was made for", async () => {
  const wallet = (afterReconnect, authorized = true) => {
    const sent = [];
    let locked = authorized;
    const fake = {
      state: connectedState(authorized ? "A" : null),
      refresh: async () => {},
      ensureChain: async () => {},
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
function openPage({ open, storage = null } = {}) {
  globalThis.window = Object.assign(new EventTarget(), { open });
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
    dusk.choices.map(({ name, rdns, transport }) => [name, rdns, transport]),
    [
      ["Dusk Wallet", "network.dusk.wallet", "extension"],
      ["Piewallet", "com.piewallet", "extension"],
      ["Dusk Web Wallet", "network.dusk.web-wallet", "web"],
    ],
  );
  assert.equal(dusk.state.session.status, "disconnected");
  await dusk.connect(pick(dusk, "Piewallet"));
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

for (const [reason, refusal, expected] of [
  ["cancelled", { code: 4001 }, { code: 4001 }],
  ["timed out", { code: 4900, data: { reason: "request_timeout" } }, (error) => isDuskError(error, "timeout")],
]) {
  test(`a ${reason} connection leaves the choice open, also after a reload`, async () => {
    const storage = webStorage();
    const visit = (during) => {
      openPage({ storage });
      installWallet({ during });
      installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" });
      return createDuskConnection();
    };
    const refuse = (method) => {
      if (method === "dusk_requestProfiles") throw Object.assign(new Error(reason), refusal);
    };
    const choices = ["Dusk Wallet", "Piewallet", "Dusk Web Wallet"];
    const dusk = await visit(refuse);
    await assert.rejects(dusk.connect(pick(dusk, "Dusk Wallet")), expected);
    assert.deepEqual(dusk.choices.map(({ name }) => name), choices);
    const next = await visit(refusal.code === 4001 ? refuse : undefined);
    assert.deepEqual(next.choices.map(({ name }) => name), choices);
    await next.connect(pick(next, "Piewallet"));
    assert.equal(next.state.session.profile.account, BOB);
    assert.deepEqual(next.choices, []);
  });
}

test("a wallet chosen before that's gone isn't swapped for the one installed now: Connect asks", async () => {
  const storage = webStorage();
  openPage({ storage });
  installWallet();
  installWallet({ account: BOB, name: "Piewallet", rdns: "com.piewallet" });
  const before = await createDuskConnection();
  await before.connect(pick(before, "Piewallet"));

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

test("a wallet slow to answer as the page opens shows as installed, not missing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  openPage();
  installWallet({ stall: true });
  const dusk = await createDuskConnection({ connectUrl: "" });
  assert.equal(dusk.state.providers.length, 1);
  assert.deepEqual(dusk.choices, []);
  dusk.wallet.destroy();
});

test("Dusk Web Wallet opens alone or by choice and yields to a returning extension until disconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const connectUrl = "https://apps.testnet.dusk.network/wallet/connect.html";
  const opened = [];
  function visit({ extension = false, authorized = false } = {}) {
    opened.length = 0;
    openPage({
      open(url) {
        opened.push(url);
        return { closed: false, close() { this.closed = true; }, focus() {}, postMessage() {} };
      },
    });
    if (extension) installWallet().authorized = authorized;
    return createDuskConnection({ connectUrl });
  }

  const webOnly = await visit();
  assert.equal(webOnly.state.providers.length, 1);
  assert.equal(webOnly.isWebPopup, true);
  assert.deepEqual(webOnly.choices, []);
  assert.equal(prepareDuskGesture({ keepOpenForFlow: true }), true);
  assert.deepEqual(opened, [connectUrl]);
  webOnly.wallet.destroy();

  const both = await visit({ extension: true });
  assert.equal(both.state.providers.length, 2);
  assert.equal(both.preferredMissing, false);
  assert.deepEqual(
    both.choices.map(({ name, transport }) => [name, transport]),
    [
      ["Dusk Wallet", "extension"],
      ["Dusk Web Wallet", "web"],
    ],
  );
  assert.equal(prepareDuskGesture({ providerId: pick(both, "Dusk Wallet") }), false);
  assert.deepEqual(opened, []);
  assert.equal(prepareDuskGesture({ providerId: pick(both, "Dusk Web Wallet") }), true);
  assert.deepEqual(opened, [connectUrl]);
  both.wallet.destroy();

  const returning = await visit({ extension: true, authorized: true });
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

test("omitting the optional account still pins both resolved account and chainId on send and closes idle popup on account change", async () => {
  const prepared = [];
  const sent = [];
  let closed = 0;
  useDuskWallet({
    closePreparedPopup: () => {
      closed++;
    },
    ensureChain: async () => {},
    prepareProviderGesture: (_, options) => {
      prepared.push(options);
      return true;
    },
    refresh: async () => {},
    sendTransaction: async ({ expected }) => {
      sent.push({ expected, prepared: structuredClone(prepared) });
      return { hash: "ab".repeat(32) };
    },
    state: connectedState(ALICE),
  });
  await sendDuskTransfer({ amountLux: 5n, memo: "m", to: BOB }, { chainId: "dusk:2" });
  const expected = { account: ALICE, chainId: "dusk:2" };
  assert.deepEqual(sent, [{
    expected,
    prepared: [{ keepOpenForFlow: true }],
  }]);
  assert.equal(closed, 0);

  // Account mismatch closes the prepared popup before throwing DUSK_ACCOUNT_CHANGED
  await assert.rejects(
    () => sendDuskTransfer({ amountLux: 5n, memo: "m", to: BOB }, { account: BOB, chainId: "dusk:2" }),
    { code: "DUSK_ACCOUNT_CHANGED" },
  );
  assert.equal(closed, 1);

  // Through a real DuskWallet, wrapped 4100 around sent:"unknown" classifies as outcome_unknown and NEVER auto-retries!
  const HASH = "de".repeat(32);
  let sendAttempts = 0;
  let connectAttempts = 0;
  openPage();
  const prov = installWallet({
    during: (method) => {
      if (method === "dusk_requestProfiles") connectAttempts++;
      if (method === "dusk_sendTransaction") {
        sendAttempts++;
        throw {
          code: 4100,
          message: "Unauthorized",
          data: { detail: "wrapper" },
          cause: { code: -32603, data: { sent: "unknown", hash: HASH } },
        };
      }
    },
  });
  prov.authorized = true;
  useDuskWallet(null);
  const conn = await createDuskConnection({ connectUrl: "" });
  await assert.rejects(
    () => sendDuskTransfer({ amountLux: 5n, memo: "m", to: BOB }, { account: ALICE, chainId: "dusk:2" }),
    (err) => err?.reason === "outcome_unknown" && err?.submission === "unknown" && err?.data?.hash === HASH,
  );
  assert.equal(sendAttempts, 1);
  assert.equal(connectAttempts, 0);
  conn.wallet.destroy();
});

test("disconnected sendDuskTransfer with blocked initial open reuses ONE retried popup window across connect and send", async () => {
  const { POPUP_PROTOCOL_ID, POPUP_PROTOCOL_VERSION } = await import("@dusk-network/connect/popup");
  const connectUrl = "https://apps.testnet.dusk.network/wallet/connect.html";
  const walletOrigin = new URL(connectUrl).origin;
  const boot = "a".repeat(32);
  const txHash = "ef".repeat(32);
  let allowOpen = false;
  let blockedPrompts = 0;
  let windowsOpened = 0;
  let messageListeners = [];

  openPage({
    open() {
      if (!allowOpen) return null; // blocked until explicit retry click gesture!
      windowsOpened++;
      const popup = {
        closed: false,
        focus() {},
        close() { this.closed = true; },
        postMessage(raw) {
          const msg = JSON.parse(raw);
          if (msg.type === "REQ") {
            queueMicrotask(() => {
              const okRes = msg.method === "dusk_requestProfiles"
                ? [{ account: ALICE, profileId: "p0" }]
                : { hash: txHash };
              const env = JSON.stringify({
                protocol: POPUP_PROTOCOL_ID,
                v: POPUP_PROTOCOL_VERSION,
                type: "RES",
                boot,
                sessionId: msg.sessionId,
                requestId: msg.requestId,
                ok: true,
                result: okRes,
                state: { authorized: true, chainId: "dusk:2", profiles: [{ account: ALICE, profileId: "p0" }] },
              });
              for (const fn of [...messageListeners]) fn({ origin: walletOrigin, source: popup, data: env });
            });
          }
        },
      };
      setTimeout(() => {
        const ready = JSON.stringify({ protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot });
        for (const fn of [...messageListeners]) fn({ origin: walletOrigin, source: popup, data: ready });
      }, 0);
      return popup;
    },
  });
  const origAdd = window.addEventListener.bind(window);
  const origRem = window.removeEventListener.bind(window);
  window.addEventListener = (type, fn, opts) => {
    if (type === "message") messageListeners.push(fn);
    return origAdd(type, fn, opts);
  };
  window.removeEventListener = (type, fn, opts) => {
    if (type === "message") messageListeners = messageListeners.filter((f) => f !== fn);
    return origRem(type, fn, opts);
  };

  useDuskWallet(null);
  const conn = await createDuskConnection({
    connectUrl,
    onPopupBlocked(ctx) {
      blockedPrompts++;
      queueMicrotask(() => {
        allowOpen = true;
        try {
          ctx.retry();
        } finally {
          allowOpen = false;
        }
      });
    },
  });
  const res = await sendDuskTransfer({ amountLux: 5n, memo: "m", to: BOB }, { chainId: "dusk:2" });
  assert.equal(res.hash, txHash);
  assert.equal(blockedPrompts, 1);
  assert.equal(windowsOpened, 1);
  conn.wallet.destroy();
});
