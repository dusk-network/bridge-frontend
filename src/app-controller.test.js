import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DuskError } from "@dusk/connect";
import { networks } from "@dusk-network/networks";

// The page as testnet's site runs it, with its settings from deployments.json:
// set before the page's own modules load, as they read them then.
globalThis.__DUSK_BRIDGE_CONFIG__ = JSON.parse(readFileSync(new URL("../deployments.json", import.meta.url), "utf8"))["https://bridge.testnet.dusk.network/"];
const { createAppController } = await import("./app-controller.js");
const { buildRoutes } = await import("./bridge-routes.js");
const { loadConfig } = await import("./config.js");
const { useDuskWallet } = await import("./dusk-wallet.js");
const { duskRecipientHash } = await import("./hyperlane.js");
const { linksOf, partsOf, textOf } = await import("./pages.fixtures.js");
const { duskEvmFeeMax } = await import("./quote.js");
const cfg = loadConfig();
delete globalThis.__DUSK_BRIDGE_CONFIG__;
const routes = buildRoutes(cfg);

const ACCOUNT = "21n5ncyuJkRr9JRoxvWRLMcqcWxmVSSLdefDMTwQeNyZZikU5dcXuawf9kNuG1CxFvz32oBM965PQ2PCcWrwX8YX9a7fqaaQ6fabDhxW5mveEyAt4LgdY3KLH9iKtSfMMLNz";
const OTHER = "213qXNRaEAXrgJTFxXsPMeFasiEtPVJwZ3x2wKgZog2kXtXE7ovGRFfn1spfKBU4AUitAS91nM5T7HSvwRiyYCHLRaTTnJQbZn1TKnDySEiKZxX8vyodtWorbMuybDV5JJ9Y";
const EVM = "0x75685f9D88749B583732B40d56fe007cD404b72D";
const SENT_AT = Date.parse("2026-11-20T09:00:00Z");

// USDd held on Dusk for an account this page knows only by its hash: anyone can claim it for it.
const HELD = {
  amountLux: "32156353",
  delivered: true,
  deliveredAt: SENT_AT + 120_000,
  escrow: "held",
  hash: `0x${"34".repeat(32)}`,
  id: `sepolia-to-dusk-usdd:0x${"34".repeat(32)}`,
  recipientHash: duskRecipientHash(OTHER),
  routeId: "sepolia-to-dusk-usdd",
  sender: EVM,
  sentHere: true,
  sourceAt: SENT_AT,
  status: "pending",
};
// A withdrawal ready to prove, for the connected account.
const WITHDRAWAL = {
  amountLux: "1008000000000",
  destination: ACCOUNT,
  hash: `0x${"35".repeat(32)}`,
  id: `dusk-evm-to-dusk:0x${"35".repeat(32)}`,
  routeId: "dusk-evm-to-dusk",
  sender: EVM,
  sentHere: true,
  sourceAt: SENT_AT,
  stage: "ready_to_prove",
  status: "pending",
  withdrawalGas: "519542",
};

/** Real wall-clock timer preserved before any test mocks `setTimeout`. */
const realSetTimeout = globalThis.setTimeout;

/** Lets what's under way finish: wallet and network answers, each a promise away. */
async function settle() {
  for (let turn = 0; turn < 30; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Waits for async review preparation (including WebCrypto digest on libuv) to finish before ticking the Confirm guard. */
async function waitUntilReviewReady(slots) {
  for (let i = 0; i < 200; i += 1) {
    if (
      slots.sheet.open &&
      /data-action="confirm"/u.test(slots.sheet.innerHTML) &&
      !/data-action="confirm"[^>]*disabled/u.test(slots.sheet.innerHTML) &&
      !slots.sheet.innerHTML.includes("Preparing…")
    ) {
      return;
    }
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for review step to become ready");
}

/** What the controller draws into and listens on: the slots it looks up, the page's live region and sheet among them. */
function pageRoot() {
  const element = (extra = {}) => ({
    attributes: [],
    className: "",
    contains: () => false,
    dataset: {},
    innerHTML: "",
    listeners: {},
    querySelector: () => null,
    querySelectorAll: () => [],
    removeAttribute() {},
    setAttribute() {},
    style: {
      props: {},
      removeProperty(name) {
        delete this.props[name];
      },
      setProperty(name, value) {
        this.props[name] = value;
      },
    },
    textContent: "",
    addEventListener(type, listener) {
      (this.listeners[type] ??= []).push(listener);
    },
    ...extra,
  });
  const slots = {
    footer: element(),
    header: element(),
    live: element(),
    main: element(),
    sheet: element({
      close() {
        this.open = false;
      },
      open: false,
      showModal() {
        this.open = true;
      },
    }),
    strip: element(),
  };
  const root = element({ querySelector: (selector) => slots[/data-slot="(\w+)"/u.exec(selector)?.[1]] ?? null });
  /** A press on the control `data` describes, as the page's click handler gets it. */
  root.press = async (data) => {
    const control = { dataset: data };
    const target = { closest: (selector) => (selector === "[data-action]" ? control : null), dataset: data };
    for (const listener of root.listeners.click) listener({ preventDefault() {}, target });
    await settle();
  };
  return { root, slots };
}

/** The wallet's answer when the request is cancelled there. */
const rejected = () => Object.assign(new Error("User rejected the request."), { code: 4001 });

/** Dusk Wallet, connected to `account` where one is given, that refuses to connect and doesn't let go when asked. */
const duskSessionOf = (account, chainId = cfg.dusk.chainId) =>
  account
    ? { status: "connected", profile: { account, profileId: "p0" }, profiles: [{ account, profileId: "p0" }], network: { chainId } }
    : { status: "disconnected" };

function duskWallet(account) {
  const info = { name: "Dusk Wallet", rdns: "network.dusk.wallet", transport: "extension", uuid: "dusk-wallet" };
  return {
    connect: async () => {
      throw rejected();
    },
    disconnect: async () => false,
    ensureChain: async () => ({ chainId: cfg.dusk.chainId }),
    provider: { name: "Dusk Wallet" },
    refresh: async () => {},
    state: {
      providers: [info],
      selectedProvider: info,
      preferredProviderMissing: false,
      ready: true,
      capabilities: null,
      session: duskSessionOf(account),
    },
    subscribe: () => () => {},
  };
}

/** The networks, as far as these pages read them: nothing new, and a proof the Portal can't prepare yet. */
const services = {
  discovery: { discover: async () => ({ entries: [], errors: [], sources: {} }) },
  names: { primaryName: async () => "", resolveName: async () => ({ account: null }) },
  node: { gasPrice: async () => 1n, networkGas: async () => ({ busy: false, price: 1n }), transaction: async () => null },
  resolve: async () => null,
  status: async () => null,
  times: { get: () => null, refresh: async () => false },
  tracking: { migrationEvm: async () => null, refresh: async (entry) => ({ status: entry.status }) },
  withdrawals: {
    request: async () => {
      throw new Error("DuskEVM hasn't reported an output that covers this withdrawal yet.");
    },
  },
};

/**
 * The page at `hash`, its transfers kept in this browser, Dusk Wallet
 * connected to `account` (or `wallet`); its timers stand still unless the
 * test moves them. `go` follows a link to another page.
 */
async function openPage(t, hash, activity, { account = ACCOUNT, clock = false, network = services, wallet = duskWallet(account) } = {}) {
  t.mock.timers.enable({ apis: clock ? ["setTimeout", "setInterval", "Date"] : ["setTimeout", "setInterval"] });
  const items = new Map([[`dusk-bridge:activity:v2:${cfg.profile}`, JSON.stringify(activity)]]);
  const events = {};
  const told = {};
  globalThis.localStorage = { getItem: (key) => items.get(key) ?? null, removeItem: (key) => items.delete(key), setItem: (key, value) => items.set(key, String(value)) };
  globalThis.location = { hash, origin: "https://bridge.example", pathname: "/" };
  globalThis.document = { activeElement: null, addEventListener: (type, listener) => (told[type] ??= []).push(listener), hasFocus: () => true, visibilityState: "visible" };
  globalThis.addEventListener = (type, listener) => (events[type] ??= []).push(listener);
  t.after(() => {
    delete globalThis.localStorage;
    delete globalThis.location;
    delete globalThis.document;
    delete globalThis.addEventListener;
  });
  useDuskWallet(wallet);
  const page = pageRoot();
  await createAppController(page.root, { cfg, routes, services: network }).start();
  page.go = async (next) => {
    globalThis.location.hash = next;
    for (const listener of events.hashchange ?? []) listener();
    await settle();
  };
  /** Focus moved to `element` (or left, with none), as the document says it. */
  page.focus = (element = null) => {
    globalThis.document.activeElement = element;
    for (const listener of told[element ? "focusin" : "focusout"] ?? []) listener({ target: element });
  };
  return page;
}

/** A request the wallet answers when the test says: `refuse` cancels it there. */
function waiting() {
  const asked = [];
  const ask = () =>
    new Promise((resolve, reject) => {
      asked.push({ refuse: () => reject(rejected()), resolve });
    });
  return { ask, asked };
}

/** What the page's message says, as shown, and what the live region read out, once what's under way finished. */
async function said(t, slots) {
  await settle();
  const shown = partsOf(slots.main.innerHTML, "message").map(textOf);
  t.mock.timers.tick(100);
  await settle();
  return { heard: slots.live.textContent, shown };
}

test("Activity groups the follow form and wallet connections with no account or transfers", async (t) => {
  const { slots } = await openPage(t, "#/transfers", [], { account: null });
  const page = slots.main.innerHTML;
  const [top] = partsOf(page, "bcard-top");
  const [watch] = partsOf(page, "watch");

  assert.ok(linksOf(top).includes("#/lookup"));
  assert.match(page, /class="bcard" aria-label="Activity"/u);
  assert.match(watch, /data-form="watch"/u);
  assert.match(watch, /data-action="connect-dusk"/u);
  assert.match(watch, /data-action="connect-evm"/u);
  assert.deepEqual(partsOf(page, "empty"), []);
});

test("away from the card, a disconnect Dusk Wallet refused shows on the page, in the words read out", async (t) => {
  const { root, slots } = await openPage(t, "#/transfers", [HELD]);
  assert.deepEqual(partsOf(slots.main.innerHTML, "message"), []);
  await root.press({ action: "dusk-disconnect" });
  const { heard, shown } = await said(t, slots);
  assert.deepEqual(shown, [heard]);
  assert.match(heard, /\bdidn't disconnect\b/u);
});

test("away from the card, a connect cancelled in the wallet shows on the page, as cancelled", async (t) => {
  // Activity without a wallet connected: its Connect Dusk Wallet.
  const { root, slots } = await openPage(t, "#/transfers", [], { account: null });
  await root.press({ action: "connect-dusk" });
  const { heard, shown } = await said(t, slots);
  assert.deepEqual(shown, [heard]);
  assert.match(heard, /\bcancelled\b/iu);
});

test("a claim for an account this page doesn't know says why on the page, in Activity and on the receipt", async (t) => {
  // The receipt by its hash, and by its hash without the 0x, as it can be pasted.
  for (const hash of ["#/transfers", `#/transfer/${HELD.hash}`, `#/transfer/${HELD.hash.slice(2)}`]) {
    const { root, slots } = await openPage(t, hash, [HELD]);
    // The quiet Claim for its account, as Activity's row and the receipt offer it.
    await root.press({ action: "escrow-claim", id: HELD.id });
    const { heard, shown } = await said(t, slots);
    assert.deepEqual(shown, [heard], hash);
    assert.match(heard, /\bisn't known\b/u, hash);
    // Nothing was asked of the wallet: no review opened.
    assert.equal(slots.sheet.open, false, hash);
    t.mock.timers.reset();
  }
});

test("a receipt opened by its hash without the 0x is drawn again as its transfer is checked", async (t) => {
  // Its next check finds it proved.
  let proved = false;
  const tracking = { ...services.tracking, refresh: async (entry) => (proved ? { stage: "proven_waiting", status: "pending" } : { status: entry.status }) };
  const { slots } = await openPage(t, `#/transfer/${WITHDRAWAL.hash.slice(2)}`, [WITHDRAWAL], { network: { ...services, tracking } });
  t.mock.timers.tick(1);
  await settle();
  const before = slots.main.innerHTML;
  proved = true;
  t.mock.timers.tick(15_000);
  await settle();
  assert.notEqual(slots.main.innerHTML, before);
});

test("a review whose request couldn't be prepared says why, and no longer that it's preparing; nothing can be confirmed", async (t) => {
  const { root, slots } = await openPage(t, "#/transfers", [WITHDRAWAL]);
  await root.press({ action: "withdrawal-prove", id: WITHDRAWAL.id });
  assert.equal(slots.sheet.open, true);
  const review = slots.sheet.innerHTML;
  const [why] = partsOf(review, "message").map(textOf);
  assert.match(why, /\boutput\b/u);
  assert.doesNotMatch(textOf(review), /\bPreparing\b/u);
  // Its Confirm stays off: there's no request to send.
  assert.match(review, /data-action="confirm" disabled/u);
  await settle();
});

test("a wallet's answer to a try made on another page says nothing on the page open now", async (t) => {
  for (const next of ["#/lookup", `#/transfer/${HELD.hash}`, "#/"]) {
    // Activity's Connect Dusk Wallet, cancelled in the wallet once another page is open.
    const connect = waiting();
    const { go, root, slots } = await openPage(t, "#/transfers", [HELD], { wallet: { ...duskWallet(null), connect: connect.ask } });
    await root.press({ action: "connect-dusk" });
    await go(next);
    connect.asked[0].refuse();
    const { heard, shown } = await said(t, slots);
    assert.deepEqual(shown, [], next);
    assert.doesNotMatch(heard, /\bcancelled\b/iu, next);
    t.mock.timers.reset();
  }
});

test("a try's answer says nothing once the page tried again", async (t) => {
  const connect = waiting();
  const { root, slots } = await openPage(t, "#/transfers", [], { wallet: { ...duskWallet(null), connect: connect.ask } });
  await root.press({ action: "connect-dusk" });
  await root.press({ action: "connect-dusk" });
  // The first try, cancelled while the second waits for the wallet.
  connect.asked[0].refuse();
  const { heard, shown } = await said(t, slots);
  assert.deepEqual(shown, []);
  assert.doesNotMatch(heard, /\bcancelled\b/iu);
  // The second's answer is the page's.
  connect.asked[1].refuse();
  const after = await said(t, slots);
  assert.deepEqual(after.shown, [after.heard]);
  assert.match(after.heard, /\bcancelled\b/iu);
});

test("why a claim for an unknown account didn't go stands while the transfer is held, and goes once it isn't", async (t) => {
  let claimed = false;
  const tracking = { ...services.tracking, refresh: async (entry) => (claimed ? { destinationAt: SENT_AT + 600_000, escrow: "claimed", status: "completed" } : { status: entry.status }) };
  const { root, slots } = await openPage(t, `#/transfer/${HELD.hash}`, [HELD], { network: { ...services, tracking } });
  await root.press({ action: "escrow-claim", id: HELD.id });
  assert.match((await said(t, slots)).shown.join(" "), /\bisn't known\b/u);
  // Checked again, still held: it stands.
  t.mock.timers.tick(15_000);
  await settle();
  assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /\bisn't known\b/u);
  // Claimed by its account since: the receipt says so, and nothing more about claiming it.
  claimed = true;
  t.mock.timers.tick(15_000);
  await settle();
  assert.match(textOf(slots.main.innerHTML), /\bClaimed on Dusk\b/u);
  assert.deepEqual(partsOf(slots.main.innerHTML, "message"), []);
});

test("a refusal stays through the wallet's news when no account changed, and goes once one connected", async (t) => {
  let tell;
  const wallet = { ...duskWallet(null), subscribe: (listener) => ((tell = listener), () => {}) };
  const { root, slots } = await openPage(t, "#/transfers", [], { wallet });
  await root.press({ action: "connect-dusk" });
  assert.match((await said(t, slots)).shown.join(" "), /\bcancelled\b/iu);
  // Still no profile chosen, with or without one named.
  for (const news of [{ ...wallet.state }, { ...wallet.state, session: { status: "disconnected" } }]) {
    tell(news);
    await settle();
    assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /\bcancelled\b/iu);
  }
  // Connected after all.
  tell({ ...wallet.state, session: duskSessionOf(ACCOUNT) });
  await settle();
  assert.deepEqual(partsOf(slots.main.innerHTML, "message"), []);
});

test("why a claim for an unknown account didn't go stays while that's so, through wallet switches, and goes once its account is known", async (t) => {
  // An EVM wallet in the page, which tells it when its account changes.
  const told = {};
  globalThis.ethereum = {
    on: (event, listener) => {
      told[event] = listener;
    },
    removeListener() {},
    request: async ({ method }) => (method === "eth_accounts" ? [EVM] : method === "eth_chainId" ? "0xaa36a7" : null),
  };
  t.after(() => delete globalThis.ethereum);
  let listener;
  const wallet = { ...duskWallet(ACCOUNT), subscribe: (each) => ((listener = each), () => {}) };
  // Dusk Wallet on another profile: its state, and its news of it.
  const switchTo = (account) => {
    wallet.state = { ...wallet.state, session: duskSessionOf(account) };
    listener(wallet.state);
  };
  const { root, slots } = await openPage(t, `#/transfer/${HELD.hash}`, [HELD], { wallet });
  const message = () => partsOf(slots.main.innerHTML, "message").map(textOf).join(" ");
  await root.press({ action: "escrow-claim", id: HELD.id });
  assert.match((await said(t, slots)).shown.join(" "), /\bisn't known\b/u);
  // The EVM wallet on another account: the transfer is held, its account unknown, as before.
  told.accountsChanged(["0x00000000000000000000000000000000000000e1"]);
  await settle();
  assert.match(message(), /\bisn't known\b/u);
  // Dusk Wallet on another account that isn't the one it pays: still unknown here.
  switchTo(networks.mainnet.routes.services[0].account);
  await settle();
  assert.match(message(), /\bisn't known\b/u);
  // On the account it pays: known now, and it can claim it, so the message goes.
  switchTo(OTHER);
  await settle();
  assert.equal(message(), "");
});

test("choosing another profile keeps why a claim didn't go while that's so, and drops it once the account it pays connects", async (t) => {
  let listener;
  let letGo;
  let next = networks.mainnet.routes.services[0].account;
  const wallet = { ...duskWallet(ACCOUNT), subscribe: (each) => ((listener = each), () => {}) };
  const switchTo = (account) => {
    wallet.state = { ...wallet.state, session: duskSessionOf(account) };
    listener(wallet.state);
  };
  // Dusk Wallet lets go when the test says, and connects the profile chosen next.
  wallet.disconnect = () =>
    new Promise((resolve) => {
      letGo = () => {
        switchTo(null);
        resolve(true);
      };
    });
  wallet.connect = async () => switchTo(next);
  const { root, slots } = await openPage(t, `#/transfer/${HELD.hash}`, [HELD], { wallet });
  const message = () => partsOf(slots.main.innerHTML, "message").map(textOf).join(" ");
  await root.press({ action: "escrow-claim", id: HELD.id });
  assert.match((await said(t, slots)).shown.join(" "), /\bisn't known\b/u);
  // Other profile: while Dusk Wallet lets go, and on an account that isn't the one it pays.
  await root.press({ action: "dusk-other-profile" });
  assert.match(message(), /\bisn't known\b/u);
  letGo();
  await settle();
  assert.match(message(), /\bisn't known\b/u);
  // Then on the account it pays: known now, so it goes.
  next = OTHER;
  await root.press({ action: "dusk-other-profile" });
  letGo();
  await settle();
  assert.equal(message(), "");
});

test("why a claim didn't go goes once its transfer isn't on the page: an EVM switch takes its row off Activity's list", async (t) => {
  const told = {};
  globalThis.ethereum = {
    on: (event, listener) => {
      told[event] = listener;
    },
    removeListener() {},
    request: async ({ method }) => (method === "eth_accounts" ? [EVM] : method === "eth_chainId" ? "0xaa36a7" : null),
  };
  t.after(() => delete globalThis.ethereum);
  // Held for an account this page doesn't know, sent from another device: listed by its EVM sender alone.
  const elsewhere = { ...HELD, parties: [EVM], sentHere: false };
  const { root, slots } = await openPage(t, "#/transfers", [elsewhere]);
  const message = () => partsOf(slots.main.innerHTML, "message").map(textOf).join(" ");
  await root.press({ action: "escrow-claim", id: elsewhere.id });
  assert.match((await said(t, slots)).shown.join(" "), /\bisn't known\b/u);
  assert.match(slots.main.innerHTML, new RegExp(elsewhere.hash, "u"));
  // The EVM wallet on an unrelated account: the row goes, and its message with it.
  told.accountsChanged(["0x00000000000000000000000000000000000000e1"]);
  await settle();
  assert.doesNotMatch(slots.main.innerHTML, new RegExp(elsewhere.hash, "u"));
  assert.equal(message(), "");
});

test("a withdrawal is reviewed only once its fee is worked out for its call, and the wallet is asked for that fee's gas limit and price caps", async (t) => {
  // An EVM wallet on DuskEVM testnet, which keeps what it's asked to send.
  const sent = [];
  globalThis.ethereum = {
    on() {},
    removeListener() {},
    request: async ({ method, params }) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [EVM];
      if (method === "eth_chainId") return "0x2e9";
      if (method === "eth_sendTransaction") {
        sent.push(params[0]);
        return `0x${"ab".repeat(32)}`;
      }
      return null;
    },
  };
  t.after(() => delete globalThis.ethereum);
  // DuskEVM as testnet's RPC reads it: the call's own estimate where there's a call, else what a withdrawal usually needs.
  const evmReads = {
    withdrawalState: async (_owner, { amountWei, duskAccount } = {}) => {
      const estimated = Boolean(amountWei && duskAccount);
      return {
        balanceWei: 312n * 10n ** 18n,
        baseFeeWei: 10_000_000_000n,
        estimated,
        gas: estimated ? 138_439n : 140_000n,
        gasLimit: estimated ? 166_127n : 168_000n,
        gasPriceWei: 10_001_000_000n,
        l1FeeMaxWei: 379n,
        operatorFeeWei: estimated ? 24_071_158_578_548_300n : 24_320_000_007_200_000n,
        tipWei: 1_000_000n,
      };
    },
  };
  const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { clock: true, network: { ...services, evmReads } });
  const type = async (value) => {
    for (const listener of root.listeners.input) listener({ target: { classList: { contains: () => false }, name: "amount", value } });
    await settle();
  };
  // Typed, and Review pressed before the call is estimated: nothing to review yet.
  await type("1");
  await root.press({ action: "review" });
  assert.equal(slots.sheet.open, false);
  // Estimated for it: the review opens, and Confirm asks the wallet for what the fee was quoted at.
  t.mock.timers.tick(500);
  await settle();
  await root.press({ action: "review" });
  assert.equal(slots.sheet.open, true);
  t.mock.timers.tick(600);
  await root.press({ action: "confirm" });
  await settle();
  assert.deepEqual(
    sent.map(({ gas, maxFeePerGas, maxPriorityFeePerGas, value }) => ({ gas, maxFeePerGas, maxPriorityFeePerGas, value })),
    [{ gas: "0x288ef", maxFeePerGas: "0x4a8270a40", maxPriorityFeePerGas: "0xf4240", value: "0xde0b6b3a7640000" }],
  );
});

test("a withdrawal whose fee couldn't be worked out for its call isn't reviewed, and offers to try again", async (t) => {
  globalThis.ethereum = {
    on() {},
    removeListener() {},
    request: async ({ method }) => (method === "eth_accounts" ? [EVM] : method === "eth_chainId" ? "0x2e9" : null),
  };
  t.after(() => delete globalThis.ethereum);
  // DuskEVM's RPC refusing the call's estimate, not answering at all, or answering all but a part of
  // its fee (the oracle's getOperatorFee came back with an error), until it's tried again.
  for (const fails of ["estimate", "read", "part"]) {
    let failing = true;
    const evmReads = {
      withdrawalState: async () => {
        if (failing && fails === "read") throw new Error("fetch failed");
        const estimated = !failing || fails === "part";
        return {
          balanceWei: 312n * 10n ** 18n,
          baseFeeWei: 10_000_000_000n,
          estimated,
          gas: estimated ? 138_439n : 140_000n,
          gasLimit: estimated ? 166_127n : 168_000n,
          gasPriceWei: 10_001_000_000n,
          l1FeeMaxWei: 379n,
          operatorFeeWei: failing && fails === "part" ? null : estimated ? 24_071_158_578_548_300n : 24_320_000_007_200_000n,
          tipWei: 1_000_000n,
        };
      },
    };
    const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { clock: true, network: { ...services, evmReads } });
    for (const listener of root.listeners.input) listener({ target: { classList: { contains: () => false }, name: "amount", value: "1" } });
    await settle();
    t.mock.timers.tick(500);
    await settle();
    await root.press({ action: "review" });
    assert.equal(slots.sheet.open, false, fails);
    assert.match(slots.main.innerHTML, /data-action="read-again"/u, fails);
    // Tried again, and worked out this time: reviewed.
    failing = false;
    await root.press({ action: "read-again" });
    await root.press({ action: "review" });
    assert.equal(slots.sheet.open, true, fails);
    t.mock.timers.reset();
  }
});

/**
 * An EVM wallet on DuskEVM testnet at `account`, which keeps what it's asked
 * to send; `switchTo` moves it to another account, and `hold` keeps a method
 * waiting until `release`.
 */
function evmWallet(t, account = EVM, { chainId = "0x2e9" } = {}) {
  const sent = [];
  const told = {};
  const held = [];
  let holding = "";
  let now = account;
  globalThis.ethereum = {
    on: (event, listener) => {
      told[event] = listener;
    },
    removeListener() {},
    request: async ({ method, params }) => {
      if (method === holding) await new Promise((resolve) => held.push(resolve));
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [now];
      if (method === "eth_chainId") return chainId;
      if (method === "eth_sendTransaction") {
        sent.push(params[0]);
        return `0x${"ab".repeat(32)}`;
      }
      return null;
    },
  };
  t.after(() => delete globalThis.ethereum);
  return {
    hold: (method) => {
      holding = method;
    },
    release: () => {
      holding = "";
      for (const go of held.splice(0)) go();
    },
    sent,
    switchTo: (next) => {
      now = next;
      told.accountsChanged?.([next]);
    },
  };
}

/**
 * Dusk Wallet at `account`, which keeps what it's asked to send; `switchTo`
 * moves it to another profile, and `hold` keeps its session check, as a send
 * starts, waiting until `release`.
 */
function duskSender(account) {
  const sent = [];
  const held = [];
  let holding = false;
  let listener = () => {};
  const send = async (request) => {
    sent.push(request);
    return { hash: "cd".repeat(32) };
  };
  const wallet = {
    ...duskWallet(account),
    refresh: async () => {
      if (holding) await new Promise((resolve) => held.push(resolve));
    },
    sendTransaction: send,
    subscribe: (each) => ((listener = each), () => {}),
  };
  return {
    hold: () => {
      holding = true;
    },
    release: () => {
      holding = false;
      for (const go of held.splice(0)) go();
    },
    sent,
    switchTo: (next) => {
      wallet.state = { ...wallet.state, session: duskSessionOf(next) };
      listener(wallet.state);
    },
    wallet,
  };
}

/**
 * DuskEVM as testnet's RPC reads a withdrawal for 312 DUSK: its call's own
 * estimate where there's a call (`exact`), else the gas one usually needs.
 */
const withdrawalReads = ({ exact = { gas: 138_439n, gasLimit: 166_127n, operatorFeeWei: 24_071_158_578_548_300n } } = {}) => ({
  withdrawalState: async (_owner, { amountWei, duskAccount } = {}) => ({
    balanceWei: 312n * 10n ** 18n,
    baseFeeWei: 10_000_000_000n,
    estimated: Boolean(amountWei && duskAccount),
    gasPriceWei: 10_001_000_000n,
    l1FeeMaxWei: 379n,
    tipWei: 1_000_000n,
    ...(amountWei && duskAccount ? exact : { gas: 140_000n, gasLimit: 168_000n, operatorFeeWei: 24_320_000_007_200_000n }),
  }),
});

/** Until the open review's request is built, where that's after it opens: Confirm takes no press before. */
async function prepared(slots) {
  // Preparing a Dusk call hashes its bytes via WebCrypto on Node's worker pool, so wait on wall time rather than a fixed setImmediate count.
  const deadline = performance.now() + 2_000;
  while (/data-action="confirm" disabled/u.test(slots.sheet.innerHTML) && performance.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.doesNotMatch(slots.sheet.innerHTML, /data-action="confirm" disabled/u);
}

/** Typed into the card's amount, as its input event comes. */
async function typeAmount(root, value) {
  for (const listener of root.listeners.input) listener({ target: { classList: { contains: () => false }, name: "amount", value } });
  await settle();
}

test("a review closes once a wallet switch changes what it would send, and nothing is sent: the Dusk account it pays, or the EVM account that signs it", async (t) => {
  for (const switched of ["dusk", "evm"]) {
    const evm = evmWallet(t);
    let listener;
    const wallet = { ...duskWallet(ACCOUNT), subscribe: (each) => ((listener = each), () => {}) };
    const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { clock: true, network: { ...services, evmReads: withdrawalReads() }, wallet });
    await typeAmount(root, "1");
    t.mock.timers.tick(500);
    await settle();
    // Reviewed paying the connected Dusk account, from the connected EVM account.
    await root.press({ action: "review" });
    assert.equal(slots.sheet.open, true, switched);
    // Dusk Wallet on another profile, which it would pay now, or the EVM wallet on another account, which would sign it.
    if (switched === "dusk") {
      wallet.state = { ...wallet.state, session: duskSessionOf(OTHER) };
      listener(wallet.state);
    } else evm.switchTo("0x00000000000000000000000000000000000000e1");
    await settle();
    assert.equal(slots.sheet.open, false, switched);
    t.mock.timers.tick(600);
    await root.press({ action: "confirm" });
    await settle();
    assert.deepEqual(evm.sent, [], switched);
    t.mock.timers.reset();
  }
});

test("an amount Max filled in is worked out again once its call's estimate changes the fee, keeping that whole fee aside", async (t) => {
  const evm = evmWallet(t);
  // Max at the gas a withdrawal usually needs, a limit of 168,000; its call's own estimate asks 170,000.
  const exact = { gas: 141_667n, gasLimit: 170_000n, operatorFeeWei: 24_585_714_293_000_000n };
  const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { clock: true, network: { ...services, evmReads: withdrawalReads({ exact }) } });
  await settle();
  await root.press({ action: "max" });
  t.mock.timers.tick(500);
  await settle();
  t.mock.timers.tick(500);
  await settle();
  // Not more than there is: reviewed, and what's sent leaves the whole fee at that limit.
  await root.press({ action: "review" });
  assert.equal(slots.sheet.open, true);
  t.mock.timers.tick(600);
  await root.press({ action: "confirm" });
  await settle();
  const fee = duskEvmFeeMax({ baseFeeWei: 10_000_000_000n, l1FeeMaxWei: 379n, limit: exact.gasLimit, operatorFeeWei: exact.operatorFeeWei, tipWei: 1_000_000n });
  const most = ((312n * 10n ** 18n - fee) / 10n ** 9n) * 10n ** 9n;
  assert.deepEqual(
    evm.sent.map(({ gas, value }) => [gas, value]),
    [[`0x${exact.gasLimit.toString(16)}`, `0x${most.toString(16)}`]],
  );
});

test("a confirmed send that waits on a wallet stops before the wallet is asked once a switch changes what it would send, and nothing goes", async (t) => {
  // A withdrawal paying the connected Dusk profile: its EVM wallet still checking its chain as Dusk Wallet switches.
  {
    const evm = evmWallet(t);
    const dusk = duskSender(ACCOUNT);
    const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { clock: true, network: { ...services, evmReads: withdrawalReads() }, wallet: dusk.wallet });
    await typeAmount(root, "1");
    t.mock.timers.tick(500);
    await settle();
    await root.press({ action: "review" });
    t.mock.timers.tick(600);
    evm.hold("wallet_switchEthereumChain");
    await root.press({ action: "confirm" });
    dusk.switchTo(OTHER);
    await settle();
    evm.release();
    await settle();
    assert.deepEqual(evm.sent, []);
    assert.equal(slots.sheet.open, false);
    t.mock.timers.reset();
  }
  // A deposit paying the connected EVM account: Dusk Wallet still checking its session as the EVM wallet switches.
  {
    const evm = evmWallet(t);
    const dusk = duskSender(ACCOUNT);
    const { root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { clock: true, wallet: dusk.wallet });
    await typeAmount(root, "1");
    t.mock.timers.tick(500);
    await settle();
    await root.press({ action: "review" });
    assert.equal(slots.sheet.open, true);
    await prepared(slots);
    t.mock.timers.tick(600);
    dusk.hold();
    await root.press({ action: "confirm" });
    evm.switchTo("0x00000000000000000000000000000000000000e1");
    await settle();
    dusk.release();
    await settle();
    assert.deepEqual(dusk.sent, []);
    assert.equal(slots.sheet.open, false);
  }
});

test("an amount Max filled in settles as a withdrawal's base fee moves up and down from read to read, and fits the fee it's reviewed at", async (t) => {
  const evm = evmWallet(t);
  // Each read of the call a base fee apart from the last, up and down, at a limit above the one Max started from.
  const exact = { gas: 141_667n, gasLimit: 170_000n, operatorFeeWei: 24_585_714_293_000_000n };
  let reads = 0;
  const evmReads = {
    withdrawalState: async (_owner, { amountWei, duskAccount } = {}) => {
      const call = Boolean(amountWei && duskAccount);
      if (call) reads += 1;
      return {
        balanceWei: 312n * 10n ** 18n,
        baseFeeWei: call && reads % 2 === 1 ? 10_000_100_000n : 10_000_000_000n,
        estimated: call,
        gasPriceWei: 10_001_000_000n,
        l1FeeMaxWei: 379n,
        tipWei: 1_000_000n,
        ...(call ? exact : { gas: 140_000n, gasLimit: 168_000n, operatorFeeWei: 24_320_000_007_200_000n }),
      };
    },
  };
  const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { clock: true, network: { ...services, evmReads } });
  await settle();
  await root.press({ action: "max" });
  for (let round = 0; round < 6; round += 1) {
    t.mock.timers.tick(500);
    await settle();
  }
  // Settled within a few reads, and reviewable.
  assert.ok(reads <= 3, `${reads} reads`);
  await root.press({ action: "review" });
  assert.equal(slots.sheet.open, true);
  t.mock.timers.tick(600);
  await root.press({ action: "confirm" });
  await settle();
  // What's sent fits the chain's balance check at the caps it was reviewed at.
  const [tx] = evm.sent;
  const most = BigInt(tx.value) + BigInt(tx.gas) * BigInt(tx.maxFeePerGas) + exact.operatorFeeWei + 2n * 379n + 10n ** 9n;
  assert.ok(most <= 312n * 10n ** 18n, String(most));
});

test("a send goes ahead when Dusk Wallet's session drops and comes back on the same profile, and not on another", async (t) => {
  for (const [back, sends] of [[ACCOUNT, 1], [OTHER, 0]]) {
    // A deposit from profile A, to the connected EVM account; as it's sent, the session reports no profile, then one.
    evmWallet(t);
    const dusk = duskSender(ACCOUNT);
    const { root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { clock: true, wallet: dusk.wallet });
    await typeAmount(root, "1");
    t.mock.timers.tick(500);
    await settle();
    await root.press({ action: "review" });
    await prepared(slots);
    t.mock.timers.tick(600);
    dusk.hold();
    await root.press({ action: "confirm" });
    dusk.switchTo(null);
    await settle();
    dusk.switchTo(back);
    await settle();
    dusk.release();
    await settle();
    assert.equal(dusk.sent.length, sends, back);
    assert.equal(slots.sheet.open, false, back);
    t.mock.timers.reset();
  }
});

test("a typed .dusk name whose lookup fails while a withdrawal is confirmed stops it, saying the lookup failed", async (t) => {
  const evm = evmWallet(t);
  // alice.dusk points to OTHER; looked up again a minute on, that lookup fails, while the EVM wallet checks its chain.
  let fail = null;
  const names = {
    primaryName: async () => "",
    resolveName: () =>
      fail === null
        ? Promise.resolve({ account: OTHER, address: OTHER })
        : new Promise((_resolve, reject) => {
            fail = () => reject(new Error("offline"));
          }),
  };
  const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { clock: true, network: { ...services, evmReads: withdrawalReads(), names } });
  const recipient = async (value) => {
    for (const listener of root.listeners.input) listener({ target: { classList: { contains: () => false }, name: "recipient", value } });
    await settle();
  };
  await recipient("alice.dusk");
  t.mock.timers.tick(300);
  await settle();
  await typeAmount(root, "1");
  t.mock.timers.tick(61_000);
  await settle();
  fail = () => {};
  await recipient("alice.dusk");
  t.mock.timers.tick(500);
  await settle();
  await root.press({ action: "review" });
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, new RegExp(OTHER, "u"));
  t.mock.timers.tick(600);
  evm.hold("wallet_switchEthereumChain");
  await root.press({ action: "confirm" });
  fail();
  await settle();
  evm.release();
  await settle();
  assert.deepEqual(evm.sent, []);
  assert.equal(slots.sheet.open, false);
  assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /\bCouldn't look up alice\.dusk\b/u);
});

test("Max worked out on one EVM account is worked out afresh for another, with its own balance", async (t) => {
  const evm = evmWallet(t);
  // 1 DUSK on the account Max was pressed on, 312 DUSK on the one switched to.
  const reads = withdrawalReads();
  const OTHER_EVM = "0x00000000000000000000000000000000000000e1";
  const evmReads = {
    withdrawalState: async (owner, gas) => ({ ...(await reads.withdrawalState(owner, gas)), balanceWei: owner.toLowerCase() === OTHER_EVM ? 312n * 10n ** 18n : 10n ** 18n }),
  };
  const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { clock: true, network: { ...services, evmReads } });
  await settle();
  await root.press({ action: "max" });
  t.mock.timers.tick(500);
  await settle();
  evm.switchTo(OTHER_EVM);
  await settle();
  t.mock.timers.tick(500);
  await settle();
  await root.press({ action: "review" });
  assert.equal(slots.sheet.open, true);
  t.mock.timers.tick(600);
  await root.press({ action: "confirm" });
  await settle();
  // The most the account switched to can send, its whole fee kept aside.
  const fee = duskEvmFeeMax({ baseFeeWei: 10_000_000_000n, l1FeeMaxWei: 379n, limit: 166_127n, operatorFeeWei: 24_071_158_578_548_300n, tipWei: 1_000_000n });
  assert.deepEqual(
    evm.sent.map(({ value }) => value),
    [`0x${(((312n * 10n ** 18n - fee) / 10n ** 9n) * 10n ** 9n).toString(16)}`],
  );
});

test("an approval mined after its review closed leaves the card knowing it's approved: the review again asks for the migration alone", async (t) => {
  // Sepolia's RPC, as this page reads it: a call goes through, and the approval's receipt waits until the test lets it come.
  let mined = false;
  let receipt = () => {};
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, { body }) => {
    const answer = async ({ id, method, params }) => {
      if (method === "eth_getTransactionReceipt") {
        if (!mined) await new Promise((resolve) => (receipt = resolve));
        return { id, jsonrpc: "2.0", result: { blockHash: `0x${"cd".repeat(32)}`, blockNumber: "0x10", logs: [], status: "0x1", transactionHash: params[0], transactionIndex: "0x0" } };
      }
      const result = { eth_blockNumber: "0x10", eth_call: `0x${"1".padStart(64, "0")}`, eth_chainId: "0xaa36a7" }[method] ?? null;
      return { id, jsonrpc: "2.0", result };
    };
    const calls = JSON.parse(body);
    return Response.json(Array.isArray(calls) ? await Promise.all(calls.map(answer)) : await answer(calls));
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  const evm = evmWallet(t, EVM, { chainId: "0xaa36a7" });
  const dusk = duskSender(ACCOUNT);
  // ERC20 DUSK on Sepolia, nothing approved until the approval is mined.
  const evmReads = {
    migrationGas: async () => ({ approve: 46_000n, migrate: 70_000n }),
    migrationState: async () => ({ allowanceWei: mined ? 10n ** 18n : 0n, balanceWei: 10n ** 21n, gasCoinWei: 10n ** 17n, gasPriceWei: 1_000_000_000n }),
  };
  const { root, slots } = await openPage(t, "#/move/ethereum-to-dusk", [], { clock: true, network: { ...services, evmReads }, wallet: dusk.wallet });
  await typeAmount(root, "1");
  t.mock.timers.tick(500);
  await settle();
  await root.press({ action: "review" });
  t.mock.timers.tick(600);
  await root.press({ action: "confirm" });
  // Sent, and waiting to be mined, as Dusk Wallet switches the profile it pays; the card reads again meanwhile.
  assert.equal(evm.sent.length, 1);
  dusk.switchTo(OTHER);
  await settle();
  mined = true;
  receipt();
  for (let turn = 0; turn < 5; turn += 1) {
    t.mock.timers.tick(4_000);
    await settle();
  }
  assert.equal(slots.sheet.open, false);
  // Reviewed again and confirmed: what goes to the wallet is the migration, not another approval.
  await root.press({ action: "review" });
  t.mock.timers.tick(600);
  await root.press({ action: "confirm" });
  await settle();
  assert.equal(evm.sent.length, 2);
  assert.notEqual(evm.sent[1].data.slice(0, 10), evm.sent[0].data.slice(0, 10));
});

test("the card's button rides above a phone's keyboard only while a field takes typing and the page isn't zoomed", async (t) => {
  // A phone 640 px tall, whose visual viewport the test moves.
  const viewport = {
    addEventListener(type, listener) {
      (this.listeners[type] ??= []).push(listener);
    },
    height: 640,
    listeners: {},
    offsetTop: 0,
    scale: 1,
  };
  globalThis.visualViewport = viewport;
  globalThis.innerHeight = 640;
  t.after(() => {
    delete globalThis.visualViewport;
    delete globalThis.innerHeight;
  });
  const { focus, root } = await openPage(t, "#/move/dusk-to-dusk-evm", []);
  const inset = () => root.style.props["--keyboard-inset"];
  const moves = (patch) => {
    Object.assign(viewport, patch);
    for (const listener of viewport.listeners.resize ?? []) listener();
  };
  // An in-app browser's own bars take 190 px with nothing focused, and change as the page scrolls: no keyboard.
  moves({ height: 450 });
  assert.equal(inset(), "0px");
  moves({ height: 420 });
  assert.equal(inset(), "0px");
  // The amount takes typing: the keyboard's height.
  focus({ tagName: "INPUT", type: "text" });
  assert.equal(inset(), "220px");
  // Pinch-zoomed, the same shorter viewport is the zoom.
  moves({ scale: 2 });
  assert.equal(inset(), "0px");
  moves({ scale: 1 });
  // A text area, a select or editable content takes typing; a button, checkbox, radio or submit doesn't.
  for (const [element, takes] of [
    [{ tagName: "TEXTAREA" }, true],
    [{ tagName: "SELECT" }, true],
    [{ isContentEditable: true, tagName: "DIV" }, true],
    [{ tagName: "BUTTON" }, false],
    [{ tagName: "INPUT", type: "checkbox" }, false],
    [{ tagName: "INPUT", type: "radio" }, false],
    [{ tagName: "INPUT", type: "submit" }, false],
    [{ tagName: "INPUT", type: "button" }, false],
  ]) {
    focus(element);
    assert.equal(inset(), takes ? "220px" : "0px", JSON.stringify(element));
  }
  // Focus leaves: no keyboard.
  focus();
  assert.equal(inset(), "0px");
});

test("focus moving moves the card's button on the next frame, so a tap on it while typing lands where it was", async (t) => {
  // A phone whose keyboard takes 190 px of a 640 px screen; frames run when the test says.
  const viewport = { addEventListener() {}, height: 450, offsetTop: 0, scale: 1 };
  const frames = [];
  globalThis.visualViewport = viewport;
  globalThis.innerHeight = 640;
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  globalThis.cancelAnimationFrame = (id) => {
    frames[id - 1] = () => {};
  };
  t.after(() => {
    delete globalThis.visualViewport;
    delete globalThis.innerHeight;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const { focus, root } = await openPage(t, "#/move/dusk-to-dusk-evm", []);
  const inset = () => root.style.props["--keyboard-inset"];
  const nextFrame = () => {
    for (const callback of frames.splice(0)) callback();
  };
  // Typing: the button rides above the keyboard from the next frame.
  focus({ tagName: "INPUT", type: "text" });
  assert.equal(inset(), "0px");
  nextFrame();
  assert.equal(inset(), "190px");
  // A tap on it takes focus from the field: until the next frame, it stays where the tap landed.
  focus({ tagName: "BUTTON" });
  assert.equal(inset(), "190px");
  nextFrame();
  assert.equal(inset(), "0px");
});

test("when Dusk Web Wallet's popup is blocked, the Continue in Dusk Wallet sheet retries synchronously on click and cancels cleanly", async (t) => {
  let openAttempts = 0;
  let allowOpen = false;
  const fakePopup = { closed: false, close() { this.closed = true; }, focus() {}, postMessage() {} };
  const origWindow = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), {
    clearTimeout: (id) => globalThis.clearTimeout(id),
    open: () => {
      openAttempts += 1;
      return allowOpen ? fakePopup : null;
    },
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  });
  const { getDuskWallet } = await import("./dusk-wallet.js");
  t.after(() => {
    try {
      const w = getDuskWallet();
      w.provider?.destroy?.();
      w.destroy?.();
    } catch {}
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  // Exercise the controller directly with no extension installed so createDuskConnection activates the real web popup fallback.
  useDuskWallet(null);
  const opening = openPage(t, "#/move/dusk-to-dusk-evm", [], { clock: true, wallet: null });
  // Advance mocked discovery clock/timers so waitForDuskProviders finishes and activates the fallback provider.
  for (let i = 0; i < 60; i += 1) {
    await settle();
    t.mock.timers.tick(100);
  }
  const { root, slots } = await opening;
  // Trigger connect-dusk -> real @dusk/connect web popup provider tries window.open (returns null) -> opens popup-blocked sheet.
  void root.press({ action: "connect-dusk" });
  await settle();
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /Continue in Dusk Wallet/u);
  assert.match(slots.sheet.innerHTML, /data-action="popup-blocked-open"/u);

  // First click still blocked (e.g. in-app WebView): keeps sheet open and explains how to proceed.
  const attemptsBeforeRetry = openAttempts;
  await root.press({ action: "popup-blocked-open" });
  assert.equal(openAttempts, attemptsBeforeRetry + 1);
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /still blocked/u);

  // Cancelling after a blocked retry resolves null -> @dusk/connect rejects with popup_blocked -> card gives clear popup guidance.
  await root.press({ action: "popup-blocked-cancel" });
  assert.equal(slots.sheet.open, false);
  assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /blocked the Dusk Wallet window/u);

  // Cancelling before attempting retry rejects as user cancellation (4001).
  void root.press({ action: "connect-dusk" });
  await settle();
  assert.equal(slots.sheet.open, true);
  await root.press({ action: "popup-blocked-cancel" });
  assert.equal(slots.sheet.open, false);
  assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /Cancelled/u);

  // Second attempt: initially blocked, then user allows popups and clicks Continue in Dusk Wallet -> opens window synchronously and dismisses sheet.
  allowOpen = false;
  void root.press({ action: "connect-dusk" });
  await settle();
  assert.equal(slots.sheet.open, true);
  allowOpen = true;
  await root.press({ action: "popup-blocked-open" });
  assert.equal(slots.sheet.open, false);
  assert.equal(fakePopup.closed, false);
  // Closing the popup before handshake settles the pending connect cleanly.
  fakePopup.closed = true;
  t.mock.timers.tick(500);
  await settle();
});

test("outcome_unknown during confirmReview stays visible and stale even if the recipient switches mid-flight or afterwards, and preserves the receipt warning", async (t) => {
  const { OUTCOME_UNKNOWN_ERROR, html } = await import("./transfer-view.js");
  const { setEvmWalletStateForTests } = await import("./evm-wallet.js").catch(() => ({}));
  void setEvmWalletStateForTests;
  let releaseSend;
  const unknownError = () =>
    new DuskError("outcome_unknown", "Lost connection to Dusk Web Wallet", {
      code: 4900,
      data: { reason: "outcome_unknown", method: "dusk_sendTransaction", requestId: "req-99" },
    });
  const wallet = {
    ...duskWallet(ACCOUNT),
    sendTransaction: () =>
      new Promise((_resolve, reject) => {
        releaseSend = () => reject(unknownError());
      }),
  };
  const customServices = {
    ...services,
    withdrawals: {
      request: async () => ({
        claim: null,
        decoded: { amountWei: 1_000_000_000_000_000_000n, recipient: { account: ACCOUNT } },
        request: { contractId: "11".repeat(32), fnArgs: new Uint8Array([1]), fnName: "prove", gas: { limit: 100n, price: 1n } },
      }),
    },
  };
  let duskListener = null;
  wallet.subscribe = (fn) => {
    duskListener = fn;
    return () => {};
  };

  const { root, slots } = await openPage(t, `#/transfer/${WITHDRAWAL.hash}`, [WITHDRAWAL], { clock: true, network: customServices, wallet });
  // Open Prove withdrawal review -> wait for async preparation, then tick past 500ms confirm guard -> confirm
  await root.press({ action: "withdrawal-prove", id: WITHDRAWAL.id });
  await waitUntilReviewReady(slots);
  t.mock.timers.tick(600);
  void root.press({ action: "confirm" });
  await settle();
  assert.equal(typeof releaseSend, "function");

  // Simulate the wallet account changing while the send popup is in flight, THEN popup closes with outcome_unknown!
  wallet.state = { ...wallet.state, session: duskSessionOf(OTHER) };
  duskListener?.(wallet.state);
  releaseSend();
  await settle();

  // Review MUST remain open with OUTCOME_UNKNOWN_ERROR (NOT closed with "Review it again"), no Confirm button (replaced with Close + View transfer linking to the withdrawal's own hash), and receipt preserves the warning!
  assert.equal(slots.sheet.open, true);
  assert.equal(slots.sheet.innerHTML.includes(html(OUTCOME_UNKNOWN_ERROR)), true);
  assert.match(slots.sheet.innerHTML, /class="message warn"/u);
  assert.doesNotMatch(slots.sheet.innerHTML, /Review it again/iu);
  assert.doesNotMatch(slots.sheet.innerHTML, /data-action="confirm"/u);
  assert.match(slots.sheet.innerHTML, new RegExp(`data-action="view-outcome"[^>]*data-href="#/transfer/${WITHDRAWAL.hash}"`, "u"));
  assert.equal(slots.main.innerHTML.includes(html(OUTCOME_UNKNOWN_ERROR)), true);
  assert.doesNotMatch(slots.main.innerHTML, /The proof wasn't sent/iu);

  // Disconnecting or switching to a non-matching account AFTER outcome_unknown STILL must not auto-close the warning or restore Confirm!
  wallet.state = { ...wallet.state, session: duskSessionOf(null) };
  duskListener?.(wallet.state);
  await settle();
  assert.equal(slots.sheet.open, true);
  assert.equal(slots.sheet.innerHTML.includes(html(OUTCOME_UNKNOWN_ERROR)), true);
  assert.doesNotMatch(slots.sheet.innerHTML, /data-action="confirm"/u);
});

test("popup-blocked sheet over an open busy review preserves the review on Cancel, Escape, backdrop click, and abort", async (t) => {
  const { POPUP_PROTOCOL_ID, POPUP_PROTOCOL_VERSION, encodePopupEnvelope, parsePopupEnvelope } = await import("@dusk/connect/popup");
  let allowOpen = true;
  const origWindow = globalThis.window;
  const walletOrigin = new URL(cfg.dusk.webWalletConnectUrl).origin;
  const sendFromPopup = (source, msg) => {
    const ev = new Event("message");
    Object.defineProperty(ev, "origin", { value: walletOrigin });
    Object.defineProperty(ev, "source", { value: source });
    Object.defineProperty(ev, "data", { value: encodePopupEnvelope(msg) });
    globalThis.window.dispatchEvent(ev);
  };
  globalThis.window = Object.assign(new EventTarget(), {
    clearTimeout: (id) => globalThis.clearTimeout(id),
    open: () => {
      if (!allowOpen) return null;
      const boot = "a1".repeat(16);
      const win = {
        closed: false,
        close() { this.closed = true; },
        focus() {},
        postMessage(raw) {
          const parsed = parsePopupEnvelope(raw);
          if (!parsed.ok || parsed.msg.type !== "REQ") return;
          if (parsed.msg.method === "dusk_requestProfiles") {
            sendFromPopup(win, {
              boot,
              ok: true,
              protocol: POPUP_PROTOCOL_ID,
              requestId: parsed.msg.requestId,
              result: [{ account: ACCOUNT, profileId: "profile:0" }],
              sessionId: parsed.msg.sessionId,
              state: { authorized: true, chainId: cfg.dusk.chainId, profiles: [{ account: ACCOUNT, profileId: "profile:0" }] },
              type: "RES",
              v: POPUP_PROTOCOL_VERSION,
            });
          }
        },
      };
      queueMicrotask(() => sendFromPopup(win, { boot, protocol: POPUP_PROTOCOL_ID, type: "READY", v: POPUP_PROTOCOL_VERSION }));
      return win;
    },
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  });
  const { getDuskWallet } = await import("./dusk-wallet.js");
  t.after(() => {
    try {
      const w = getDuskWallet();
      w.provider?.destroy?.();
      w.destroy?.();
    } catch {}
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  useDuskWallet(null);
  const customServices = {
    ...services,
    withdrawals: {
      request: async () => ({
        claim: null,
        decoded: { amountWei: 1_000_000_000_000_000_000n, recipient: { account: ACCOUNT } },
        request: { contractId: "11".repeat(32), fnArgs: new Uint8Array([1]), fnName: "prove", gas: { limit: 100n, price: 1n } },
      }),
    },
  };
  const opening = openPage(t, `#/transfer/${WITHDRAWAL.hash}`, [WITHDRAWAL], { clock: true, network: customServices, wallet: null });
  for (let i = 0; i < 60; i += 1) {
    await settle();
    t.mock.timers.tick(100);
  }
  const { root, slots } = await opening;
  // Connect through the real web popup provider so provider state is genuinely authorized on cfg.dusk.chainId.
  await root.press({ action: "connect-dusk" });
  await settle();
  assert.equal(getDuskWallet().state.session.profile?.account, ACCOUNT);

  // Now block popups, open the Prove review sheet, wait for async preparation + Confirm guard, and press Confirm!
  allowOpen = false;
  await root.press({ action: "withdrawal-prove", id: WITHDRAWAL.id });
  await waitUntilReviewReady(slots);
  t.mock.timers.tick(600);

  // 1) Cancel button dismisses the blocked sheet and restores the review sheet intact!
  void root.press({ action: "confirm" });
  await settle();
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /Continue in Dusk Wallet/u);
  await root.press({ action: "popup-blocked-cancel" });
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /data-action="confirm"/u);
  assert.match(slots.sheet.innerHTML, /Cancelled\. Dusk Wallet wasn(?:'|&#039;)t opened\./u);
  assert.doesNotMatch(slots.sheet.innerHTML, /Cancelled in your wallet/u);

  // 2) Escape (`cancel` event on dialog) cancels the blocked sheet and restores the review sheet intact!
  t.mock.timers.tick(600);
  void root.press({ action: "confirm" });
  await settle();
  assert.match(slots.sheet.innerHTML, /Continue in Dusk Wallet/u);
  for (const fn of slots.sheet.listeners.cancel ?? []) fn({ preventDefault() {} });
  await settle();
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /data-action="confirm"/u);
  assert.match(slots.sheet.innerHTML, /Cancelled\. Dusk Wallet wasn(?:'|&#039;)t opened\./u);
  assert.doesNotMatch(slots.sheet.innerHTML, /Cancelled in your wallet/u);

  // 3) Backdrop click cancels the blocked sheet and restores the review sheet intact!
  t.mock.timers.tick(600);
  void root.press({ action: "confirm" });
  await settle();
  assert.match(slots.sheet.innerHTML, /Continue in Dusk Wallet/u);
  slots.sheet.closest = () => null;
  for (const fn of root.listeners.click ?? []) fn({ preventDefault() {}, target: slots.sheet });
  await settle();
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /data-action="confirm"/u);

  // 4) AbortSignal timeout (`popupBlockedTimeoutMs` expires) aborts requestPopupFromGesture and restores the review sheet intact!
  t.mock.timers.tick(600);
  void root.press({ action: "confirm" });
  await settle();
  assert.match(slots.sheet.innerHTML, /Continue in Dusk Wallet/u);
  t.mock.timers.tick(65_000);
  await settle();
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /data-action="confirm"/u);
  assert.doesNotMatch(slots.sheet.innerHTML, /Continue in Dusk Wallet/u);
});

test("clicking Connect during Dusk startup waits for state.dusk instead of returning silently", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const items = new Map([[`dusk-bridge:activity:v2:${cfg.profile}`, "[]"]]);
  globalThis.localStorage = { getItem: (k) => items.get(k) ?? null, removeItem: (k) => items.delete(k), setItem: (k, v) => items.set(k, String(v)) };
  globalThis.location = { hash: "#/", origin: "https://bridge.example", pathname: "/" };
  globalThis.document = { activeElement: null, addEventListener: () => {}, hasFocus: () => true, visibilityState: "visible" };
  globalThis.addEventListener = () => {};
  t.after(() => {
    delete globalThis.localStorage;
    delete globalThis.location;
    delete globalThis.document;
    delete globalThis.addEventListener;
  });

  let connectCalls = 0;
  const slowWallet = {
    ...duskWallet(""),
    connect: async () => {
      connectCalls += 1;
      return [{ account: ACCOUNT, profileId: "p0" }];
    },
  };
  useDuskWallet(slowWallet);
  const cfgWithWeb = { ...cfg, dusk: { ...cfg.dusk, webWalletConnectUrl: "https://apps.testnet.dusk.network/wallet/connect.html" } };
  const page1 = pageRoot();
  const startP = createAppController(page1.root, { cfg: cfgWithWeb, routes, services }).start();
  // Before start resolves, Connect Dusk Wallet is already rendered (no "Get Dusk Wallet" flash)
  assert.match(page1.slots.header.innerHTML, /Connect Dusk Wallet/u);
  await page1.root.press({ action: "connect-dusk" });
  await startP;
  assert.equal(connectCalls, 1);
});

test("fresh send outcome_unknown with error.data.hash persists Activity using review.signer and links to its receipt", async (t) => {
  const txHash = "de".repeat(32);
  let releaseSend;
  const sendWallet = {
    ...duskWallet(ACCOUNT),
    sendTransaction: () =>
      new Promise((_, reject) => {
        releaseSend = () =>
          reject(new DuskError("outcome_unknown", "Unclear", { code: 4900, data: { hash: txHash, method: "dusk_sendTransaction", reason: "outcome_unknown" } }));
      }),
  };
  let duskSub;
  sendWallet.subscribe = (fn) => { duskSub = fn; return () => {}; };
  const depositServices = {
    ...services,
    node: {
      ...services.node,
      publicBalance: async () => 50_000_000_000n,
    },
    rpc: async () => "0x1",
  };
  const { root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { clock: true, network: depositServices, wallet: sendWallet });
  for (const fn of root.listeners.input ?? []) fn({ target: { classList: { contains: () => false }, name: "amount", value: "1" } });
  await settle();
  for (const fn of root.listeners.input ?? []) fn({ target: { classList: { contains: () => false }, name: "recipient", value: EVM } });
  await settle();
  t.mock.timers.tick(500);
  await settle();
  await root.press({ action: "review" });
  await waitUntilReviewReady(slots);
  t.mock.timers.tick(600);
  void root.press({ action: "confirm" });
  await settle();
  assert.equal(typeof releaseSend, "function");
  // Switch active account mid-flight before error lands to verify recorded sender is review.signer (ACCOUNT), not OTHER!
  sendWallet.state = { ...sendWallet.state, session: duskSessionOf(OTHER) };
  duskSub?.(sendWallet.state);
  releaseSend();
  await settle();
  assert.match(slots.sheet.innerHTML, new RegExp(`data-action="view-outcome"[^>]*data-href="#/transfer/${txHash}"`, "u"));
  assert.match(slots.sheet.innerHTML, new RegExp(txHash.slice(0, 6), "u"));
  const stored = JSON.parse(globalThis.localStorage.getItem(`dusk-bridge:activity:v2:${cfg.profile}`) ?? "[]");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].hash, txHash);
  assert.equal(stored[0].sender, ACCOUNT);
});

test("outcome_unknown with hash on an escrow claim from the card or a Hyperlane approve step never records a phantom transfer", async (t) => {
  const txHash = "ef".repeat(32);
  const claimWallet = {
    ...duskWallet(ACCOUNT),
    sendTransaction: async () => {
      throw new DuskError("outcome_unknown", "Unclear", { code: 4900, data: { hash: txHash, method: "dusk_sendTransaction", reason: "outcome_unknown" } });
    },
  };
  const claimServices = {
    ...services,
    hyperlane: {
      allowance: async () => 0n,
      checkMailbox: async () => {},
      checkRoute: async () => {},
      dispatchFee: async () => 1_000_000n,
      escrow: async (_hash, list) => (list ?? cfg.hyperlane.tokens).map((token) => ({ pending: 50_000_000n, registered: false, token })),
      evmState: async () => null,
      paused: async () => false,
      tokenBalance: async () => 100_000_000n,
      transferGas: async () => null,
    },
    node: {
      ...services.node,
      accountBalance: async () => 50_000_000_000n,
      publicBalance: async () => 50_000_000_000n,
    },
    rpc: async () => "0x1",
  };
  // 1) Card-level escrow claim (entryId: null, amountLux: held) -> must NOT record a phantom transfer
  const { root, slots } = await openPage(t, "#/move/sepolia-to-dusk-usdd", [], { clock: true, network: claimServices, wallet: claimWallet });
  await settle();
  await root.press({ action: "escrow-claim", route: "sepolia-to-dusk-usdd" });
  await waitUntilReviewReady(slots);
  t.mock.timers.tick(600);
  await root.press({ action: "confirm" });
  await settle();
  assert.equal(slots.sheet.open, true);
  assert.doesNotMatch(slots.sheet.innerHTML, /data-action="view-outcome"/u);
  assert.match(slots.sheet.innerHTML, /data-action="close-sheet"/u);
  assert.deepEqual(JSON.parse(globalThis.localStorage.getItem(`dusk-bridge:activity:v2:${cfg.profile}`) ?? "[]"), []);

  // 2) Two-step Dusk EURd send approve step (review.kind === "send", step.kind === "approve") -> must NOT record approval hash as a transfer
  const page2 = pageRoot();
  useDuskWallet(claimWallet);
  globalThis.location.hash = "#/move/dusk-to-sepolia-eurd";
  await createAppController(page2.root, { cfg, routes, services: claimServices }).start();
  await settle();
  for (const fn of page2.root.listeners.input ?? []) fn({ target: { classList: { contains: () => false }, name: "amount", value: "1" } });
  await settle();
  for (const fn of page2.root.listeners.input ?? []) fn({ target: { classList: { contains: () => false }, name: "recipient", value: EVM } });
  await settle();
  t.mock.timers.tick(500);
  await settle();
  await page2.root.press({ action: "review" });
  await waitUntilReviewReady(page2.slots);
  t.mock.timers.tick(600);
  await page2.root.press({ action: "confirm" });
  await settle();
  assert.equal(page2.slots.sheet.open, true);
  assert.doesNotMatch(page2.slots.sheet.innerHTML, /data-action="view-outcome"/u);
  assert.match(page2.slots.sheet.innerHTML, /data-action="close-sheet"/u);
  assert.deepEqual(JSON.parse(globalThis.localStorage.getItem(`dusk-bridge:activity:v2:${cfg.profile}`) ?? "[]"), []);
});

test("choosing Dusk Web Wallet from the multi-wallet sheet prepares its gesture synchronously by providerId, clears refusal on retry, and Switch profile keeps the chosen wallet", async (t) => {
  const order = [];
  const listeners = new Set();
  let failNextConnect = true;
  const providers = [
    { name: "Dusk Wallet", rdns: "network.dusk.wallet", transport: "extension", uuid: "ext-1" },
    { name: "Dusk Web Wallet", rdns: "network.dusk.web-wallet", transport: "web", uuid: "web-1" },
  ];
  const multiWallet = {
    connect: async (opts) => {
      order.push(["connect", opts?.providerId ?? null]);
      if (opts?.providerId) {
        const picked = providers.find((p) => p.uuid === opts.providerId) ?? null;
        multiWallet.provider = { isDusk: true };
        multiWallet.state = { ...multiWallet.state, selectedProvider: picked };
      }
      if (failNextConnect) {
        failNextConnect = false;
        throw Object.assign(new Error("User rejected"), { code: 4001 });
      }
      multiWallet.state = {
        ...multiWallet.state,
        session: duskSessionOf(ACCOUNT, "dusk:2"),
      };
      for (const fn of listeners) fn(multiWallet.state);
      return [multiWallet.state.session.profile];
    },
    disconnect: async () => {
      order.push(["disconnect", multiWallet.state.selectedProvider?.uuid ?? null]);
      multiWallet.state = { ...multiWallet.state, session: duskSessionOf(null) };
      for (const fn of listeners) fn(multiWallet.state);
      return true;
    },
    prepareProviderGesture: (providerId, opts) => {
      order.push(["prepare", providerId ?? null, opts?.keepOpenForFlow]);
      return providerId === "web-1";
    },
    provider: null,
    refresh: async () => multiWallet.state,
    state: {
      providers,
      selectedProvider: null,
      preferredProviderMissing: true,
      ready: true,
      capabilities: null,
      session: duskSessionOf(null),
    },
    subscribe: (fn) => {
      listeners.add(fn);
      fn(multiWallet.state);
      return () => listeners.delete(fn);
    },
  };

  globalThis.ethereum = {
    on: () => {},
    removeListener: () => {},
    request: async ({ method }) => {
      if (method === "eth_accounts") return [EVM];
      if (method === "eth_chainId") return "0x1";
      if (method === "wallet_switchEthereumChain") throw Object.assign(new Error("User rejected"), { code: 4001 });
      return [];
    },
  };
  t.after(() => { delete globalThis.ethereum; });

  const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { account: null, wallet: multiWallet });
  await root.press({ action: "connect-dusk" });
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /Dusk Wallet/u);
  assert.match(slots.sheet.innerHTML, /Browser extension/u);
  assert.match(slots.sheet.innerHTML, /Dusk Web Wallet/u);
  assert.match(slots.sheet.innerHTML, /Web wallet/u);
  assert.match(slots.sheet.innerHTML, /The wallet you used here before isn't available\./u);

  // First pick (providerId is still null!): gesture MUST be prepared SYNCHRONOUSLY before awaiting anything,
  // with explicit providerId "web-1" (not falling back to state.providerId).
  const firstPick = root.press({ action: "choose-dusk", wallet: "web-1" });
  assert.deepEqual(order[0], ["prepare", "web-1", false]);
  await firstPick;
  await settle();
  const afterCancel = partsOf(slots.main.innerHTML, "message").map(textOf).join(" ");
  assert.equal(afterCancel, "Cancelled in your wallet");
  assert.doesNotMatch(afterCancel, /Nothing was sent/u);

  // Second pick succeeds: gesture prepared synchronously again, and the card's refusal message clears immediately on render.
  order.length = 0;
  await root.press({ action: "connect-dusk" });
  assert.equal(slots.sheet.open, true);
  const secondPick = root.press({ action: "choose-dusk", wallet: "web-1" });
  assert.deepEqual(order[0], ["prepare", "web-1", false]);
  await secondPick;
  await settle();
  assert.deepEqual(order, [
    ["prepare", "web-1", false],
    ["connect", "web-1"],
  ]);
  assert.doesNotMatch(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /Cancelled in your wallet/u);

  // Unchanged Dusk refresh while Dusk is already connected must NOT clear an EVM refusal message on the card.
  await root.press({ action: "switch-chain" });
  await settle();
  await root.press({ action: "close-menu" });
  assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /Cancelled in your wallet/u);
  for (const fn of listeners) fn({ ...multiWallet.state });
  await settle();
  await root.press({ action: "close-menu" });
  assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /Cancelled in your wallet/u);

  // Switch profile stays on web-1 rather than dropping back to the wallet chooser sheet.
  order.length = 0;
  await root.press({ action: "dusk-other-profile" });
  await settle();
  assert.equal(slots.sheet.open, false);
  assert.deepEqual(order, [
    ["prepare", null, false],
    ["disconnect", "web-1"],
    ["prepare", "web-1", false],
    ["connect", "web-1"],
  ]);
});

test("connected phone web wallet never shows desktop-only copy and connectedProofSubmitter reads state.session", async (t) => {
  const { connectedProofSubmitter, proofSubmitterFor } = await import("./services.js");
  const prevMatchMedia = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ matches: true });
  t.after(() => { globalThis.matchMedia = prevMatchMedia; });

  const connectedWallet = {
    connect: async () => [],
    disconnect: async () => true,
    ensureChain: async () => ({ chainId: cfg.dusk.chainId }),
    prepareProviderGesture: () => true,
    provider: { isDusk: true, request: async () => null, on() {}, off() {} },
    refresh: async () => connectedWallet.state,
    state: {
      providers: [{ icon: "", name: "Dusk Web Wallet", rdns: "network.dusk.web-wallet", transport: "web", uuid: "web-1" }],
      selectedProvider: { icon: "", name: "Dusk Web Wallet", rdns: "network.dusk.web-wallet", transport: "web", uuid: "web-1" },
      preferredProviderMissing: false,
      ready: true,
      capabilities: null,
      session: duskSessionOf(ACCOUNT, cfg.dusk.chainId),
    },
    subscribe: (fn) => { fn(connectedWallet.state); return () => {}; },
  };
  useDuskWallet(connectedWallet);
  t.after(() => useDuskWallet(null));
  assert.equal(connectedProofSubmitter(), proofSubmitterFor(ACCOUNT));

  const { slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], {
    account: ACCOUNT,
    wallet: connectedWallet,
  });
  assert.doesNotMatch(slots.main.innerHTML, /Needs Dusk Wallet on a computer/u);
});

test("already-connected withdrawal review on the expected chain skips extra popup prep", async (t) => {
  let prepCalls = 0;
  const connectedWallet = {
    connect: async () => [],
    disconnect: async () => true,
    ensureChain: async () => ({ chainId: cfg.dusk.chainId }),
    prepareProviderGesture: () => { prepCalls++; return true; },
    provider: { isDusk: true, request: async () => null, on() {}, off() {} },
    refresh: async () => connectedWallet.state,
    state: {
      providers: [{ icon: "", name: "Dusk Web Wallet", rdns: "network.dusk.web-wallet", transport: "web", uuid: "web-1" }],
      selectedProvider: { icon: "", name: "Dusk Web Wallet", rdns: "network.dusk.web-wallet", transport: "web", uuid: "web-1" },
      preferredProviderMissing: false,
      ready: true,
      capabilities: null,
      session: duskSessionOf(ACCOUNT, cfg.dusk.chainId),
    },
    subscribe: (fn) => { fn(connectedWallet.state); return () => {}; },
  };
  const withdrawalEntry = {
    amountLux: "200000000000",
    destination: ACCOUNT,
    hash: `0x${"ab".repeat(32)}`,
    id: "w-1",
    routeId: "dusk-evm-to-dusk",
    sourceAt: Date.now() - 60_000,
    stage: "ready_to_prove",
    status: "pending",
  };
  const { root, slots } = await openPage(t, `#/transfer/${withdrawalEntry.hash}`, [withdrawalEntry], {
    account: ACCOUNT,
    wallet: connectedWallet,
    withdrawals: {
      check: async () => ({ stage: "ready_to_prove" }),
      proveRequest: async () => ({ contractId: "0x" + "11".repeat(32), fnName: "prove", fnArgs: "0x", gas: { limit: "1", price: "1" }, deposit: "0" }),
    },
  });
  assert.match(slots.main.innerHTML, /data-action="withdrawal-prove"/u);
  prepCalls = 0;
  await root.press({ action: "withdrawal-prove", id: withdrawalEntry.id });
  assert.equal(prepCalls, 0);
});

test("withdrawal receipt gates canAct on duskAvailable and connectedProofSubmitter returns null when disconnected", async (t) => {
  const { connectedProofSubmitter } = await import("./services.js");
  const missingWallet = {
    connect: async () => [],
    disconnect: async () => true,
    ensureChain: async () => ({ chainId: cfg.dusk.chainId }),
    prepareProviderGesture: () => false,
    provider: null,
    refresh: async () => missingWallet.state,
    state: {
      providers: [],
      selectedProvider: null,
      preferredProviderMissing: false,
      ready: true,
      capabilities: null,
      session: duskSessionOf(null),
    },
    subscribe: (fn) => { fn(missingWallet.state); return () => {}; },
  };
  useDuskWallet(missingWallet);
  t.after(() => useDuskWallet(null));
  assert.equal(connectedProofSubmitter(), null);

  const withdrawalEntry = {
    amountLux: "200000000000",
    destination: ACCOUNT,
    hash: `0x${"ab".repeat(32)}`,
    id: "w-1",
    routeId: "dusk-evm-to-dusk",
    sourceAt: Date.now() - 60_000,
    stage: "ready_to_prove",
    status: "pending",
  };
  const { slots } = await openPage(t, `#/transfer/${withdrawalEntry.hash}`, [withdrawalEntry], {
    account: null,
    wallet: missingWallet,
  });
  assert.doesNotMatch(slots.main.innerHTML, /data-action="withdrawal-prove"/u);
});
