# AutoCraft Observer

AutoCraft Observer is a Chrome Manifest V3 extension that records real browser
actions, detects repeated workflows, and builds a temporary automation tool you
can execute to replay those actions on a real browser tab.

---

## Installation

1. Open **chrome://extensions** in Chrome.
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked** and select the `autocraft-extension` folder.
4. The AutoCraft icon (✦) appears in the Chrome toolbar.

---

## Quick-start test (Google search example)

This is the canonical test to verify the full pipeline works.

### Step 1 — Start observation

1. Open a new tab and go to `https://www.google.com`.
2. Click the AutoCraft icon to open the popup.
3. Click **Start Observation**.
   - The status pill turns green and shows **Recording**.
   - The timeline shows "Waiting for browser activity…"

### Step 2 — Perform the workflow

4. Click the Google search box.
5. Type `laptop`.
6. Press **Enter** or click the search button.

The page navigates to Google Search results.

### Step 3 — Stop and inspect

7. Click the AutoCraft icon again to re-open the popup.
8. Click **Stop Observation**.
9. The timeline should show actions including:
   - `PAGE_OPENED` — google.com
   - `CLICK` — the search box
   - `INPUT` — "laptop"
   - `SEARCH` — "laptop"
   - `NAVIGATION` — leaving google.com

### Step 4 — Build the temporary tool

10. The popup shows either:
    - **"Pattern detected"** with a **Build Temporary Tool** button, or
    - A **"＋ Build Tool from current recording"** button (for single-site workflows).
11. Click whichever button is shown.
12. A **Temporary Tool** card appears showing the captured site(s).

### Step 5 — Execute the tool

13. In the **Search / input value** field, enter `laptop` (or a different term).
14. Click **Execute Tool**.
15. Watch the browser tab: Chrome will navigate back to `google.com`, find the
    search box, type the value, and submit the search automatically.
16. The popup shows the result:
    - **Completed** — all actions replayed without errors.
    - **Done (warnings)** — some actions had issues (details shown).
    - **Failed** — a step could not be completed (error message shown).

### Step 6 — Destroy the tool

17. Click **Destroy Temporary Tool** to remove it.
    The timeline is preserved so you can study what was recorded.

---

## Repeated-workflow / price-comparison test

For the multi-site price detection workflow:

1. Start Observation.
2. Go to `flipkart.com` → search "laptop" → open a product → see the price.
3. Go to `amazon.in` → search "laptop" → open a product → see the price.
4. Stop Observation.
5. AutoCraft detects **Product Price Comparison** pattern.
6. Build Tool → enter "laptop" → Execute.
7. The tool navigates to each site, replays the search, and shows the detected prices side-by-side with the lowest price highlighted.

---

## Architecture overview

```
popup.html / popup.js          ← extension popup (UI + logic)
       │
       │  chrome.runtime.sendMessage()
       ▼
background.js (service worker) ← orchestrates recording state + replay
       │
       │  chrome.tabs.sendMessage()
       ▼
content.js (injected per tab)  ← records DOM events, replays actions
       │
       │  chrome.runtime.sendMessage()
       ▼
background.js                  ← persists actions to chrome.storage.local
```

### How recording works

- When the user clicks **Start Observation**, `popup.js` sends `START_OBSERVATION`
  to `background.js`, which sets `recording: true` in `chrome.storage.local` and
  broadcasts `SET_RECORDING` to all open tabs.
- `content.js` receives `SET_RECORDING` and begins listening to DOM events:
  `click`, `input`, `change`, `keydown` (Enter), `submit`, `beforeunload`,
  `popstate`, `hashchange`.
- Each event is serialised into an `Action` object and sent to `background.js`
  via `AUTOCRAFT_ACTION`, where it is appended to the `autocraftActions` array
  in `chrome.storage.local`.
- New tabs opened while recording also read `recording: true` from storage on
  load and start capturing immediately.

### How selectors are built

`content.js` builds the most stable selector it can find for each element,
trying in order: `id` → `name` → `data-testid` / `aria-label` / `placeholder`
→ `type` / `role` → a short ancestor path. This avoids fragile random class
names and absolute coordinates.

### How pattern detection works

`popup.js` runs `findPattern()` against the recorded actions on every render.
It tries three strategies in order:

1. **Price comparison** — requires `SEARCH → PRODUCT_VIEW → PRICE_DETECTED` on
   each of ≥ 2 domains.
2. **Multi-site generic** — finds the same intent sub-sequence (e.g.
   `CLICK → INPUT → CLICK`) present on ≥ 2 domains.
3. **Single-site** — if only one domain was visited but ≥ 2 meaningful actions
   were recorded, offers to build a tool from the full recording.

If none of the above matches, the **"Build Tool from current recording"** button
is shown as a manual fallback.

### How the temporary tool is built

`buildTool()` (or `buildToolManually()`) packages the detected sites and their
replayable actions into a `TemporaryTool` object and saves it to
`chrome.storage.local` via `SAVE_TOOL`.

### How replay works

1. `popup.js` sends `REPLAY_WORKFLOW` with the tool and optional input value.
2. `background.js` locks the active tab ID, temporarily disables recording
   (so replayed actions are not re-recorded), then calls `executeWorkflow()`.
3. For each site in the tool, `executeWorkflow()`:
   a. Calls `navigateAndWait()` — uses `chrome.tabs.update()` and listens for
      `onUpdated` (status=complete), then polls `GET_PAGE_STATUS` until the
      content script is alive. If the content script is missing (e.g. tab was
      open before the extension was installed), it injects it with
      `chrome.scripting.executeScript()`.
   b. Sends each replayable action (`CLICK`, `INPUT`, `SEARCH`) to the content
      script via `REPLAY_ACTION`.
4. `content.js` receives `REPLAY_ACTION`, waits up to 12 seconds for the target
   element (using multiple selector strategies as fallbacks), then:
   - `INPUT`: calls `setNativeValue()` which uses the native value setter so
     React/Vue/Angular inputs fire their synthetic events correctly.
   - `SEARCH`: types the value then dispatches `KeyboardEvent("Enter")` +
     `form.requestSubmit()` to submit the form.
   - `CLICK`: calls `element.click()` (deferred with `setTimeout(0)` so the
     response leaves before any navigation destroys the script context).
5. After all actions, `background.js` optionally calls `EXTRACT_PRICE` if the
   tool includes a `PRICE_DETECTED` workflow step.
6. The result is stored in `autocraftLastResult` and displayed in the popup.

### Chrome APIs used

| API | Purpose |
|-----|---------|
| `chrome.storage.local` | Persist actions, state, tool, result across popup open/close |
| `chrome.tabs.query` | Find the active tab for replay |
| `chrome.tabs.update` | Navigate the active tab to a recorded URL |
| `chrome.tabs.onUpdated` | Wait for page-load completion before replaying |
| `chrome.tabs.sendMessage` | Send replay instructions to the content script |
| `chrome.scripting.executeScript` | Re-inject content.js into tabs that missed the initial injection |
| `chrome.runtime.sendMessage` | Popup ↔ background and content → background messaging |
| `chrome.runtime.onMessage` | Receive messages in background and content script |
| `chrome.storage.onChanged` | Let the popup react to storage updates in real time |

---

## Known limitations

- **chrome:// and extension pages** — Chrome blocks content scripts on
  `chrome://`, `chrome-extension://`, and the Chrome Web Store. AutoCraft will
  report a failure if replay navigates to these pages.
- **Anti-automation sites** — Some sites (Cloudflare CAPTCHA, reCAPTCHA, strong
  bot detection) may block programmatic input. AutoCraft shows a clear error
  rather than pretending to succeed.
- **Single-page apps with non-standard inputs** — A few frameworks use shadow
  DOM or fully custom components that do not expose a standard `value` property.
  The `setNativeValue` approach works for React, Vue, and Angular but may fail
  on unusual custom elements.
- **Cross-tab replay** — AutoCraft replays in the currently active tab only.
  If you switch tabs during replay the flow may break.
- **No persistent tools** — Tools are stored in `chrome.storage.local` and
  survive popup close/reopen and browser restart, but are lost if you clear
  browser data or remove the extension.
- **Manual testing required** — Because Chrome extension content scripts run
  inside real browser tabs, the complete end-to-end flow (recording → replay)
  must be verified manually in Chrome. Unit-testing individual functions is
  possible but cannot replace a real browser test.

---

## File structure

```
autocraft-extension/
├── manifest.json   ← Extension manifest (MV3, permissions, entry points)
├── background.js   ← Service worker: state management, replay orchestration
├── content.js      ← Injected into every page: event recording + action replay
├── popup.html      ← Extension popup UI
├── popup.js        ← Popup logic: pattern detection, rendering, user actions
├── tool.js         ← Shared data-structure documentation (not a runtime script)
└── README.md       ← This file
```

---

## Uploading to GitHub

```powershell
cd "C:\Users\hp\Desktop\final autocraft\autocraft-extension"
git init
git add .
git commit -m "AutoCraft Observer v1.2.0 — working core features"
git remote add origin https://github.com/<your-username>/autocraft-observer.git
git push -u origin main
```
