"""Tests favicon-mutator.js in headless Chrome, with a fake clock to simulate hours of running.

Usage:  pip install playwright   (then: playwright install chromium, or set CHROME to a Chrome path)
        python tests/test_favicon_mutator.py
Optional: set FAVICON_STORAGE to the path of favicon-storage.js to also test the two together.
"""
import functools, http.server, os, socketserver, struct, sys, tempfile, threading, zlib, shutil
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHROME = os.environ.get("CHROME")
STORAGE = os.environ.get("FAVICON_STORAGE")


def png(w, h, rgba):
    raw = b"".join(b"\x00" + bytes(rgba) * w for _ in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def main():
    site = tempfile.mkdtemp()
    shutil.copy(os.path.join(ROOT, "favicon-mutator.js"), site)
    if STORAGE:
        shutil.copy(STORAGE, os.path.join(site, "favicon-storage.js"))
    open(os.path.join(site, "opaque.png"), "wb").write(png(32, 32, (100, 150, 200, 255)))
    open(os.path.join(site, "semi.png"), "wb").write(png(32, 32, (100, 150, 200, 128)))
    # .ico served with a generic type, as some servers do
    open(os.path.join(site, "generic.ico"), "wb").write(png(16, 16, (10, 20, 30, 255)))

    class Handler(http.server.SimpleHTTPRequestHandler):
        extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".ico": "application/octet-stream"}
        def log_message(self, *a):
            pass
    httpd = socketserver.TCPServer(("127.0.0.1", 0), functools.partial(Handler, directory=site))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"

    failures = 0
    def result(name, ok, detail=""):
        nonlocal failures
        print(("PASS " if ok else "FAIL ") + name + ("" if ok or detail == "" else f" — {detail}"))
        failures += not ok

    HEAD = ("<link rel='icon' href='/opaque.png'><link rel='apple-touch-icon' href='/opaque.png'>"
            "<meta name='theme-color' content='#ff0000'><link rel='mask-icon' href='/opaque.png'>")
    DIFF = """async () => {
      const load = async h => { const i = new Image(); i.src = h; await i.decode();
        const c = Object.assign(document.createElement('canvas'), {width: i.width, height: i.height});
        const x = c.getContext('2d'); x.drawImage(i, 0, 0); return x.getImageData(0, 0, c.width, c.height).data; };
      const a = await load('/opaque.png');
      const b = await load(document.querySelector("link[data-favicon-mutator]").href);
      const m = [0, 0, 0, 0];
      for (let i = 0; i < a.length; i++) m[i % 4] = Math.max(m[i % 4], Math.abs(a[i] - b[i]));
      return m; }"""

    with sync_playwright() as p:
        kw = {"executable_path": CHROME} if CHROME else {}
        browser = p.chromium.launch(args=["--no-sandbox"], **kw)

        def open_page(head, extra=""):
            ctx = browser.new_context()
            page = ctx.new_page()
            page.clock.install()
            logs, errors = [], []
            page.on("console", lambda m: logs.append(m.text) if m.type in ("log", "info", "warning") else None)
            page.on("pageerror", lambda e: errors.append(str(e)))
            body = f"<head>{head}<script src='/favicon-mutator.js'></script>{extra}</head>"
            page.route(base + "/t.html", lambda r: r.fulfill(content_type="text/html", body=body))
            page.goto(base + "/t.html")
            return ctx, page, logs, errors

        def advance(page, ms, step=15000):
            for _ in range(ms // step):
                page.clock.run_for(step)
            page.wait_for_timeout(300)

        # 1. No drift, even after a simulated day
        ctx, page, logs, errors = open_page(HEAD)
        result("run() resolves true", page.evaluate("FaviconMutator.run()") is True)
        page.wait_for_timeout(300)
        first = page.evaluate(DIFF)
        result("icon really changes (red/blue by 1, green and alpha never)",
               first[0] == 1 and first[2] == 1 and first[1] == 0 and first[3] == 0, first)
        h1 = page.evaluate("document.querySelector('link[data-favicon-mutator]').href")
        advance(page, 15000)
        h2 = page.evaluate("document.querySelector('link[data-favicon-mutator]').href")
        result("a new icon every cycle", h1 != h2)
        advance(page, 24 * 3600 * 1000)
        day = page.evaluate(DIFF)
        result("after a simulated day, no channel is more than 1 away from the original",
               max(day) <= 1 and day[1] == 0 and day[3] == 0, day)

        # 2. Leaves the rest of the page alone
        other = page.evaluate("""() => ({
          touch: !!document.querySelector("link[rel='apple-touch-icon']"),
          theme: document.querySelector('meta[name=theme-color]').content,
          mask: document.querySelector("link[rel='mask-icon']").getAttribute('href'),
          icons: document.querySelectorAll("link[rel~='icon' i]").length })""")
        result("apple-touch-icon, mask-icon and theme-color untouched, one tab icon",
               other == {"touch": True, "theme": "#ff0000", "mask": "/opaque.png", "icons": 1}, other)
        result("quiet by default (no console output)", not logs, logs[:2])

        # Normal pace (the fake day above runs thousands of cycles in seconds, faster than Chrome loads images)
        ctx2, page2, _, _ = open_page(HEAD)
        failed = []
        page2.on("requestfailed", lambda r: failed.append(r.url))
        page2.evaluate("FaviconMutator.run()")
        for _ in range(10):
            page2.clock.run_for(15000)
            page2.wait_for_timeout(250)
        page2.evaluate("FaviconMutator.stop()")
        page2.wait_for_timeout(1500)
        result("no icon image fails to load over 10 cycles and stop()", not failed, failed[:2])
        ctx2.close()

        # 3. stop() restores the original and really stops
        page.evaluate("FaviconMutator.stop()")
        restored = page.evaluate("""async () => {
          const l = [...document.querySelectorAll("link[rel~='icon' i]")];
          if (l.length !== 1 || l[0].getAttribute('href') !== '/opaque.png') return l.map(x => x.href);
          const i = new Image(); i.src = l[0].href; await i.decode(); return true; }""")
        result("stop() puts the original icon back, and it loads", restored is True, restored)
        page.evaluate("window.n = 0; const o = URL.createObjectURL; URL.createObjectURL = (...a) => (n++, o(...a)); 0")
        advance(page, 60000)
        result("no updates after stop()", page.evaluate("n") == 0 and not page.evaluate("FaviconMutator.isRunning()"))
        result("no page errors", not errors, errors[:2])
        ctx.close()

        # 4. stop() while still starting, and double run()
        ctx, page, _, _ = open_page(HEAD)
        page.evaluate("window.n = 0; const o = URL.createObjectURL; URL.createObjectURL = (...a) => (n++, o(...a)); 0")
        got = page.evaluate("(async () => { const p = FaviconMutator.run(); FaviconMutator.stop(); return await p; })()")
        advance(page, 60000)
        result("stop() during start: run() resolves false and nothing runs",
               got is False and page.evaluate("n") == 0, f"run={got}, updates={page.evaluate('n')}")
        page.evaluate("Promise.all([FaviconMutator.run(), FaviconMutator.run()])")
        page.wait_for_timeout(300)
        page.evaluate("n = 0")
        advance(page, 15000 * 4)
        result("run() twice gives one loop (4 updates in 4 cycles)", page.evaluate("n") == 4, page.evaluate("n"))
        ctx.close()

        # 5. Other icon setups
        for name, head in [("'shortcut icon' link", "<link rel='shortcut icon' href='/semi.png'>"),
                           ("semi-transparent icon", "<link rel='icon' href='/semi.png'>"),
                           (".ico served as application/octet-stream", "<link rel='icon' href='/generic.ico'>"),
                           ("SVG icon with no size", "<link rel='icon' href=\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8'%3E%3Crect width='8' height='8' fill='red'/%3E%3C/svg%3E\">")]:
            ctx, page, _, errors = open_page(head)
            ok = page.evaluate("FaviconMutator.run()") is True
            advance(page, 3600 * 1000)
            ok = ok and page.evaluate("!!document.querySelector('link[data-favicon-mutator]')") and not errors
            result(f"works with a {name}", ok, errors[:1])
            ctx.close()
        ctx, page, _, errors = open_page("")
        result("no icon at all: run() resolves false without an error",
               page.evaluate("FaviconMutator.run()") is False and not errors, errors[:1])
        ctx.close()

        # 6. Hidden tab: no work
        ctx, page, _, _ = open_page(HEAD)
        page.evaluate("FaviconMutator.run()")
        page.wait_for_timeout(300)
        page.evaluate("""Object.defineProperty(document, 'visibilityState', {get: () => 'hidden'});
          window.n = 0; const o = URL.createObjectURL; URL.createObjectURL = (...a) => (n++, o(...a)); 0""")
        advance(page, 60000)
        result("pauses while the tab is hidden", page.evaluate("n") == 0)
        ctx.close()

        # 7. Together with faviconStorage
        if STORAGE:
            ctx, page, _, errors = open_page(HEAD, "<script src='/favicon-storage.js'></script>")
            js = """(async () => {
              await FaviconMutator.run();
              await faviconStorage.setItem('k', 'kept');
              const storageIcon = document.querySelector('link[data-favicon-storage]');
              window.storageIcon = storageIcon;
              return !!storageIcon; })()"""
            ok = page.evaluate(js)
            advance(page, 15000 * 8)
            ok2 = page.evaluate("""(async () => {
              const icons = [...document.querySelectorAll("link[rel~='icon' i]")];
              return icons.length === 1 && icons[0] === window.storageIcon
                     && (await faviconStorage.getItem('k')) === 'kept'; })()""")
            page.evaluate("faviconStorage.clear()")
            page.wait_for_timeout(300)
            advance(page, 15000 * 2)
            ok3 = page.evaluate("""(() => { const icons = [...document.querySelectorAll("link[rel~='icon' i]")];
              return icons.length === 1 && icons[0].hasAttribute('data-favicon-mutator'); })()""")
            result("with faviconStorage: pauses, data kept, one icon, resumes after clear()",
                   ok and ok2 and ok3 and not errors, f"{ok} {ok2} {ok3} {errors[:1]}")
            ctx.close()
        else:
            print("SKIP with faviconStorage (set FAVICON_STORAGE to run it)")

        browser.close()
    httpd.shutdown()
    shutil.rmtree(site)
    print(f"\n{'All tests passed' if not failures else str(failures) + ' failed'}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
