import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DuskError } from "@dusk/connect";
import { POPUP_PROTOCOL_ID, POPUP_PROTOCOL_VERSION, encodePopupEnvelope, parsePopupEnvelope } from "@dusk/connect/popup";
import { networks } from "@dusk-network/networks";

// The page as testnet's site runs it, with its settings from deployments.json:
// set before the page's own modules load, as they read them then.
globalThis.__DUSK_BRIDGE_CONFIG__ = JSON.parse(readFileSync(new URL("../deployments.json", import.meta.url), "utf8"))["https://bridge.testnet.dusk.network/"];
const { createAppController } = await import("./app-controller.js");
const { buildRoutes } = await import("./bridge-routes.js");
const { loadConfig } = await import("./config.js");
const { getDuskWallet, useDuskWallet } = await import("./dusk-wallet.js");
const { duskRecipientHash } = await import("./hyperlane.js");
const { linksOf, partsOf, textOf } = await import("./pages.fixtures.js");
const { duskEvmFeeMax } = await import("./quote.js");
const { connectedProofSubmitter, proofSubmitterFor } = await import("./services.js");
const { OUTCOME_UNKNOWN_ERROR, html } = await import("./transfer-view.js");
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

/** Lets what's under way finish: wallet and network answers, each a promise away. */
async function settle() {
  for (let turn = 0; turn < 30; turn += 1) await new Promise((resolve) => setImmediate(resolve));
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
  const picker = element({ contains: (target) => target.closest?.(".netmenu") === picker });
  slots.main.querySelector = (selector) => selector === ".netmenu" && slots.main.innerHTML.includes('class="netmenu"') ? picker : null;
  const root = element({ querySelector: (selector) => slots[/data-slot="(\w+)"/u.exec(selector)?.[1]] ?? slots.main.querySelector(selector) });
  /** A press on the control `data` describes, as the page's click handler gets it. */
  root.press = async (data, { attributes = {}, inPicker = false } = {}) => {
    const control = { dataset: data, getAttribute: (name) => attributes[name] ?? null };
    const target = { closest: (selector) => (selector === "[data-action]" || (inPicker && selector === ".netsel") ? control : null), dataset: data };
    for (const listener of root.listeners.click) listener({ preventDefault() {}, target });
    await settle();
  };
  return { picker, root, slots };
}

/** The wallet's answer when the request is cancelled there. */
const rejected = () => Object.assign(new Error("User rejected the request."), { code: 4001 });

const WEB = { name: "Dusk Web Wallet", rdns: "network.dusk.web-wallet", transport: "web", uuid: "web-1" };
const EXTENSION = { name: "Dusk Wallet", rdns: "network.dusk.wallet", transport: "extension", uuid: "ext-1" };
const duskSessionOf = (account, chainId = cfg.dusk.chainId) =>
  account
    ? { status: "connected", profile: { account, profileId: "p0" }, profiles: [{ account, profileId: "p0" }], network: { chainId } }
    : { status: "disconnected" };

/** Connected to the given account, refusing to connect or disconnect by default. */
function duskWallet(account, info = EXTENSION) {
  return {
    connect: async () => {
      throw rejected();
    },
    disconnect: async () => false,
    ensureChain: async () => ({ chainId: cfg.dusk.chainId }),
    provider: info,
    refresh: async () => {},
    state: { providers: info ? [info] : [], selectedProvider: info, session: duskSessionOf(account) },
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
function startPage(t, hash, activity, { account = ACCOUNT, bridgeRoutes = routes, clock = false, network = services, wallet = duskWallet(account) } = {}) {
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
  page.mount = () => createAppController(page.root, { cfg, routes: bridgeRoutes, services: network }).start();
  page.started = page.mount();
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
  page.keydown = (key, { inApp = true, inPicker = false, shiftKey = false, target } = {}) => {
    const event = {
      defaultPrevented: false,
      key,
      preventDefault() { this.defaultPrevented = true; },
      shiftKey,
      target: target ?? { closest: (selector) => inPicker ? page.root.querySelector(selector) : null },
    };
    if (inApp) page.root.onkeydown?.(event);
    for (const listener of told.keydown ?? []) listener(event);
    return event.defaultPrevented;
  };
  return page;
}

async function openPage(...args) {
  const page = startPage(...args);
  await page.started;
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

const pickerTitle = (slots) => textOf(partsOf(slots.main.innerHTML, "netmenu-t")[0]);

test("the asset picker explains route choices and only switches to an enabled route", async (t) => {
  const paused = "dusk-to-sepolia-eurd";
  const bridgeRoutes = buildRoutes({ ...cfg, pausedRoutes: [...cfg.pausedRoutes, paused] });
  const times = { ...services.times, get: () => ({ deposit: { lagSeconds: 290 } }) };
  const { root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { bridgeRoutes, network: { ...services, times } });
  const press = (action, data, attributes) => root.press({ action, ...data }, { attributes, inPicker: true });
  const network = (id) => {
    const [option] = slots.main.innerHTML.match(new RegExp(`<button[^>]*data-action="pick-net" data-route="${id}"[^>]*>.*?</button>`, "su")) ?? [];
    assert.ok(option, `network option for ${id}`);
    return option;
  };
  const note = (id) => textOf(partsOf(network(id), "sb")[0]);

  await press("open-menu", { side: "to" });
  assert.equal(pickerTitle(slots), "Select destination asset");
  assert.match(slots.main.innerHTML, /data-action="open-menu" data-side="to" aria-haspopup="dialog" aria-expanded="true"/u);
  assert.match(slots.main.innerHTML, /role="dialog" aria-label="Destination asset and network picker"/u);
  assert.match(slots.main.innerHTML, /data-action="pick-asset" data-asset="EURd"/u);
  await press("pick-asset", { asset: "EURd" });
  assert.match(network(paused), /aria-disabled="true"/u);
  assert.equal(note(paused), "Paused on testnet");
  await press("close-menu");
  await press("open-menu", { side: "to" });
  await press("pick-asset", { asset: "DUSK" });
  assert.equal(pickerTitle(slots), "Select network for DUSK");
  assert.equal(note("dusk-to-ethereum"), "ERC20 DUSK · Service transfer · Paused on testnet");
  assert.equal(note("dusk-to-sepolia"), "DUSK · Hyperlane · ~20 s");
  assert.equal(note("dusk-to-dusk-evm"), "~5 min");

  await press("open-menu", { side: "from" });
  await press("pick-asset", { asset: "DUSK" });
  assert.equal(note("ethereum-to-dusk"), "ERC20 DUSK · Migration · To Dusk · Paused on testnet");
  assert.equal(note("sepolia-to-dusk"), "DUSK · Hyperlane · To Dusk");
  const before = slots.main.innerHTML;
  const [, disabled] = /aria-disabled="([^"]+)"/u.exec(network("ethereum-to-dusk")) ?? [];
  assert.equal(disabled, "true");
  await press("pick-net", { route: "ethereum-to-dusk" }, { "aria-disabled": disabled });
  assert.equal(slots.main.innerHTML, before);
  await press("pick-net", { route: "sepolia-to-dusk" });
  assert.equal(pickerTitle(slots), "");
  assert.match(slots.main.innerHTML, /aria-label="From: DUSK on Sepolia, via Hyperlane\./u);
  assert.match(slots.main.innerHTML, /aria-label="To: DUSK on Dusk\./u);
});

test("Back and Escape inside the picker return to assets, while Escape outside closes either step", async (t) => {
  const { keydown, root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", []);
  globalThis.CSS = { escape: (value) => value };
  t.after(() => delete globalThis.CSS);
  const press = (action, data) => root.press({ action, ...data }, { inPicker: true });
  const open = () => press("open-menu", { side: "from" });
  const pick = () => press("pick-asset", { asset: "DUSK" });

  await open();
  await pick();
  await press("picker-back");
  assert.equal(pickerTitle(slots), "Select source asset");
  await pick();
  keydown("Escape", { inPicker: true });
  assert.equal(pickerTitle(slots), "Select source asset");
  keydown("Escape", { inPicker: true });
  assert.equal(pickerTitle(slots), "");

  await open();
  await pick();
  keydown("Escape");
  assert.equal(pickerTitle(slots), "");
  await open();
  keydown("Escape");
  assert.equal(pickerTitle(slots), "");
});

test("a pick that changes the asset sent clears the amount typed, and says what else it changed", async (t) => {
  const { root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", []);
  const press = (action, data) => root.press({ action, ...data }, { inPicker: true });
  const amount = () => /id="amount"[^>]*value="([^"]*)"/u.exec(slots.main.innerHTML)?.[1];
  for (const listener of root.listeners.input) listener({ target: { classList: { contains: () => false }, name: "amount", value: "100" } });
  // Another way for the same DUSK keeps it.
  await press("open-menu", { side: "to" });
  await press("pick-asset", { asset: "DUSK" });
  await press("pick-net", { route: "dusk-to-sepolia" });
  assert.equal(amount(), "100");
  // EURd on To, which only goes to Sepolia: taken at once. From sends EURd now, so the 100 typed as DUSK goes.
  await press("open-menu", { side: "to" });
  await press("pick-asset", { asset: "EURd" });
  assert.equal(pickerTitle(slots), "");
  assert.match(slots.main.innerHTML, /aria-label="From: EURd on Dusk\./u);
  assert.match(slots.main.innerHTML, /aria-label="To: EURd on Sepolia\./u);
  assert.equal(amount(), "");
  t.mock.timers.tick(100);
  assert.equal(slots.live.textContent, "From is now EURd on Dusk. The amount was cleared.");
});

test("a network with one asset opens its picker on the networks, and a side with one route is no picker", async (t) => {
  const bridgeRoutes = routes.filter((route) => route.token.symbol === "DUSK");
  const { go, keydown, root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { bridgeRoutes });
  const press = (action, data) => root.press({ action, ...data }, { inPicker: true });
  await press("open-menu", { side: "to" });
  assert.equal(pickerTitle(slots), "Select network for DUSK");
  assert.doesNotMatch(slots.main.innerHTML, /data-action="picker-back"/u);
  // No assets to go back to: Escape closes it.
  keydown("Escape", { inPicker: true });
  assert.equal(pickerTitle(slots), "");
  // Hyperlane's DUSK on Sepolia says so, as Sepolia's ERC20 DUSK is DUSK there too.
  await press("open-menu", { side: "to" });
  await press("pick-net", { route: "dusk-to-sepolia" });
  assert.match(slots.main.innerHTML, /aria-label="To: DUSK on Sepolia, via Hyperlane\./u);
  assert.equal(textOf(partsOf(slots.main.innerHTML, "tok-network")[1]), "on Sepolia · Hyperlane");
  // DuskEVM's one way is to Dusk: To is what it is.
  await go("#/move/dusk-evm-to-dusk");
  assert.match(slots.main.innerHTML, /data-side="from"/u);
  assert.doesNotMatch(slots.main.innerHTML, /data-side="to"/u);
  assert.equal(textOf(partsOf(slots.main.innerHTML, "fixed")[0]), "DUSK on Dusk");
});

test("leaving the bridge clears the picker and Escape still reaches other sheets", async (t) => {
  const { go, keydown, root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", []);
  const openPicker = async () => {
    await root.press({ action: "open-menu", side: "from" }, { inPicker: true });
    await root.press({ action: "pick-asset", asset: "DUSK" }, { inPicker: true });
  };
  await openPicker();
  assert.equal(pickerTitle(slots), "Select network for DUSK");

  await go("#/transfers");
  await go("#/");
  assert.equal(pickerTitle(slots), "");

  await openPicker();
  await go("#/transfers");
  await root.press({ action: "open-network" });
  assert.equal(slots.sheet.open, true);
  assert.equal(keydown("Escape"), false);
});

test("the picker handles Escape only with an open menu in its mounted app", async (t) => {
  const { keydown, mount, root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", []);
  await root.press({ action: "open-menu", side: "from" }, { inPicker: true });
  assert.equal(pickerTitle(slots), "Select source asset");
  assert.equal(keydown("Escape", { inApp: false }), false);

  slots.main.innerHTML = "";
  assert.equal(keydown("Escape"), false);

  const handleKeydown = root.onkeydown;
  await mount();
  assert.notEqual(root.onkeydown, handleKeydown);
  assert.equal(pickerTitle(slots), "");
  assert.equal(keydown("Escape"), false);
});

test("Tab stays in the picker on a phone and moves freely on desktop", async (t) => {
  const phone = { matches: true };
  globalThis.matchMedia = (query) => query === "(max-width: 767px)" ? phone : { matches: false };
  t.after(() => delete globalThis.matchMedia);
  const { keydown, picker, root } = await openPage(t, "#/move/dusk-to-dusk-evm", []);
  await root.press({ action: "open-menu", side: "from" }, { inPicker: true });
  await root.press({ action: "pick-asset", asset: "DUSK" }, { inPicker: true });

  let focused;
  const button = () => ({ closest: (selector) => root.querySelector(selector), focus() { focused = this; } });
  const [back, close, lastNetwork] = Array.from({ length: 3 }, button);
  const controls = [back, close, lastNetwork];
  picker.contains = (target) => controls.includes(target);
  picker.querySelectorAll = () => controls;

  assert.equal(keydown("Tab", { target: lastNetwork }), true);
  assert.equal(focused, back);
  assert.equal(keydown("Tab", { shiftKey: true, target: back }), true);
  assert.equal(focused, lastNetwork);
  assert.equal(keydown("Tab", { target: close }), false);
  assert.equal(keydown("Tab"), true);
  assert.equal(focused, back);

  phone.matches = false;
  assert.equal(keydown("Tab", { target: lastNetwork }), false);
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
function evmWallet(t, account = EVM, { chainId = "0x2e9", refuseSwitch = false } = {}) {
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
      if (refuseSwitch && method === "wallet_switchEthereumChain") throw rejected();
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

/**
 * Waits for `done`, two seconds at most. Preparing a Dusk call hashes its
 * bytes via WebCrypto on Node's worker pool, so it waits on wall time rather
 * than a fixed setImmediate count.
 */
async function until(done) {
  const deadline = performance.now() + 2_000;
  while (!done() && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
}

/** Until the open review's request is built, where that's after it opens: Confirm takes no press before. */
async function prepared(slots) {
  const ready = () =>
    slots.sheet.open &&
    /data-action="confirm"(?![^>]*disabled)/u.test(slots.sheet.innerHTML) &&
    !slots.sheet.innerHTML.includes("Preparing…");
  await until(ready);
  assert.ok(ready(), "Expected an open review with Confirm enabled");
}

async function typeField(root, name, value) {
  for (const listener of root.listeners.input) listener({ target: { classList: { contains: () => false }, name, value } });
  await settle();
}

const typeAmount = (root, value) => typeField(root, "amount", value);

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

/** Stand in for the browser and the wallet that answers the real SDK's connect and disconnect requests. */
function withPopupWindow(t, { connect = false } = {}) {
  const original = globalThis.window;
  const browser = { account: ACCOUNT, allowed: connect, attempts: 0 };
  const origin = new URL(cfg.dusk.webWalletConnectUrl).origin;
  globalThis.window = Object.assign(new EventTarget(), {
    open() {
      browser.attempts++;
      if (!browser.allowed) return null;
      const reply = (msg) => {
        const data = encodePopupEnvelope({ boot: "a1".repeat(16), protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, ...msg });
        window.dispatchEvent(Object.assign(new Event("message"), { data, origin, source: popup }));
      };
      const popup = {
        closed: false,
        close() { this.closed = true; },
        focus() {},
        postMessage(raw) {
          const { msg } = parsePopupEnvelope(raw);
          if (msg?.type !== "REQ" || !["dusk_requestProfiles", "dusk_disconnect"].includes(msg.method)) return;
          const authorized = msg.method === "dusk_requestProfiles";
          const profiles = authorized ? [{ account: browser.account, profileId: "profile:0" }] : [];
          reply({
            type: "RES", ok: true, requestId: msg.requestId, sessionId: msg.sessionId, result: authorized ? profiles : true,
            state: { authorized, chainId: cfg.dusk.chainId, profiles },
          });
        },
      };
      // A popup posts READY in a later task, after the blocked-open promise has resolved.
      if (connect) setImmediate(() => reply({ type: "READY" }));
      browser.popup = popup;
      return popup;
    },
  });
  t.after(() => {
    const wallet = getDuskWallet();
    wallet.provider?.destroy();
    wallet.destroy();
    useDuskWallet(null);
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  return browser;
}

test("a blocked popup retries synchronously on click and cancels cleanly", async (t) => {
  const browser = withPopupWindow(t);
  const { root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { clock: true, wallet: null });
  await root.press({ action: "connect-dusk" });
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /Continue in Dusk Wallet/u);
  assert.match(slots.sheet.innerHTML, /data-action="popup-blocked-open"/u);

  // First click still blocked (e.g. in-app WebView): keeps sheet open and explains how to proceed.
  const attemptsBeforeRetry = browser.attempts;
  const retry = root.press({ action: "popup-blocked-open" });
  assert.equal(browser.attempts, attemptsBeforeRetry + 1);
  await retry;
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /still blocked/u);

  // Cancelling after a blocked retry resolves null -> @dusk/connect rejects with popup_blocked -> card gives clear popup guidance.
  await root.press({ action: "popup-blocked-cancel" });
  assert.equal(slots.sheet.open, false);
  assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /blocked the Dusk Wallet window/u);

  // Cancelling before attempting retry rejects as user cancellation (4001).
  await root.press({ action: "connect-dusk" });
  assert.equal(slots.sheet.open, true);
  await root.press({ action: "popup-blocked-cancel" });
  assert.equal(slots.sheet.open, false);
  assert.match(partsOf(slots.main.innerHTML, "message").map(textOf).join(" "), /Cancelled/u);

  // Allow the retry, then close the popup before the handshake.
  await root.press({ action: "connect-dusk" });
  assert.equal(slots.sheet.open, true);
  browser.allowed = true;
  await root.press({ action: "popup-blocked-open" });
  assert.equal(slots.sheet.open, false);
  assert.equal(browser.popup.closed, false);
  browser.popup.close();
  t.mock.timers.tick(500);
  await settle();
});

test("Switch profile explains the disconnect when the second popup is blocked and resumes on Continue", async (t) => {
  const browser = withPopupWindow(t, { connect: true });
  const { root, slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { clock: true, wallet: null });
  await root.press({ action: "connect-dusk" });
  assert.equal(getDuskWallet().state.session.profile.account, ACCOUNT);
  await root.press({ action: "open-dusk" });
  const switching = root.press({ action: "dusk-other-profile" });
  browser.allowed = false;
  await switching;
  assert.equal(getDuskWallet().state.session.status, "disconnected");
  assert.match(slots.sheet.innerHTML, /Dusk Wallet disconnected\. Press below to choose another profile\./u);
  browser.account = OTHER;
  browser.allowed = true;
  await root.press({ action: "popup-blocked-open" });
  assert.equal(getDuskWallet().state.session.profile.account, OTHER);
  assert.equal(slots.sheet.open, false);
});

const withdrawalServices = {
  ...services,
  withdrawals: {
    request: async () => ({
      claim: null,
      decoded: { amountWei: 1_000_000_000_000_000_000n, recipient: { account: ACCOUNT } },
      request: { contractId: "11".repeat(32), fnArgs: new Uint8Array([1]), fnName: "prove", gas: { limit: 100n, price: 1n } },
    }),
  },
};

const openWithdrawal = (t, wallet) =>
  openPage(t, `#/transfer/${WITHDRAWAL.hash}`, [WITHDRAWAL], { clock: true, network: withdrawalServices, wallet });

const unknownError = (hash) => new DuskError("outcome_unknown", "Lost connection", {
  code: 4900, data: { hash, method: "dusk_sendTransaction", reason: "outcome_unknown", requestId: "req-99" },
});

async function confirm(t, { root, slots }, gesture) {
  await prepared(slots);
  t.mock.timers.tick(600);
  const previous = gesture?.mock.callCount();
  const press = root.press({ action: "confirm" });
  if (gesture) {
    assert.deepEqual(gesture.mock.calls[previous]?.arguments, [undefined, { keepOpenForFlow: true }]);
  }
  await press;
}

/** Switch profiles after the wallet receives the request, before it reports the uncertain result. */
async function switchDuringSend(t, page, dusk, hash) {
  let releaseSend;
  dusk.wallet.sendTransaction = () => new Promise((_, reject) => {
    releaseSend = () => reject(unknownError(hash));
  });
  await confirm(t, page);
  assert.equal(typeof releaseSend, "function");
  dusk.switchTo(OTHER);
  releaseSend();
  await settle();
}

test("outcome_unknown on a proof survives a mid-flight switch and later disconnect, including on the receipt", async (t) => {
  const dusk = duskSender(ACCOUNT);
  const page = await openWithdrawal(t, dusk.wallet);
  const { root, slots } = page;
  await root.press({ action: "withdrawal-prove", id: WITHDRAWAL.id });
  await switchDuringSend(t, page, dusk);
  assert.equal(slots.sheet.open, true);
  assert.equal(slots.sheet.innerHTML.includes(html(OUTCOME_UNKNOWN_ERROR)), true);
  assert.match(slots.sheet.innerHTML, /class="message warn"/u);
  assert.doesNotMatch(slots.sheet.innerHTML, /Review it again/iu);
  assert.doesNotMatch(slots.sheet.innerHTML, /data-action="confirm"/u);
  assert.match(slots.sheet.innerHTML, new RegExp(`data-action="view-outcome"[^>]*data-href="#/transfer/${WITHDRAWAL.hash}"`, "u"));
  assert.equal(slots.main.innerHTML.includes(html(OUTCOME_UNKNOWN_ERROR)), true);
  assert.doesNotMatch(slots.main.innerHTML, /The proof wasn't sent/iu);

  dusk.switchTo(null);
  await settle();
  assert.equal(slots.sheet.open, true);
  assert.equal(slots.sheet.innerHTML.includes(html(OUTCOME_UNKNOWN_ERROR)), true);
  assert.doesNotMatch(slots.sheet.innerHTML, /data-action="confirm"/u);
});

test("popup-blocked sheet over an open busy review preserves the review on Cancel, Escape, backdrop click, and abort", async (t) => {
  const browser = withPopupWindow(t, { connect: true });
  const page = await openWithdrawal(t, null);
  const { root, slots } = page;
  await root.press({ action: "connect-dusk" });
  assert.equal(getDuskWallet().state.session.profile?.account, ACCOUNT);

  browser.allowed = false;
  await root.press({ action: "withdrawal-prove", id: WITHDRAWAL.id });
  slots.sheet.closest = () => null;
  const dismiss = {
    cancel: () => root.press({ action: "popup-blocked-cancel" }),
    escape: () => slots.sheet.listeners.cancel.forEach((fn) => fn({ preventDefault() {} })),
    backdrop: () => root.listeners.click.forEach((fn) => fn({ preventDefault() {}, target: slots.sheet })),
    abort: () => t.mock.timers.tick(65_000),
  };
  for (const [how, close] of Object.entries(dismiss)) {
    await confirm(t, page);
    assert.equal(slots.sheet.open, true, how);
    assert.match(slots.sheet.innerHTML, /Continue in Dusk Wallet/u, how);
    await close();
    await settle();
    assert.equal(slots.sheet.open, true, how);
    assert.match(slots.sheet.innerHTML, /data-action="confirm"/u, how);
    assert.doesNotMatch(slots.sheet.innerHTML, /Continue in Dusk Wallet/u, how);
    if (how !== "abort") {
      assert.match(slots.sheet.innerHTML, /Cancelled\. Dusk Wallet wasn(?:'|&#039;)t opened\./u, how);
      assert.doesNotMatch(slots.sheet.innerHTML, /Cancelled in your wallet/u, how);
    }
  }
});

test("Connect is available during Dusk startup and the click reaches the wallet", async (t) => {
  const wallet = duskWallet(null);
  wallet.connect = t.mock.fn(async () => [{ account: ACCOUNT, profileId: "p0" }]);
  const { root, slots, started } = startPage(t, "#/", [], { clock: true, wallet });
  assert.match(slots.header.innerHTML, /Connect Dusk Wallet/u);
  await root.press({ action: "connect-dusk" });
  await started;
  assert.equal(wallet.connect.mock.callCount(), 1);
});

const depositServices = {
  ...services,
  node: { ...services.node, publicBalance: async () => 50_000_000_000n },
  rpc: async () => "0x1",
};
const storedActivity = () => JSON.parse(globalThis.localStorage.getItem(`dusk-bridge:activity:v2:${cfg.profile}`) ?? "[]");

async function fillAndReview(t, { root }) {
  await typeAmount(root, "1");
  await typeField(root, "recipient", EVM);
  t.mock.timers.tick(500);
  await settle();
  await root.press({ action: "review" });
}

test("fresh send outcome_unknown with error.data.hash persists Activity using review.signer and links to its receipt", async (t) => {
  const txHash = "de".repeat(32);
  const dusk = duskSender(ACCOUNT);
  const page = await openPage(t, "#/move/dusk-to-dusk-evm", [], { clock: true, network: depositServices, wallet: dusk.wallet });
  const { slots } = page;
  await fillAndReview(t, page);
  await switchDuringSend(t, page, dusk, txHash);
  assert.match(slots.sheet.innerHTML, new RegExp(`data-action="view-outcome"[^>]*data-href="#/transfer/${txHash}"`, "u"));
  assert.match(slots.sheet.innerHTML, new RegExp(txHash.slice(0, 6), "u"));
  assert.ok(slots.sheet.innerHTML.includes(`/transactions/transaction?id=${txHash}`));
  const stored = storedActivity();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].hash, txHash);
  assert.equal(stored[0].sender, ACCOUNT);
});

test("outcome_unknown with hash on an escrow claim from the card or a Hyperlane approve step never records a phantom transfer", async (t) => {
  const txHash = "ef".repeat(32);
  const wallet = duskWallet(ACCOUNT, WEB);
  wallet.prepareProviderGesture = t.mock.fn(() => true);
  wallet.sendTransaction = async () => { throw unknownError(txHash); };
  const network = {
    ...depositServices,
    node: { ...depositServices.node, accountBalance: async () => 50_000_000_000n },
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
  };
  const page = await openPage(t, "#/move/sepolia-to-dusk-usdd", [], { clock: true, network, wallet });
  const { root, slots, go } = page;
  async function checkNoTransfer() {
    await confirm(t, page, wallet.prepareProviderGesture);
    assert.equal(slots.sheet.open, true);
    assert.ok(slots.sheet.innerHTML.includes(html(OUTCOME_UNKNOWN_ERROR)));
    assert.doesNotMatch(slots.sheet.innerHTML, /data-action="view-outcome"/u);
    assert.match(slots.sheet.innerHTML, /data-action="close-sheet"/u);
    assert.deepEqual(storedActivity(), []);
  }

  await root.press({ action: "escrow-claim", route: "sepolia-to-dusk-usdd" });
  assert.equal(wallet.prepareProviderGesture.mock.callCount(), 0);
  await checkNoTransfer();

  await root.press({ action: "close-sheet" });
  await go("#/move/dusk-to-sepolia-eurd");
  await fillAndReview(t, page);
  assert.match(slots.sheet.innerHTML, /Approve/u);
  await checkNoTransfer();
});

test("choosing Dusk Web Wallet from the multi-wallet sheet connects synchronously by providerId, clears refusal on retry, and Switch profile keeps the chosen wallet", async (t) => {
  const order = [];
  const { wallet, switchTo } = duskSender(null);
  wallet.provider = null;
  wallet.state = { providers: [EXTENSION, WEB], preferredProviderMissing: true, session: duskSessionOf(null) };
  wallet.prepareProviderGesture = (id, opts) => {
    order.push(["prepare", id ?? null, opts.keepOpenForFlow]);
    return id === WEB.uuid;
  };
  let failNextConnect = true;
  wallet.connect = async ({ providerId }) => {
    order.push(["connect", providerId]);
    wallet.provider = wallet.state.providers.find((p) => p.uuid === providerId);
    wallet.state = { ...wallet.state, selectedProvider: wallet.provider };
    if (failNextConnect) {
      failNextConnect = false;
      throw rejected();
    }
    switchTo(ACCOUNT);
    return [wallet.state.session.profile];
  };
  wallet.disconnect = async () => {
    order.push(["disconnect", wallet.state.selectedProvider.uuid]);
    switchTo(null);
    return true;
  };
  evmWallet(t, EVM, { chainId: "0x1", refuseSwitch: true });
  const { root, slots } = await openPage(t, "#/move/dusk-evm-to-dusk", [], { wallet });
  const message = () => partsOf(slots.main.innerHTML, "message").map(textOf).join(" ");
  await root.press({ action: "connect-dusk" });
  assert.equal(slots.sheet.open, true);
  assert.match(slots.sheet.innerHTML, /Dusk Wallet/u);
  assert.match(slots.sheet.innerHTML, /Browser extension/u);
  assert.match(slots.sheet.innerHTML, /Dusk Web Wallet/u);
  assert.match(slots.sheet.innerHTML, /Web wallet/u);
  assert.match(slots.sheet.innerHTML, /The wallet you used here before isn't available\./u);

  async function pickWeb() {
    const pick = root.press({ action: "choose-dusk", wallet: "web-1" });
    assert.deepEqual(order[0], ["connect", "web-1"]);
    await pick;
  }
  await pickWeb();
  const afterCancel = message();
  assert.equal(afterCancel, "Cancelled in your wallet");
  assert.doesNotMatch(afterCancel, /Nothing was sent/u);

  // Second pick succeeds: connects directly in the click gesture without duplicate prepare, and clears the refusal message.
  order.length = 0;
  await root.press({ action: "connect-dusk" });
  assert.equal(slots.sheet.open, true);
  await pickWeb();
  assert.deepEqual(order, [["connect", "web-1"]]);
  assert.doesNotMatch(message(), /Cancelled in your wallet/u);

  // Unchanged Dusk refresh while Dusk is already connected must NOT clear an EVM refusal message on the card.
  await root.press({ action: "switch-chain" });
  await root.press({ action: "open-menu", side: "from" });
  await root.press({ action: "close-menu" });
  assert.match(message(), /Cancelled in your wallet/u);
  switchTo(ACCOUNT);
  await settle();
  await root.press({ action: "open-menu", side: "from" });
  await root.press({ action: "close-menu" });
  assert.match(message(), /Cancelled in your wallet/u);

  // Switch profile stays on web-1 rather than dropping back to the wallet chooser sheet.
  order.length = 0;
  await root.press({ action: "dusk-other-profile" });
  assert.equal(slots.sheet.open, false);
  assert.deepEqual(order, [
    ["disconnect", "web-1"],
    ["connect", "web-1"],
  ]);
});

test("connected phone web wallet never shows desktop-only copy and connectedProofSubmitter reads state.session", async (t) => {
  const prevMatchMedia = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ matches: true });
  t.after(() => { globalThis.matchMedia = prevMatchMedia; });

  const { slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { wallet: duskWallet(ACCOUNT, WEB) });
  assert.equal(connectedProofSubmitter(), proofSubmitterFor(ACCOUNT));
  assert.doesNotMatch(slots.main.innerHTML, /Needs Dusk Wallet on a computer/u);
});

test("already-connected withdrawal review on the expected chain skips extra popup prep", async (t) => {
  const wallet = duskWallet(ACCOUNT, WEB);
  wallet.prepareProviderGesture = t.mock.fn(() => true);
  const { root, slots } = await openWithdrawal(t, wallet);
  assert.match(slots.main.innerHTML, /data-action="withdrawal-prove"/u);
  await root.press({ action: "withdrawal-prove", id: WITHDRAWAL.id });
  await prepared(slots);
  assert.equal(wallet.prepareProviderGesture.mock.callCount(), 0);
});

test("a missing wallet hides the withdrawal action and has no proof submitter", async (t) => {
  const { slots } = await openWithdrawal(t, duskWallet(null, null));
  assert.equal(connectedProofSubmitter(), null);
  assert.doesNotMatch(slots.main.innerHTML, /data-action="withdrawal-prove"/u);
});

test("hydrating a locked extension updates both header and transfer card CTA to Unlock Dusk Wallet", async (t) => {
  let listener;
  const wallet = {
    ...duskWallet(null),
    subscribe: (fn) => {
      listener = fn;
      fn(wallet.state);
      return () => {};
    },
  };
  const { slots } = await openPage(t, "#/move/dusk-to-dusk-evm", [], { wallet });
  assert.match(slots.header.innerHTML, /Connect Dusk Wallet/u);
  assert.match(slots.main.innerHTML, /Connect Dusk Wallet/u);

  wallet.state = { ...wallet.state, session: { status: "locked", network: { chainId: cfg.dusk.chainId } } };
  listener(wallet.state);
  await settle();
  assert.match(slots.header.innerHTML, /Unlock Dusk Wallet/u);
  assert.match(slots.main.innerHTML, /Unlock Dusk Wallet/u);
  assert.doesNotMatch(slots.main.innerHTML, /Connect Dusk Wallet/u);
});

test("prepared popup is closed on preflight throw or Hyperlane fee change, skipped on unknown-account claim, and preserved on outcome_unknown", async (t) => {
  const wallet = duskWallet(ACCOUNT, WEB);
  wallet.prepareProviderGesture = t.mock.fn(() => true);
  wallet.closePreparedPopup = t.mock.fn();
  let failEscrow = false;
  let allowanceVal = 0n;
  let dispatchFeeVal = 1_000_000n;
  const network = {
    ...depositServices,
    node: { ...depositServices.node, accountBalance: async () => 50_000_000_000n },
    hyperlane: {
      allowance: async () => allowanceVal,
      checkMailbox: async () => {},
      checkRoute: async () => {},
      dispatchFee: async () => dispatchFeeVal,
      escrow: async (_hash, list) => {
        if (failEscrow) throw new Error("node unavailable");
        return (list ?? cfg.hyperlane.tokens).map((token) => ({ pending: 50_000_000n, registered: false, token }));
      },
      evmState: async () => null,
      paused: async () => false,
      tokenBalance: async () => 100_000_000n,
      transferGas: async () => null,
    },
  };
  const page = await openPage(t, "#/move/sepolia-to-dusk-usdd", [], { clock: true, network, wallet });
  const { root, slots, go } = page;

  // 1. Preflight throw during claim Confirm closes the prepared popup cleanly
  await root.press({ action: "escrow-claim", route: "sepolia-to-dusk-usdd" });
  const afterOpenClaim = wallet.closePreparedPopup.mock.callCount();
  failEscrow = true;
  await confirm(t, page, wallet.prepareProviderGesture);
  assert.equal(wallet.closePreparedPopup.mock.callCount(), afterOpenClaim + 1);
  failEscrow = false;

  // 2. Hyperlane approval fee change closes the prepared popup before rebuilding
  await root.press({ action: "close-sheet" });
  await go("#/move/dusk-to-sepolia-eurd");
  await fillAndReview(t, page);
  dispatchFeeVal = 2_000_000n;
  const beforeApproveFeeChange = wallet.closePreparedPopup.mock.callCount();
  await confirm(t, page, wallet.prepareProviderGesture);
  assert.equal(wallet.closePreparedPopup.mock.callCount(), beforeApproveFeeChange + 1);

  // 3. outcome_unknown on send must NOT call closePreparedPopup so wallet guidance remains visible
  wallet.sendTransaction = async () => { throw unknownError("cd".repeat(32)); };
  const beforeUnknown = wallet.closePreparedPopup.mock.callCount();
  await confirm(t, page, wallet.prepareProviderGesture);
  assert.equal(wallet.closePreparedPopup.mock.callCount(), beforeUnknown);

  // 4. Hyperlane step 2 (transferRemote) FEE_CHANGED closes the prepared popup before rebuilding
  await root.press({ action: "close-sheet" });
  allowanceVal = 10_000_000_000n;
  dispatchFeeVal = 1_000_000n;
  await go("#/move/dusk-to-sepolia-eurd");
  await fillAndReview(t, page);
  dispatchFeeVal = 3_000_000n;
  const beforeFeeChange = wallet.closePreparedPopup.mock.callCount();
  await confirm(t, page, wallet.prepareProviderGesture);
  assert.equal(wallet.closePreparedPopup.mock.callCount(), beforeFeeChange + 1);

  // 5. Wrong-chain openClaimReview closes the prepared popup immediately after ensureDuskConnected
  // even when the subsequent escrow read fails!
  wallet.state = {
    ...wallet.state,
    session: { ...wallet.state.session, network: { chainId: "dusk:1" } },
  };
  wallet.ensureChain = async ({ chainId }) => {
    wallet.state = { ...wallet.state, session: { ...wallet.state.session, network: { chainId } } };
    return { chainId };
  };
  const beforeClaimFail = wallet.closePreparedPopup.mock.callCount();
  await root.press({ action: "close-sheet" });
  await go("#/move/sepolia-to-dusk-usdd");
  failEscrow = true;
  await root.press({ action: "escrow-claim", route: "sepolia-to-dusk-usdd" });
  await settle();
  assert.equal(wallet.closePreparedPopup.mock.callCount(), beforeClaimFail + 1);
  failEscrow = false;
});

// ---------------------------------------------------------------------------
// What each route's Confirm sends and keeps, by the controller's table
// ---------------------------------------------------------------------------

const everyRoute = buildRoutes({ ...cfg, pausedRoutes: [] });
const SEPOLIA = "0xaa36a7";
const word = (value) => `0x${BigInt(value).toString(16).padStart(64, "0")}`;
const MINED = { blockHash: `0x${"cd".repeat(32)}`, blockNumber: "0x10", logs: [], status: "0x1", transactionIndex: "0x0" };

/** What the EVM wallet is asked for where the migration contract may take `wei`, and no more. */
const approvalOf = (wei) => `0x095ea7b3${word(cfg.evmNetworks.ethereum.migrationContract).slice(2)}${word(wei).slice(2)}`.toLowerCase();

/** Sepolia's RPC as the migration asks it: every call goes through and every transaction is mined, with `allowance` left. */
function sepoliaRpc(t, allowance) {
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, { body }) => {
    const answer = ({ id, method, params }) => {
      const result = {
        eth_blockNumber: "0x10",
        eth_call: () => (params[0].data.startsWith("0xdd62ed3e") ? word(allowance()) : word(1)),
        eth_chainId: SEPOLIA,
        eth_getTransactionReceipt: () => ({ ...MINED, transactionHash: params[0] }),
      }[method];
      return { id, jsonrpc: "2.0", result: (typeof result === "function" ? result() : result) ?? null };
    };
    const asked = JSON.parse(body);
    return Response.json(Array.isArray(asked) ? asked.map(answer) : answer(asked));
  };
  t.after(() => {
    globalThis.fetch = original;
  });
}

/** Hyperlane's routes as these pages read them, with what a test says otherwise. */
const hyperlaneReads = (more = {}) => ({
  allowance: async () => 10n ** 12n,
  checkMailbox: async () => {},
  checkRoute: async () => {},
  dispatchFee: async () => 1_000_000n,
  escrow: async (_hash, list) => (list ?? cfg.hyperlane.tokens).map((token) => ({ pending: 0n, registered: false, token })),
  evm: async (method) => (method === "eth_call" ? word(1) : null),
  evmState: async () => ({ balance: 10n ** 12n, deliveryFeeWei: 7n, gasCoinWei: 10n ** 18n, gasPriceWei: 1n }),
  paused: async () => false,
  tokenBalance: async () => 10n ** 12n,
  transferCharge: async () => ({ native: 7n, token: 0n }),
  transferGas: async () => 150_000n,
  ...more,
});

/** Types 5 on the open card and opens its review. */
async function reviewFive(t, { root }) {
  await typeAmount(root, "5");
  t.mock.timers.tick(500);
  await settle();
  await root.press({ action: "review" });
}

test("each route sends its own request, and keeps the transfer with its accounts, its hash and what its tracking starts from", async (t) => {
  const evmReads = {
    ...withdrawalReads(),
    migrationGas: async () => ({ approve: 46_000n, migrate: 70_000n }),
    migrationState: async () => ({ allowanceWei: 0n, balanceWei: 10n ** 21n, gasCoinWei: 10n ** 17n, gasPriceWei: 1_000_000_000n }),
  };
  sepoliaRpc(t, () => 0n);
  const DUSK_HASH = "cd".repeat(32);
  const EVM_HASH = `0x${"ab".repeat(32)}`;
  const cases = {
    "dusk-evm-to-dusk": { chainId: "0x2e9", kept: { destination: ACCOUNT, hash: EVM_HASH, parties: [EVM, ACCOUNT], sender: EVM, stage: "submitted" }, sends: [cfg.duskEvm.predeploys.l2StandardBridge] },
    "dusk-to-dusk-evm": { kept: { destination: EVM, hash: DUSK_HASH, parties: [ACCOUNT, EVM], scanFrom: "1", sender: ACCOUNT }, sends: ["contract_call depositETHToWithValue"] },
    "dusk-to-ethereum": { kept: { destination: EVM, hash: DUSK_HASH, parties: [ACCOUNT, EVM], scanFrom: "1", sender: ACCOUNT }, sends: [`transfer ${cfg.service.account} ${EVM}`] },
    "dusk-to-sepolia": { kept: { destination: EVM, hash: DUSK_HASH, parties: [ACCOUNT, EVM], scanFrom: "1", sender: ACCOUNT }, sends: ["contract_call transfer_remote"] },
    // Approved first: the approval is kept with the migration it's for.
    "ethereum-to-dusk": { chainId: SEPOLIA, first: approvalOf(5n * 10n ** 18n), kept: { approvalHash: EVM_HASH, destination: ACCOUNT, hash: EVM_HASH, parties: [EVM, ACCOUNT], sender: EVM }, sends: [cfg.evmNetworks.ethereum.tokenContract, cfg.evmNetworks.ethereum.migrationContract] },
    // The route has never paid this account: its first transfer waits for a claim.
    "sepolia-to-dusk": { chainId: SEPOLIA, kept: { destination: ACCOUNT, firstToAccount: true, hash: EVM_HASH, parties: [EVM, ACCOUNT], sender: EVM }, sends: [cfg.hyperlane.tokens.find((token) => token.native).evm.token] },
  };
  for (const [route, { chainId, first, kept, sends }] of Object.entries(cases)) {
    const evm = evmWallet(t, EVM, { chainId });
    const dusk = duskSender(ACCOUNT);
    const network = { ...depositServices, evmReads, hyperlane: hyperlaneReads(), node: { ...depositServices.node, accountBalance: async () => 10n ** 13n } };
    const page = await openPage(t, `#/move/${route}`, [], { bridgeRoutes: everyRoute, clock: true, network, wallet: dusk.wallet });
    await reviewFive(t, page);
    for (const _ of chainId === SEPOLIA ? sends : [1]) {
      await confirm(t, page);
      for (let turn = 0; turn < 3; turn += 1) {
        t.mock.timers.tick(4_000);
        await settle();
      }
    }
    await until(() => globalThis.location.hash.startsWith("#/transfer/"));
    const asked = [...evm.sent.map(({ to }) => to), ...dusk.sent.map(({ fnName, kind, memo, to }) => [kind, fnName ?? `${to} ${memo}`].join(" "))];
    assert.deepEqual(asked.map((each) => each.toLowerCase()), sends.map((each) => each.toLowerCase()), route);
    if (first) assert.equal(evm.sent[0].data.toLowerCase(), first, route);
    const [entry] = storedActivity();
    const lower = (value) => JSON.parse(JSON.stringify(value).toLowerCase());
    const fields = ["amountLux", "approvalHash", "destination", "firstToAccount", "hash", "parties", "routeId", "scanFrom", "sender", "sentHere", "stage"];
    const has = Object.fromEntries(fields.filter((key) => entry?.[key] !== undefined && entry[key] !== null).map((key) => [key, entry[key]]));
    assert.deepEqual(lower(has), lower({ amountLux: "5000000000", routeId: route, sentHere: true, ...kept }), route);
    assert.equal(globalThis.location.hash, `#/transfer/${kept.hash}`, route);
    t.mock.timers.reset();
  }
});

test("a delivery fee that moved since the review is shown on it, and nothing goes to the EVM wallet until it's confirmed again", async (t) => {
  const evm = evmWallet(t, EVM, { chainId: SEPOLIA });
  let native = 7n;
  const network = { ...depositServices, hyperlane: hyperlaneReads({ transferCharge: async () => ({ native, token: 0n }) }) };
  const page = await openPage(t, "#/move/sepolia-to-dusk", [], { clock: true, network });
  await reviewFive(t, page);
  native = 9n;
  await confirm(t, page);
  await prepared(page.slots);
  assert.deepEqual(evm.sent, []);
  assert.equal(page.slots.sheet.open, true);
  assert.match(page.slots.sheet.innerHTML, /Bridge fee is now/u);
  await confirm(t, page);
  await until(() => !page.slots.sheet.open);
  assert.deepEqual(evm.sent.map(({ value }) => value), ["0x9"]);
  assert.equal(page.slots.sheet.open, false);
});

test("a revoke asks the EVM wallet for an approval of 0 from the account it was reviewed for, and for nothing once that switched", async (t) => {
  for (const switches of [false, true]) {
    const evm = evmWallet(t, EVM, { chainId: SEPOLIA });
    const state = () => ({ allowanceWei: evm.sent.length ? 0n : 10n ** 18n, balanceWei: 10n ** 21n, gasCoinWei: 10n ** 17n, gasPriceWei: 1_000_000_000n });
    sepoliaRpc(t, () => state().allowanceWei);
    const evmReads = { migrationGas: async () => ({ approve: 46_000n, migrate: 70_000n }), migrationState: async () => state(), revokeGas: async () => 46_000n };
    const page = await openPage(t, "#/move/ethereum-to-dusk", [], { bridgeRoutes: everyRoute, clock: true, network: { ...services, evmReads } });
    await settle();
    await page.root.press({ action: "approval-revoke" });
    assert.match(page.slots.sheet.innerHTML, /Revoke the approval|Revoke approval/u);
    await prepared(page.slots);
    t.mock.timers.tick(600);
    if (switches) evm.hold("eth_accounts");
    await page.root.press({ action: "confirm" });
    if (switches) {
      evm.switchTo("0x00000000000000000000000000000000000000e1");
      evm.release();
    }
    for (let turn = 0; turn < 3; turn += 1) {
      t.mock.timers.tick(4_000);
      await settle();
    }
    const token = cfg.evmNetworks.ethereum.tokenContract.toLowerCase();
    assert.deepEqual(evm.sent.map(({ data, from, to }) => [data, from, to].map((each) => each.toLowerCase())), switches ? [] : [[approvalOf(0n), EVM.toLowerCase(), token]]);
    assert.equal(page.slots.sheet.open, false);
    assert.equal(page.slots.main.innerHTML.includes("The approval is revoked."), !switches);
    assert.deepEqual(storedActivity(), []);
    t.mock.timers.reset();
  }
});

test("a claim that would pay out another amount than reviewed is shown again, and sent only once that's confirmed", async (t) => {
  const dusk = duskSender(ACCOUNT);
  let pending = 50_000_000n;
  const escrow = async (_hash, list) => (list ?? cfg.hyperlane.tokens).map((token) => ({ pending, registered: false, token }));
  const network = { ...depositServices, hyperlane: hyperlaneReads({ escrow }), node: { ...depositServices.node, accountBalance: async () => 10n ** 13n } };
  const held = { ...HELD, destination: ACCOUNT, recipientHash: duskRecipientHash(ACCOUNT) };
  const page = await openPage(t, `#/transfer/${held.hash}`, [held], { clock: true, network, wallet: dusk.wallet });
  await page.root.press({ action: "escrow-claim", id: held.id });
  await prepared(page.slots);
  const shown = () => page.slots.sheet.innerHTML.replace(/<[^>]+>/gu, "");
  assert.match(shown(), /Claim 50 USDd/u);
  pending = 60_000_000n;
  await confirm(t, page);
  await prepared(page.slots);
  assert.deepEqual(dusk.sent, []);
  assert.match(shown(), /The bridge now holds 60 USDd for this account/u);
  assert.match(shown(), /Claim 60 USDd/u);
  await confirm(t, page);
  await until(() => storedActivity()[0].pendingAction);
  assert.deepEqual(dusk.sent.map(({ fnName }) => fnName), ["claim_pending"]);
  const [entry] = storedActivity();
  assert.deepEqual([entry.pendingAction, entry.pendingHash], ["claim", "cd".repeat(32)]);
});

test("a claim of a withdrawal another account proved isn't built for this one, and says which can", async (t) => {
  const request = t.mock.fn(async () => assert.fail("built for an account that can't claim it"));
  const proved = { ...WITHDRAWAL, proofAccount: OTHER, proofSubmitter: proofSubmitterFor(OTHER), proveHash: "ef".repeat(32), stage: "ready_to_finalize" };
  const page = await openPage(t, `#/transfer/${proved.hash}`, [proved], { clock: true, network: { ...services, withdrawals: { request } } });
  await page.root.press({ action: "withdrawal-finalize", id: proved.id });
  assert.equal(request.mock.callCount(), 0);
  assert.match(page.slots.sheet.innerHTML, /Only that account can claim/u);
  assert.doesNotMatch(page.slots.sheet.innerHTML, /data-action="confirm"(?![^>]*disabled)/u);
});
