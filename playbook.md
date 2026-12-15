# Playbook

- Project URL auto-detection tests need a full URL pattern such as `https://app.example.test/*`. A bare hostname will not match `location.href`.
- When splitting overlay HTML assertions into a new test, move leftover `assert.match` lines with the original test. Stray closing braces fail the whole `contentUi` file before any assertion runs.
- Session create payloads should omit empty `task` / `images` / `provider` / `model` keys. `undefined` fields break strict object comparisons even though `JSON.stringify` drops them.
- A 30% sidebar on a 1000px test viewport is 300px, which is below the 320px minimum width. Assert default-width math on a viewport wide enough that 30% is above the min.
- Read workspace `AGENTS.md` before Git probes: the workspace root is not a repository; use the owning component directory.
- Host-page CSP can block `fetch(data:...)` even in an isolated content-script world. Decode capture base64 directly into a Blob, and test on a restrictive real site.
- `captureVisibleTab` captures the active tab in the window, not necessarily the command's page. Activate the intended tab before screenshot verification.
- CDP `Extensions.loadUnpacked` succeeding does not guarantee `Extensions.triggerAction` is allowed. If Chrome rejects the action, report UI/session verification as pending rather than treating injected-helper checks as end-to-end validation.

- A macOS Chrome launcher PID may exit before cleanup. Close a temporary browser through CDP or tolerate an already-exited PID.

- When minifying diagnostic JSON, update both exact string assertions and regexes that assumed spaces after colons.

- Chrome API mocks throw host-realm errors into the background VM. Existing `instanceof Error` formatting may include an `Error:` prefix; assert the error detail rather than assuming identical realm formatting.
- Objects created by `window.eval` in JSDOM use the page realm. `assert.deepEqual` can reject them as "not reference-equal" even when the fields match. Compare `JSON.parse(JSON.stringify(value))`.

- Run component-relative edits and tests from the component repository root, not the session working directory if it is nested beneath a package.

- File-edit tool paths resolve from the project root, unlike bash commands with a component workdir. Use project-relative paths (for example `adapter-chrome/...`) with file-edit tools.
- If a short exact-string edit matches multiple test cases, anchor it with the enclosing test name or use a narrow line-range replacement to avoid changing unrelated harness tests.
- Run `git diff --check` after edits; source-based tests do not catch trailing whitespace.
- HearHear bundles live in git-ignored dist/: run `npm run build` before loading or running tests that import dist assets; the two browserControlBridge test failures predate the merge.
- MV3 `importScripts()` paths resolve relative to the service worker file (`src/`), not the extension root: use `../dist/...`, else Chrome fails with "Service worker registration failed. Status code: 15".
- Extension CSP `connect-src` needs explicit `ws://`/`wss://` hosts for the Brute WebSocket (`http://localhost:*` does not cover it); `[::1]` sources are invalid in CSP and only produce warnings.
- `new URL('', base)` returns `base`, and `iframe.src` is empty for Google Publisher Tag frames. Guard empty URLs, or ad frames look hosted by the page itself. Synthetic tests missed this; check DOM heuristics on a real ad-heavy page.
- Headless Chrome with a fresh profile gets no ads on consent-gated sites, so an empty candidate list there says nothing. Inspect the user's real tab read-only instead.
- Full extension smoke test: spawn Chrome with `--remote-debugging-pipe --enable-unsafe-extension-debugging`, call CDP `Extensions.loadUnpacked`, then evaluate in the service worker target. This catches `importScripts` and DNR rule errors that unit tests cannot.
- The asdf `node` shim comes first on PATH and fails here with "No version is set": prefix commands with `export PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$PATH"`. `ls` is aliased to eza, so do not parse its output in scripts.
- To check an ad rule on X, open a separate tab through the `chrome_extension` tool: the user keeps browsing in their own tab, and the feed holds only about 15 posts in the DOM, so collect them while scrolling. `node --test` takes files, not a folder.
- Facebook ad markup: feed ads contain `a[href*="/ads/about"]` inside `[data-pagelet^="FeedUnit_"]`; the sidebar ad block is the first ancestor of the `h3` "Реклама"/"Sponsored" that holds `l.facebook.com/l.php` links. Check these on the live tab read-only (count matches) before hiding anything.
- YouTube ads can be caught for real in headless Chrome on CDP 9223: popular music videos (`9bZkp7q19f0` unskippable 15 s, `kJQP7kiw5Fk` skippable) show them, using `Page.addScriptToEvaluateOnNewDocument` and `Emulation.setFocusEmulationEnabled`. Always compare against a run with the blocker off. `ad-created` also sits on players showing the film; only `ad-showing` means an ad is on.
- If YouTube video in the agent profile crawls at ~0.1x, the EU cookie dialog (`ytd-consent-bump-v2-lightbox`) is open: it calls `pause()` every 100 ms. Click "Reject all" once with CDP `Input.dispatchMouseEvent` after `scrollIntoView`; a click outside the viewport silently misses.
- YouTube Skip ignores `.click()` but obeys a trusted CDP mouse click. The skip countdown runs on ad media time, so it shows early at higher rates. With an ad due, the film starts no earlier than ~10 s after load whatever the client does (16x, Skip, or pruning `adSlots`/`adPlacements`/`playerAds`); an ad-free video starts in ~1.3 s. Ads now come in `adSlots`: pruning only `adPlacements` leaves them.
- Page modals fight the overlay in three ways: `focusin`/`focus` traps pull focus back (Bootstrap offcanvas on Spareto), capture listeners cancel outside clicks (focus-trap library), and `dialog.showModal()` makes everything outside the dialog inert even in the top layer. The first two are handled in `src/pageHook.js` (MAIN world), the third by moving hosts into the open dialog in `src/contentScript/shared.js`. jsdom has one JS world, so MAIN/ISOLATED interaction needs a real Chrome check.
