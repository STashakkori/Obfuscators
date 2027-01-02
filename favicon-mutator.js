/*
  Favicon Mutator - keeps the page's favicon visually the same while changing its exact pixels
  (and so its bytes) every cycle.

  Every cycle it starts again from the ORIGINAL icon and adds fresh ±1 noise to the red and
  blue values of visible pixels, so the icon never drifts: no channel ever differs from the
  original by more than 1 of 255. Green and transparency are never changed.

  What it changes: the bytes of the tab icon this page shows. What it does not change: the
  favicon file your server sends, the browser's favicon cache, or any canvas that other
  scripts draw themselves, so it does not by itself defeat canvas fingerprinting.

  Use:
    await FaviconMutator.run();                 // resolves true once running, false if no icon
    await FaviconMutator.run({ intervalMs: 5000, verbose: true });
    FaviconMutator.stop();                      // stops and puts the original icon back
    FaviconMutator.isRunning();

  It only replaces links whose rel includes the word "icon" (so "icon" and "shortcut icon"),
  never apple-touch-icon, mask-icon or theme-color. It pauses while faviconStorage is holding
  data in the tab icon, so the two never fight over it.

  $t@$h, QVLx Labs
*/
const FaviconMutator = (() => {
  const DEFAULT_INTERVAL_MS = 15000;
  const FALLBACK_SIZE = 64;            // for SVG icons with no size of their own

  let generation = 0;                  // bumped by stop(); a run() still starting checks it
  let intervalHandle = null;
  let starting = null;                 // Promise of a run() in progress
  let original = null;                 // { width, height, pixels }
  let ourLink = null;                  // the <link> this script manages
  let ourUrl = null;
  let oldUrl = null;                   // previous image, released one cycle later
  let removedLinks = [];               // page icon links taken out, put back by stop()
  let verbose = false;

  const log = (...a) => { if (verbose) console.log("[FaviconMutator]", ...a); };

  // Links whose rel contains the token "icon": "icon", "shortcut icon". Not apple-touch-icon.
  const pageIconLinks = () => [...document.querySelectorAll("link[rel~='icon' i]")]
    .filter(l => l !== ourLink && !l.hasAttribute("data-favicon-storage"));

  const storageActive = () => !!document.querySelector("link[data-favicon-storage]");

  // Load through <img>: handles PNG, ICO, GIF, JPEG and SVG whatever MIME type the server sends.
  const loadImage = (href) => new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = href;
  });

  const readOriginal = async () => {
    const hrefs = pageIconLinks().map(l => l.href).filter(Boolean);
    hrefs.push(new URL("/favicon.ico", location.href).href);
    for (const href of hrefs) {
      const img = await loadImage(href);
      if (!img) continue;
      const width = img.naturalWidth || FALLBACK_SIZE;
      const height = img.naturalHeight || FALLBACK_SIZE;
      try {
        const ctx = Object.assign(document.createElement("canvas"), { width, height })
          .getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, width, height);
        return { width, height, pixels: ctx.getImageData(0, 0, width, height).data };
      } catch {
        log("Cannot read", href, "(cross-origin without CORS?)");
      }
    }
    return null;
  };

  const random = (n) => {
    const out = new Uint8Array(n);
    if (window.crypto?.getRandomValues) {
      for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, i + 65536));
    } else {
      for (let i = 0; i < n; i++) out[i] = Math.random() * 256;
    }
    return out;
  };

  // A fresh noisy copy of the ORIGINAL icon, so changes never pile up.
  const makeBlob = () => {
    const { width, height, pixels } = original;
    const px = new Uint8ClampedArray(pixels);
    const noise = random(width * height);
    for (let p = 0, i = 0; i < px.length; p++, i += 4) {
      if (px[i + 3] === 0) continue;                 // invisible pixel: nothing to change
      px[i] += noise[p] & 1 ? 1 : -1;                // red  ±1 (clamped)
      px[i + 2] += noise[p] & 2 ? 1 : -1;            // blue ±1 (clamped)
    }
    const canvas = Object.assign(document.createElement("canvas"), { width, height });
    canvas.getContext("2d").putImageData(new ImageData(px, width, height), 0, 0);
    return new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  };

  const cycle = async (gen) => {
    if (gen !== generation || document.visibilityState === "hidden" || storageActive()) return;
    const blob = await makeBlob();
    if (!blob || gen !== generation || storageActive()) return;
    const url = URL.createObjectURL(blob);
    if (!ourLink || !ourLink.isConnected) {
      for (const l of pageIconLinks()) { removedLinks.push({ el: l, parent: l.parentNode, next: l.nextSibling }); l.remove(); }
      ourLink = document.createElement("link");
      ourLink.rel = "icon";
      ourLink.type = "image/png";
      ourLink.setAttribute("data-favicon-mutator", "");
      document.head.appendChild(ourLink);
    }
    ourLink.href = url;
    // Release the image from two cycles ago: the browser may still be loading the last one.
    if (oldUrl) URL.revokeObjectURL(oldUrl);
    oldUrl = ourUrl;
    ourUrl = url;
    log("Favicon updated");
  };

  const run = (options = {}) => {
    if (intervalHandle) return Promise.resolve(true);
    if (starting) return starting;
    verbose = !!options.verbose;
    const intervalMs = Math.max(1000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS);
    const gen = generation;
    starting = (async () => {
      try {
        original ??= await readOriginal();
        if (gen !== generation) return false;            // stop() was called meanwhile
        if (!original) { console.warn("[FaviconMutator] No favicon could be loaded."); return false; }
        await cycle(gen);
        if (gen !== generation) return false;
        intervalHandle = setInterval(() => cycle(gen), intervalMs);
        return true;
      } finally {
        starting = null;
      }
    })();
    return starting;
  };

  const stop = () => {
    generation++;
    if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
    if (ourLink) { ourLink.remove(); ourLink = null; }
    for (const { el, parent, next } of removedLinks.reverse()) {
      (parent?.isConnected ? parent : document.head).insertBefore(el, next?.parentNode === parent ? next : null);
    }
    removedLinks = [];
    const urls = [ourUrl, oldUrl];
    ourUrl = oldUrl = null;
    setTimeout(() => urls.forEach(u => u && URL.revokeObjectURL(u)), 1000);
    log("Stopped; original favicon restored.");
  };

  return Object.freeze({ run, stop, isRunning: () => !!intervalHandle });
})();
