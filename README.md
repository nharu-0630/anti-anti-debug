# Anti-Anti-Debug

A Chrome extension that neutralizes anti-debug tricks on sites you
enable: F12 / DevTools-shortcut / right-click blocking, `debugger`
traps, and console tampering.

[日本語 README](README.ja.md)

## Features

Protection is **off by default** and enabled per origin from the popup.
Each countermeasure can be toggled individually:

- **F12 / DevTools shortcuts / right-click** — a capture-phase listener
  registered before any page script stops protected key events
  (F12, Ctrl/Cmd+Shift+I/J/C/K, Ctrl/Cmd+U) and `contextmenu` from
  reaching page handlers, while keeping the browser's default action.
- **Text selection / copy** (off by default) — blocks
  `selectstart`/`copy`/`cut`/`dragstart` handlers and restores
  `user-select: text`.
- **Console tampering** — the native `console` is locked behind
  accessors that ignore overwrite attempts, `console.clear()` becomes
  a no-op, and `Object.defineProperty`/`freeze` attempts against the
  console are swallowed instead of throwing.
- **`debugger` traps** — `Function`, `AsyncFunction`,
  `GeneratorFunction`, indirect `eval`, and timer/rAF callbacks have
  `debugger` statements stripped from dynamically created code. The
  stripper is a small scanner that leaves string literals, comments,
  template literals, and regex literals untouched.

- **DevTools detection** — `outerWidth`/`outerHeight` report the inner
  size (docked-DevTools size comparison), console arguments carrying
  detection-probe getters (`id`/`toString`/etc.) are replaced with safe
  stand-ins before the native console formats them, and
  `HTMLIFrameElement` `contentWindow`/`contentDocument` getters patch
  any same-origin realm the content script did not reach before page
  code can borrow its pristine `Function`. Patched functions report
  `[native code]` from `Function.prototype.toString`.

The popup also shows what was intercepted on the current site
(e.g. console overwrite attempts, `Function("debugger")` creations).

## How it works

For enabled origins, the service worker dynamically registers a
MAIN-world content script at `document_start`, so the hook patches the
page's own environment before any page script runs. Feature flags are
passed by registering tiny `config/*.js` files ahead of the hook,
because a MAIN-world script cannot read `chrome.storage` and an async
lookup would lose the race against page scripts.

The extension holds **no broad host permission**: enabling a site
requests optional host permission for that origin only, and disabling
the site gives it back. No data leaves the browser.

## Install

### From a release zip

1. Download `anti-anti-debug-vX.Y.Z.zip` from
   [Releases](https://github.com/nharu-0630/anti-anti-debug/releases)
   and unzip it.
2. Open `chrome://extensions`, enable **Developer mode**, click
   **Load unpacked**, and select the unzipped folder.

### From source

```sh
git clone https://github.com/nharu-0630/anti-anti-debug.git
```

Then load the cloned folder as an unpacked extension as above.

## Usage

1. Open the site, click the extension icon, and turn on
   **Enable for this site**. Grant the host permission prompt.
2. Reload the page. Changes take effect after a reload.
3. If a site breaks, turn off individual protections or disable the
   site entirely — both are one click in the popup.

## Limitations (honest list)

- `debugger` statements written directly in inline or external scripts,
  and direct `eval`, cannot be rewritten from a content script. A
  CDP-based mode (`chrome.debugger`) is planned for that; see
  [PLAN.md](PLAN.md).
- Patching is detectable in principle (property descriptors, timing,
  stack traces). Patched functions report `[native code]` from
  `Function.prototype.toString`, but a determined site can still tell.
- Traps inside Workers, and inside sandboxed/opaque-origin frames
  (where content scripts cannot run), are not covered yet (planned).
- Server-side detection, WASM internals, `chrome://` pages, and the
  PDF viewer are out of scope.
- Timer callbacks containing `debugger` are rebuilt from sanitized
  source, so closures are lost for those callbacks.

## Development

No dependencies. Node 20+ for tests.

```sh
npm test          # unit tests (sanitizer)
npm run test:e2e  # real Chromium e2e; set CHROME_BIN if needed
```

The e2e test loads the extension into headless Chromium
(Chrome for Testing or Chromium; branded Chrome no longer supports
`--load-extension`), enables protection through the popup UI for a
local anti-debug test page, and asserts each trick is neutralized and
that disabling restores baseline behavior.

## Roadmap

See [PLAN.md](PLAN.md): an optional CDP mode for inline `debugger`
statements, Worker traps, and settings profiles.

## License

[MIT](LICENSE)
