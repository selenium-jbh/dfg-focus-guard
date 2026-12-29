# DFG Focus Guard

A Manifest V3 extension that makes a page **believe** the tab is visible, the window is focused,
the page is still in fullscreen, the mouse never left, and DevTools is closed.

Useful when you need to use other tools next to a page that watches tab focus
(proctored exam / kiosk / demo recorder) without tripping its warnings.

- No background service, **no network access**, only `storage` + `tabs` permissions
- Disabled by default; enable per site from the popup
- 17 individually switchable modules, three layers of self-tests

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
- **Native-looking replacements.** Every replaced accessor or method is a `Proxy` over the real
  native function: `name`, `length` and `toString()` match, it has **no `prototype`**, cannot be
  `new`-ed, and a cross-realm `Function.prototype.toString` returns `[native code]` instead of the
  hook source. `Object.getOwnPropertyDescriptor(event, 'isTrusted')` now forwards instead of throwing.
- **Nothing left behind on unarmed sites.** The hook returns before installing any patch unless the
  per-site marker says "armed". No `window.__DFG_HOOK__` (unless the debug module is on), no `data-dfg`
  attribute, no odd globals. The marker lives under a random key in the origin's `localStorage`
  (shared by tabs) and is hidden from `getItem` / `key()` / `length`; `Object.keys` and direct
  `storage[key]` access can still see it (documented limit). Config events (`dv:s`) are only sent
  when an already-armed page's config actually changes — not on normal loads.

## Tests

```bash
npm run check          # syntax + module-table/version consistency
npm test               # 82 hook + 17 agent + 10 popup assertions
npm run verify         # real Chrome probe (hook + agent), prints what the page can see
npm run verify:native  # same probe with no injection, as a native baseline
npm run serve          # http://127.0.0.1:8123/tests/detector.html (17 checks)
```

## Limits

- Server-side analysis, camera/mic/screen-share, native clients, cross-origin iframes you have not
  enabled, and deliberate timing measurements are out of scope — this only shapes what the page's own
  JavaScript can observe.
- The marker is page-readable through `Object.keys` / `storage[key]` (v3 is `dg` + 12 hex, encoding
  the armed flag plus the 17-bit module map). The encoding is only obfuscation: the algorithm is in
  the public source and the 17 bits can be brute-forced. Since 1.4.4 the agent removes foreign/stale
  marker keys on every apply (keeping only the current `mkey`; removing all when disabled), so an old
  install or a page-planted `0` marker cannot disable a site permanently — but the first load that
  cleans it can still be unarmed, and a page that keeps clearing storage after the agent can win.
- On an enabled site the page can listen for `dv:s` events when the popup changes modules or disables
  the site; normal page loads do not broadcast config.
- Wildcard sites use a small SLD heuristic. `educoder.net` is fine, but `foo.github.io` is guessed as
  `*.github.io`; since 1.4.4 the popup has an editable base-domain field, so enter `foo.github.io`
  instead. An exact site entry set to `false` always wins over a wildcard.
- Multi-screen spoofing is partial: while armed `screen.isExtended` is false and
  `screenX/screenY/screenLeft/screenTop` are forced to 0 from the start (since 1.4.7, no longer waiting
  for the faked fullscreen request); `availWidth/Height/Left/Top` are only aligned after that request;
  `screen.width` is the current monitor, not necessarily the primary one; Firefox may lack
  `isExtended`/`availLeft`.
- Keyboard coverage is an allow-list: `hotkeys` only swallows real document-capture events for
  F5/F11/F12, Ctrl+R/W, Ctrl+Shift+I/J/C/K and Alt+Left/Right. Ctrl+C/V/X/A and everything else still
  reach the page, so a platform that records copy/paste events itself is out of reach.
- `document.activeElement` polling is not covered — only visibility/focus/fullscreen readings are forged.
- `fsEvent=false` means pages that rely on `fullscreenchange` to set their `isFullscreen` state will
  stay "not fullscreen" even though `fullscreenElement` is non-null.
- Cross-realm `toString` of a Proxy-wrapped native function returns `function () { [native code] }`
  (no source, but no function name either). `descriptor.get.call(event)` still reads `isTrusted === false`.
- Firefox does not support `match_origin_as_fallback`, so same-origin `blob:` / `data:` frames can
  still observe the real visibility state there; Chrome covers them.
- The first load after enabling a site is unprotected until the popup auto-reloads it; a site opened
  directly without a previously written marker (or after an old-install marker was cleaned) needs one
  extra reload.
- Prototype introspection still wins eventually: a page can diff `Object.getOwnPropertyNames` and
  function identity against a clean iframe. That is the ceiling of any main-world injection.
- Pure-CSS `:fullscreen` rules will not apply, because the real browser fullscreen state never
  changes; JS-level checks are made consistent instead.

## License

[MIT](LICENSE). Use it only where you have permission to do so.
