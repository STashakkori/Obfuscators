/*
  Favicon Mutator - Dynamically mutates the page's favicon by adding subtle pixel noise to red/blue channels.
  Periodically updates the favicon every 15 seconds without leaking memory or breaking MIME type logic.
  
  Useful to break timing assumptions and make detection logic unreliable such as caching or canvas fingerprints.
  
  Include it, then deploy it like this: FaviconMutator.run();
  When you're done, stop it like this: FaviconMutator.stop();
  
  $t@$h, QVlx Labs
*/
const FaviconMutator = (() => {
  const MUTATE_INTERVAL_MS = 15000; // Mutation frequency (ms)
  let lastBlobURL = null; // Tracks last favicon Blob URL for cleanup
  let intervalHandle = null; // Tracks the setInterval loop for stop()
  let canvas = null; // Holds mutated canvas across cycles

  // Ensure <link rel="icon"> exists and is valid. Infers MIME type from extension
  const ensureInitialFavicon = () => {
    let link = document.querySelector("link[rel='icon']");
    if (!link) {
      const declared = [...document.head.querySelectorAll("link")]
        .find(e => e.rel.includes("icon"));
      const href = declared?.href || "/favicon.png";
      const ext = href.split('.').pop().split('?')[0].toLowerCase();
      const fallback = `/favicon.${ext}`;
      const mimeMap = {
        png: "image/png",
        ico: "image/x-icon",
        svg: "image/svg+xml"
      };

      link = document.createElement("link");
      link.rel = "icon";
      link.href = fallback;
      link.type = mimeMap[ext] || "image/png";
      document.head.appendChild(link);
    }
  };

  // Return candidate favicon URLs with fallback
  const getFaviconCandidates = () => {
    const linkEl = document.querySelector("link[rel='icon']");
    const base = linkEl?.getAttribute("href") || "/favicon.png";
    const ext = base.split('.').pop().split('?')[0].toLowerCase();
    return [base, `/favicon.${ext}`];
  };

  // Fetch favicon from given URL, ensure it's a valid image Blob
  const fetchImage = async (url) => {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) { throw new Error(`HTTP ${res.status}`); }
      const blob = await res.blob();
      if (!blob.type.startsWith("image")) { throw new Error("Not an image"); }

      return await new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = URL.createObjectURL(blob);
      });
    } catch (e) {
      console.warn("Favicon format not found or invalid:", url);
      return null;
    }
  };

  // Mutate an image by applying ±1 red/blue noise to every pixel
  const mutateImage = (img) => {
    if (!img.width || !img.height) { return null; }
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = imgData.data;

    for (let i = 0; i < d.length; i += 4) { // Careful mutation not to corrupt
      const rNoise = (Math.random() < 0.5 ? -1 : 1);
      const bNoise = (Math.random() < 0.5 ? -1 : 1);
      d[i] = Math.min(255, Math.max(0, d[i] + rNoise));
      d[i + 2] = Math.min(255, Math.max(0, d[i + 2] + bNoise));
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas;
  };

  // Replace favicon with canvas data as a new Blob URL, with safety guards
  const updateFavicon = (canvas) => {
    if (!canvas || !canvas.width || !canvas.height) { return; }

    canvas.toBlob(blob => {
      if (!blob) { return; }

      const newBlobURL = URL.createObjectURL(blob);
      if (lastBlobURL) { URL.revokeObjectURL(lastBlobURL); }
      lastBlobURL = newBlobURL;

      document.querySelectorAll("link[rel*='icon']").forEach(e => e.remove());

      const link = document.createElement("link"); // Remove any previous <link rel="icon">
      link.rel = "icon";
      link.type = "image/png";
      link.href = newBlobURL;
      document.head.appendChild(link);

      // Ensure <link rel="mask-icon"> is present and harmless (blocks browser override)
      let mask = document.querySelector('link[rel="mask-icon"]');
      if (!mask) {
        mask = document.createElement("link");
        mask.rel = "mask-icon";
        document.head.appendChild(mask);
      }
      mask.href = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>";

      // Ensure <meta name="theme-color"> is set and not duplicated
      let theme = document.querySelector('meta[name="theme-color"]');
      if (!theme) {
        theme = document.createElement("meta");
        theme.setAttribute("name", "theme-color");
        document.head.appendChild(theme);
      }
      theme.setAttribute("content", "#000000");
      
      console.log("Favicon updated:", link.href);
    }, "image/png");
  };

  // Start favicon mutation loop
  const run = async () => {
    if (intervalHandle) { return; }
    ensureInitialFavicon();

    const candidates = getFaviconCandidates();
    let baseImg = null;

    for (const url of candidates) {
      baseImg = await fetchImage(url);
      if (baseImg) { break; }
    }

    if (!baseImg) { console.warn("No favicon image could be loaded."); return; }
    canvas = mutateImage(baseImg);
    updateFavicon(canvas);

    // Begin mutation cycle every MUTATE_INTERVAL_MS
    intervalHandle = setInterval(() => {
      if (document.visibilityState !== "visible") { return; }
      canvas = mutateImage(canvas);
      updateFavicon(canvas);
    }, MUTATE_INTERVAL_MS);
  };
  
  // Stop favicon mutation and clean up memory
  const stop = () => {
    if (intervalHandle) {
      clearInterval(intervalHandle);
      intervalHandle = null;
    }
    if (lastBlobURL) {
      URL.revokeObjectURL(lastBlobURL);
      lastBlobURL = null;
    }
    console.log("Favicon mutation stopped.");
  };

  return { run, stop }; // Public API
})();
