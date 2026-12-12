// The card's motion (style.css) for what someone does on it: moving between
// Bridge and Activity, the asset picker opening, changing step and closing,
// and Swap's arrow turning. The card is drawn anew for every balance, quote
// and transfer's progress: a draw that changes none of those starts nothing,
// and what plays carries on through it from where it was. Nothing waits for
// a motion: each plays on what's already drawn.

const clock = () => globalThis.performance?.now() ?? Date.now();

/** Read "200ms" or ".2s" from the stylesheet. An unset or invalid duration means no motion. */
function ms(time) {
  const match = /^(\d*\.?\d+)(ms|s)$/.exec(time.trim());
  if (!match) return 0;
  const duration = Number(match[1]) * (match[2] === "s" ? 1000 : 1);
  return Number.isFinite(duration) ? duration : 0;
}

/** The card's tab and size, and its open picker's side, step and parts, as drawn in `main`. A closing picker isn't one. */
function shown(main) {
  const picker = main.querySelector(".netsel > .netmenu:not(.closing)")?.parentElement;
  return {
    parts: picker ? [...picker.querySelectorAll(":scope > :is(.netscrim, .netmenu):not(.closing)")] : [],
    side: picker?.querySelector(":scope > [data-side]")?.dataset.side ?? "",
    step: picker?.querySelector('[data-action="pick-net"]') ? "network" : "asset",
    tab: main.querySelector('.tab[aria-current="page"]')?.getAttribute("href") ?? "",
    size: main.querySelector(".bcard")?.getBoundingClientRect(),
  };
}

/** Marks `element` for its motion, `played` ms along: as far as it got before the card was drawn again. */
function mark(element, name, played, ...keyframes) {
  if (!element) return;
  element.classList.add(name);
  if (!played) return;
  // A tab can contain a loading spinner or a picker with its own start time.
  for (const animation of element.getAnimations?.({ subtree: true }) ?? []) {
    if (keyframes.includes(animation.animationName)) animation.currentTime = played;
  }
}

/** @param {Element} main what the card is drawn into */
export function createMotion(main) {
  // One motion of each kind at a time, the newest played last, so it wins where they meet.
  const playing = new Map();
  let before = shown(main);
  const pickerOf = (side) => main.querySelector(`.netsel > [data-side="${side}"]`)?.parentElement;

  function start(kind, now, property, play) {
    const duration = ms(getComputedStyle(main).getPropertyValue(property));
    playing.delete(kind);
    playing.set(kind, { at: now, duration, play });
  }

  /**
   * The other tab: the card goes from the size it had to the one it takes
   * now, measured on each draw, so it follows what's drawn in it on the way;
   * and what's under the tabs fades in.
   */
  function moveTab(from, now) {
    start("tab", now, "--motion-base", (played) => {
      const card = main.querySelector(".bcard");
      const to = card?.getBoundingClientRect();
      // Either tab can be as wide as the other (always, on a phone), or as tall.
      if (from && to && (Math.abs(from.width - to.width) >= 1 || Math.abs(from.height - to.height) >= 1)) {
        const size = { "--height": to.height, "--was-height": from.height, "--was-width": from.width, "--width": to.width };
        for (const [name, px] of Object.entries(size)) card.style.setProperty(name, `${px}px`);
        card.classList.add("resizing");
      }
      mark(main.querySelector(".swap"), "tab-moved", played, "tab-on", "tab-off", "fade-in", "resize");
    });
  }

  /** The picker as it was stays where it was, inert, until it has faded. */
  function close({ parts, side }, now) {
    for (const part of parts) {
      part.inert = true;
      part.addEventListener("animationend", (event) => event.target === part && part.remove());
    }
    start("picker", now, "--motion-fast", (played) => {
      const into = pickerOf(side);
      for (const part of into ? parts : []) {
        into.append(part);
        mark(part, "closing", played, "leave");
        // Gone at once where it doesn't fade (a computer's scrim), or has faded already.
        if (!part.getAnimations?.().some((animation) => animation.playState === "running")) part.remove();
      }
    });
  }

  return {
    /** Before `main` is drawn anew: what it shows now. */
    drawing() {
      before = shown(main);
    },
    /** Once `main` is drawn anew: what changed starts, and what plays carries on. */
    drawn() {
      const now = clock();
      const after = shown(main);
      if (!after.tab) {
        playing.clear();
        before = after;
        return;
      }
      if (before.tab && before.tab !== after.tab) moveTab(before.size, now);
      if (after.side && (after.side !== before.side || after.step !== before.step)) {
        const name = after.side !== before.side ? "opening" : after.step === "network" ? "step-on" : "step-back";
        start("picker", now, "--motion-base", (played) => mark(pickerOf(after.side), name, played, "enter"));
      } else if (before.side && !after.side) close(before, now);
      before = after;
      for (const [kind, { at, duration, play }] of playing)
        if (now - at < duration) play(now - at);
        else playing.delete(kind);
    },
    /** Swap's arrow turns once, for a swap made, on the card just drawn. */
    turn() {
      const play = (played) => mark(main.querySelector(".flip:not(:disabled)"), "turned", played, "turn");
      start("turn", clock(), "--motion-turn", play);
      play(0);
    },
  };
}

/**
 * A section (<details>) opens and closes smoothly where the stylesheet can't
 * do it on its own: without interpolate-size (Firefox, Safari), which also
 * don't animate a section's content. The section itself goes from one
 * height to the other, measured, its content fading, as the stylesheet
 * times it. Each press opens or closes it at once, as the page knows it; only
 * how it looks follows. With reduced motion, it opens and closes at once.
 */
export function foldSections(root) {
  if (!globalThis.CSS?.supports || CSS.supports("interpolate-size", "allow-keywords")) return;
  const still = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  const folds = new WeakMap();
  root.addEventListener("click", (event) => {
    const summary = event.target.closest?.("summary");
    const details = summary?.parentElement;
    if (event.defaultPrevented || still?.matches || details?.localName !== "details" || !details.isConnected || event.target.closest("a, button")) return;
    const css = getComputedStyle(details);
    const duration = ms(css.getPropertyValue("--motion-base"));
    if (!duration) return;
    const timing = { duration, easing: css.getPropertyValue("--motion-ease-size").trim() || "ease", fill: "forwards" };
    event.preventDefault();
    const opening = !details.open;
    const parts = [...details.children].filter((part) => part !== summary);
    // From where it is, also part way through a fold. Closed, its content shows nothing.
    const from = details.getBoundingClientRect().height;
    const showing = details.open || details.classList.contains("folding");
    const shown = parts.map((part) => (showing ? getComputedStyle(part).opacity : 0));
    for (const animation of folds.get(details) ?? []) animation.cancel();
    // The height it goes to: open, its content shown (.folding); closed, without it.
    details.classList.toggle("folding", opening);
    details.open = opening;
    const to = details.getBoundingClientRect().height;
    details.classList.add("folding");
    const fold = details.animate({ blockSize: [`${from}px`, `${to}px`] }, timing);
    const fades = parts.map((part, at) => part.animate({ opacity: [shown[at], opening ? 1 : 0] }, timing));
    folds.set(details, [fold, ...fades]);
    fold.finished.then(
      () => {
        details.classList.remove("folding");
        for (const animation of [fold, ...fades]) animation.cancel();
      },
      () => {},
    );
  });
}
