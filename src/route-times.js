// How long a route takes on this network: the one answer every page shows.
// Each time comes from the most direct source there is, on this network
// only, and where none is known there is no time, never another network's:
// - a DuskEVM withdrawal: the Portal's proof maturity and dispute game
//   finality delays, and how often DuskEVM's outputs reach Dusk (chain);
// - a DuskEVM deposit: how far DuskEVM's view of Dusk trails Dusk (chain);
// - any route but a withdrawal, without that: what this browser's recent
//   transfers on the route took, or else the network's configured value.
// Times are written as every Dusk app writes an estimate (aboutTime).

import { aboutTime } from "@dusk-network/primitives";

/** Dusk makes a block every 10 seconds: a deposit waits for one. */
const DUSK_BLOCK_SECONDS = 10;
const RECENT_MS = 30 * 86_400_000;
const RECENT_COUNT = 5;

/**
 * What this browser's recent completed transfers on `route` took, sent to
 * arrived: the median of the last five of the past 30 days, or null with
 * fewer than two. A Hyperlane transfer to Dusk took until its delivery,
 * however long a claim of it waited after: one whose delivery wasn't seen
 * says nothing.
 */
export function measuredSeconds(route, transfers = [], now = Date.now()) {
  const delivery = route.mode === "hyperlane" && route.to.id === "dusk";
  const arrivedAt = (entry) => (delivery ? entry.deliveredAt : entry.destinationAt);
  const took = transfers
    .filter(
      (entry) =>
        entry.routeId === route.id &&
        entry.status === "completed" &&
        entry.sourceAt &&
        arrivedAt(entry) > entry.sourceAt &&
        now - entry.sourceAt < RECENT_MS,
    )
    .sort((a, b) => b.sourceAt - a.sourceAt)
    .slice(0, RECENT_COUNT)
    .map((entry) => (arrivedAt(entry) - entry.sourceAt) / 1_000)
    .sort((a, b) => a - b);
  return took.length < 2 ? null : took[Math.floor(took.length / 2)];
}

const configured = (value) => (value ? { seconds: value, source: "config" } : null);

/**
 * How long `route` usually takes on this network, or null when nothing says.
 * A withdrawal also gives its parts: `prove`, about when it can be proved
 * (one output after it's sent), `report`, when it's late to be provable (two
 * outputs), `maturity`, the Portal's wait from a proof to its claim, and
 * `wait`, the longer of that and the game's finality. Before there are two
 * games to tell how often outputs come (just after launch, or a switch of
 * game type), it has the waits without `prove` and `report`.
 *
 * @param {object} route
 * @param {object} cfg the deployment config
 * @param {object} [timing]
 * @param {{ deposit?: { lagSeconds: number }, withdrawal?: { finalitySeconds: number, maturitySeconds: number, outputSeconds: number | null } } | null} [timing.chain]
 *   what the chains said, as `createChainTimes` keeps it
 * @param {object[]} [timing.transfers] the transfers this browser knows
 * @param {number} [timing.now]
 * @returns {{ seconds: number, source: string, maturity?: number, prove?: number, report?: number, wait?: number } | null}
 */
export function routeTime(route, cfg, { chain = null, now = Date.now(), transfers = [] } = {}) {
  if (route.mode === "duskevm-withdrawal") {
    const read = chain?.withdrawal;
    if (!read?.maturitySeconds) return null;
    const wait = Math.max(read.maturitySeconds, read.finalitySeconds ?? 0);
    if (!read.outputSeconds) return { maturity: read.maturitySeconds, seconds: wait, source: "chain", wait };
    // An output covers DuskEVM up to about when its batch reached Dusk, and
    // the batcher posts at least as often as outputs come: a withdrawal
    // waits at most about two outputs to be reported.
    const report = 2 * read.outputSeconds;
    return { maturity: read.maturitySeconds, prove: read.outputSeconds, report, seconds: report + wait, source: "chain", wait };
  }
  if (route.mode === "duskevm-deposit" && chain?.deposit)
    return { seconds: chain.deposit.lagSeconds + DUSK_BLOCK_SECONDS, source: "chain" };
  const measured = measuredSeconds(route, transfers, now);
  // Hyperlane's routes arrive within a minute or about one: their times are
  // said to the 10 seconds under a minute (`inSeconds`).
  if (route.mode === "hyperlane") {
    const usual = measured ?? route.hyperlane?.routes[route.from.id === "dusk" ? "out" : "in"].typicalSeconds;
    return usual ? { inSeconds: true, seconds: usual, source: measured ? "measured" : "config" } : null;
  }
  if (measured) return { seconds: measured, source: "measured" };
  if (route.mode === "duskevm-deposit") return configured(cfg.duskEvm?.depositSeconds);
  if (route.mode === "migration") return configured(cfg.evmNetworks?.[route.from.id]?.migrationSeconds);
  return configured(cfg.service?.delaySeconds);
}

/**
 * The route's time as every page writes it, or "" when it isn't known: as
 * every Dusk app writes an estimate, or, for a time said in seconds, "~20 s"
 * under a minute.
 */
export function routeTimeText(time) {
  if (!time) return "";
  const tens = Math.max(10, Math.ceil(time.seconds / 10) * 10);
  return time.inSeconds && tens < 60 ? `~${tens} s` : aboutTime(time.seconds);
}

/** How long before its usual time a transfer is due, and how long after it it still is. */
const DUE_BEFORE_MS = 60_000;
const DUE_AFTER_MS = 5 * 60_000;

/**
 * Whether a transfer is due now, from its sending: from a minute before its
 * usual time (`time`) until five minutes after it. A withdrawal arrives when
 * it's claimed, so none is; nor is a transfer whose route has no usual time.
 */
export function arrivalDue(route, time, entry, now = Date.now()) {
  if (route.mode === "duskevm-withdrawal" || !time?.seconds) return false;
  const sent = entry?.sourceAt ?? Date.parse(entry?.createdAt ?? "");
  if (!sent) return false;
  const usual = sent + time.seconds * 1_000;
  return now >= usual - DUE_BEFORE_MS && now <= usual + DUE_AFTER_MS;
}

/**
 * When a transfer counts as late: twice its usual time, and at least a
 * quarter of an hour past it. A withdrawal is late only until it can be
 * proved. Null without a usual time: there's nothing to be late against.
 */
export function lateAfterSeconds(route, time) {
  const usual = route.mode === "duskevm-withdrawal" ? time?.report : time?.seconds;
  return usual ? Math.max(2 * usual, usual + 900) : null;
}
