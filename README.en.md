# DFG Focus Guard

A Manifest V3 extension that makes a page **believe** the tab is visible, the window is focused,
the page is still in fullscreen, the mouse never left, and DevTools is closed.

Useful when you need to use other tools next to a page that watches tab focus
(proctored exam / kiosk / demo recorder) without tripping its warnings.

- No background service, **no network access**, only `storage` + `tabs` permissions
- Disabled by default; enable per site from the popup
- 16 individually switchable modules, three layers of self-tests

## Install

1. Clone or download this repo
2. Open `chrome://extensions`, enable **Developer mode**
3. **Load unpacked** → pick the repo root (the folder containing `manifest.json`)
4. Or launch with `chrome.exe --load-extension="C:\path\to\dfg-focus-guard"`
   (removed in Chrome 137+, use load-unpacked on newer versions)

## Use

1. Open the target page, click the toolbar icon once
2. Turn on **site enabled** in the popup
3. Reload the page — from the second load on, the hooks are installed before any page script
4. Switch tabs / windows freely. If the page asks for fullscreen, click its button — it is
   acknowledged but the screen is not actually taken over

The popup shows whether the current tab is actually hooked. To inspect it from the page console,
turn on the **debug API** module first, then:

```js
__DFG_HOOK__.state()   // { armed: true, cfg: {...}, blocked: { visibilitychange: 1, ... } }
```

## What it covers

`document.hidden`, `visibilityState`, `visibilitychange` (both `addEventListener` and `on*`),
`window.blur` / `focus`, `document.hasFocus()`, `fullscreenElement` / `exitFullscreen()` /
`fullscreenchange` / `:fullscreen` / `innerWidth === screen.width`, document- and body-level
`mouseleave` / `mouseout` (only when the pointer really leaves the document), pointer lock,
`outerWidth-innerWidth` DevTools heuristics, `console` getter traps, `beforeunload` / `unload` /
`pagehide`, `contextmenu` / `copy` / `paste` blocking, F12 / Ctrl+Shift+I blocking,
document-capture `keydown` listeners, `fn.toString()` / `name` / `length` tamper checks, background
timer throttling and rAF stalls. Foreground timers stay native; the background Blob Worker is used
only while the page is natively hidden and automatically falls back to native timers if CSP rejects it.

## Why the page cannot tell

- **Listeners are never dropped.** Every registration is installed behind an `isTrusted` filter, so a
  page that dispatches its own synthetic event still sees its handler fire — the classic
  "register, self-dispatch, count" probe reads normally.
- **`isTrusted` is read through a Proxy.** It is `[LegacyUnforgeable]` in Chrome/Firefox, so the
  prototype cannot be patched; the handler simply receives a Proxy that reports `true` while
  `instanceof`, `type`, `target` and `preventDefault()` keep working.
- **Native-looking replacements.** `name`, `length` and `toString()` of every replaced accessor or
  method match the browser's own values.
- **Nothing left behind.** No `window.__DFG_HOOK__` (unless the debug module is on), no `data-dfg`
  attribute, no odd globals. The sync config marker lives under a randomly named `sessionStorage`
  key and is hidden from `getItem` / `key()` / `length`.

## Tests

```bash
npm run check          # syntax + module-table/version consistency
npm test               # 49 assertions against a fake DOM
npm run verify         # real Chrome probe (hook + agent), prints what the page can see
npm run verify:native  # same probe with no injection, as a native baseline
npm run serve          # http://127.0.0.1:8123/tests/detector.html (15 checks)
```

## Limits

- Server-side analysis, camera/mic/screen-share, native clients, cross-origin iframes you have not
  enabled, and deliberate timing measurements are out of scope — this only shapes what the page's own
  JavaScript can observe.
- Prototype introspection still wins eventually: a page can diff `Object.getOwnPropertyNames` and
  function identity against a clean iframe. That is the ceiling of any main-world injection.
- Pure-CSS `:fullscreen` rules will not apply, because the real browser fullscreen state never
  changes; JS-level checks are made consistent instead.

## License

[MIT](LICENSE). Use it only where you have permission to do so.
