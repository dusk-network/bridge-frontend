import assert from "node:assert/strict";
import test from "node:test";

import { createMotion, foldSections } from "./motion.js";

function styles(t, base = ".2s") {
  const values = { "--motion-base": base, "--motion-fast": "120ms", "--motion-turn": "300ms", "--motion-ease-size": "ease" };
  globalThis.getComputedStyle = () => ({ getPropertyValue: (key) => values[key] ?? "", opacity: "1" });
  t.after(() => delete globalThis.getComputedStyle);
}

function element(...names) {
  const animations = names.map((animationName) => ({ animationName, currentTime: 0, playState: "running" }));
  return { classList: new Set(), getAnimations: () => animations };
}

/** Replace the card on each draw, with the clock held at the given millisecond. */
function card(t) {
  styles(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let nodes = {};
  const motion = createMotion({ querySelector: (selector) => nodes[selector] });

  function draw(at, { tab = "#/", height = 400, step } = {}) {
    now = at;
    motion.drawing();
    const swap = element("resize", "tab-on", "tab-off", "fade-in", "spin");
    const size = new Map();
    const box = { ...element(), style: { setProperty: size.set.bind(size) }, getBoundingClientRect: () => ({ width: 472, height }) };
    const button = { dataset: { side: "from" } };
    const menu = { ...element("leave"), addEventListener() {}, remove() {} };
    const attached = [];
    const picker = {
      ...element("enter"),
      append: (part) => attached.push(part),
      querySelector: (selector) => selector === ":scope > [data-side]" ? button : step === "network" ? {} : null,
      querySelectorAll: () => [menu],
    };
    nodes = tab ? {
      '.tab[aria-current="page"]': { getAttribute: () => tab },
      ".swap": swap,
      ".bcard": box,
      ".flip:not(:disabled)": element("turn"),
      '.netsel > [data-side="from"]': { parentElement: picker },
      ".netsel > .netmenu:not(.closing)": step ? { parentElement: picker } : null,
    } : {};
    motion.drawn();
    return { attached, box, flip: nodes[".flip:not(:disabled)"], menu, picker, size, swap };
  }
  draw(0);
  return { draw, turn: motion.turn };
}

test("a poll remeasures the new tab and resumes its animations without seeking a loading spinner", (t) => {
  const { draw } = card(t);
  const tab = "#/transfers";
  const first = draw(10, { tab, height: 600 });
  assert.ok(first.box.classList.has("resizing"));
  assert.equal(first.size.get("--height"), "600px");
  const poll = draw(90, { tab, height: 650 });
  assert.equal(poll.size.get("--was-height"), "400px");
  assert.equal(poll.size.get("--height"), "650px");
  for (const { animationName, currentTime } of poll.swap.getAnimations()) {
    assert.equal(currentTime, animationName === "spin" ? 0 : 80, animationName);
  }
  const done = draw(210, { tab, height: 650 });
  assert.ok(!done.swap.classList.has("tab-moved"));
  assert.ok(!done.box.classList.has("resizing"));
});

test("picker steps replace opening and a poll only reattaches the inert menu during its exit", (t) => {
  const { draw } = card(t);
  assert.ok(draw(10, { step: "asset" }).picker.classList.has("opening"));
  const next = draw(40, { step: "network" });
  assert.deepEqual([...next.picker.classList], ["step-on"]);
  const poll = draw(90, { step: "network" });
  assert.equal(poll.picker.getAnimations()[0].currentTime, 50);
  assert.ok(!draw(240, { step: "network" }).picker.classList.has("step-on"));
  const back = draw(250, { step: "asset" });
  assert.ok(back.picker.classList.has("step-back"));
  assert.equal(draw(260).attached[0], back.menu);
  assert.ok(back.menu.inert && back.menu.classList.has("closing"));
  assert.equal(draw(320).attached[0], back.menu);
  assert.equal(back.menu.getAnimations()[0].currentTime, 60);
  assert.deepEqual(draw(380).attached, []);
});

test("a swap keeps turning after the tab settles", (t) => {
  const { draw, turn } = card(t);
  draw(10, { tab: "#/transfers" });
  draw(20);
  turn();
  const poll = draw(270);
  assert.ok(!poll.swap.classList.has("tab-moved"));
  assert.equal(poll.flip.getAnimations()[0].currentTime, 250);
  assert.ok(!draw(320).flip.classList.has("turned"));
});

test("leaving the card drops the tab change and picker even on an immediate return", (t) => {
  const { draw } = card(t);
  draw(10, { tab: "#/transfers" });
  draw(20, { step: "asset" });
  draw(30);
  draw(40, { tab: "" });
  const back = draw(50);
  assert.ok(!back.swap.classList.has("tab-moved"));
  assert.deepEqual(back.attached, []);

  draw(60, { step: "asset" });
  draw(70, { tab: "" });
  assert.deepEqual(draw(80).attached, []);
});

/** A browser without interpolate-size leaves the fold to the click handler. */
function section(t, base) {
  styles(t, base);
  globalThis.CSS = { supports: () => false };
  t.after(() => delete globalThis.CSS);
  const animations = [];
  function animate(frames, timing) {
    const { promise, resolve } = Promise.withResolvers();
    const animation = { frames, timing, finished: promise, finish: resolve, cancel: t.mock.fn() };
    animations.push(animation);
    return animation;
  }
  const classes = new Set();
  const summary = { closest: (selector) => selector === "summary" ? summary : null };
  const details = {
    animate,
    children: [summary, { animate }],
    isConnected: true,
    localName: "details",
    open: false,
    classList: {
      add: (name) => classes.add(name),
      contains: (name) => classes.has(name),
      remove: (name) => classes.delete(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    getBoundingClientRect: () => ({ height: details.open ? 100 : 20 }),
  };
  summary.parentElement = details;
  let click;
  foldSections({ addEventListener: (_, listener) => { click = listener; } });
  const preventDefault = t.mock.fn();
  return { animations, classes, details, press: () => click({ target: summary, preventDefault }), preventDefault };
}

test("a section opens immediately, reverses on a second press and clears the finished fold", async (t) => {
  const { animations, classes, details, press } = section(t);
  press();
  assert.ok(details.open && classes.has("folding"));
  assert.deepEqual(animations[0].frames.blockSize, ["20px", "100px"]);
  assert.equal(animations[0].timing.duration, 200);
  assert.deepEqual(animations[1].frames.opacity, [0, 1]);
  press();
  assert.ok(!details.open && classes.has("folding"));
  assert.deepEqual(animations[2].frames.blockSize, ["100px", "20px"]);
  animations[2].finish();
  await animations[2].finished;
  assert.ok(!classes.has("folding"));
  for (const animation of animations) assert.equal(animation.cancel.mock.callCount(), 1);
});

test("a missing or invalid duration leaves the section to the browser", (t) => {
  for (const base of ["", "invalid", "0ms", "-1s", "Infinity"]) {
    const { animations, classes, press, preventDefault } = section(t, base);
    press();
    assert.equal(preventDefault.mock.callCount(), 0);
    assert.ok(!classes.has("folding"));
    assert.equal(animations.length, 0);
  }
});
