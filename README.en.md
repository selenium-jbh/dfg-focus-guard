# DFG Focus Guard

A Manifest V3 extension that makes a page **believe** the tab is visible, the window is focused,
the page is still in fullscreen, the mouse never left, and DevTools is closed.

Useful when you need to use other tools next to a page that watches tab focus
(proctored exam / kiosk / demo recorder) without tripping its warnings.

- No background service, **no network access**, only `storage` + `tabs` permissions
- Disabled by default; enable per site from the popup
- 13 individually switchable modules, two layers of self-tests

## Install

1. Clone or download this repo
2. Open `chrome://extensions`, enable **Developer mode**
3. **Load unpacked** → pick the repo root (the folder containing `manifest.json`)
4. Or launch with `chrome.exe --load-extension="C:\path\to\dfg-focus-guard"`
   (removed in Chrome 137+, use load-unpacked on newer versions)

## Use

1. Open the target page, click the toolbar icon once
2. Turn on **本站启用** (site enabled) in the popup
3. Reload the page — from the second load on, the hooks are installed before any page script
4. Switch tabs / windows freely. If the page asks for fullscreen, click its button — it is
   acknowledged but the screen is not actually taken over

Verify at any time from the page console:

```js
__DFG_HOOK__.state()   // { armed: true, cfg: {...}, blocked: { visibilitychange: 1, blur: 1, ... } }
```

## What it covers

`document.hidden`, `visibilityState`, `visibilitychange`, `window.onblur` / `blur` capture,
`document.hasFocus()`, `fullscreenElement` / `exitFullscreen()` / `fullscreenchange`,
document-level `mouseleave`, `outerWidth-innerWidth` DevTools heuristics, `console` getter traps,
`beforeunload` / `unload` / `pagehide`, `contextmenu` / `copy` / `paste` blocking,
F12 / Ctrl+Shift+I blocking, document-capture `keydown` listeners, `fn.toString()` tamper checks,
and rAF stalls while the tab is really hidden.

Fullscreen is deliberately *passed through* but always reported as "entered": most proctoring
pages gate the exam on `document.fullscreenElement`, so blocking the event would leave them stuck
on a "please enter fullscreen" screen.

## Tests

```bash
npm test                 # 22 assertions against a fake DOM
npm run check            # syntax check
npm run serve            # http://127.0.0.1:8123/tests/detector.html (13 checks)
```

## Limits

Server-side analysis, camera/mic/screen-share, native clients, cross-origin iframes you have not
enabled, and deliberate timing measurements are out of scope — this only shapes what the page's own
JavaScript can observe.

## License

[MIT](LICENSE). Use it only where you have permission to do so.
