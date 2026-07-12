# Runbook — Resume Autofill Extension (Microsoft Edge)

This extension targets **Microsoft Edge** (Chromium-based). Edge implements the same Manifest V3 and `chrome.*` extension APIs as Chrome, so the codebase is unchanged — only the browser UI/URLs below differ (`edge://extensions` instead of `chrome://extensions`, Edge Add-ons dashboard instead of Chrome Web Store). If you ever also load this in Chrome, the same code works there too; the load/debug steps are identical except for the `edge://` vs `chrome://` prefix.

## 1. Local setup
No build step in v1 (vanilla JS).

```bash
git clone <repo>   # or just work in this directory
cd resume_autofill
```

If Phase 2 (resume parsing) dependencies are vendored via npm for local bundling:
```bash
npm install
npm run build   # only if a bundler is introduced later
```

## 2. Loading the extension in Edge (dev)
1. Open `edge://extensions`.
2. Enable **Developer mode** (left sidebar toggle).
3. Click **Load unpacked**.
4. Select the `resume_autofill/` project root (the folder containing `manifest.json`).
5. The extension icon appears in the toolbar. Pin it for easy access (puzzle-piece icon → pin).

Clicking the icon opens the **popup** (profile switcher + "Autofill this page" button, which fills AND logs to Sheets together if configured + "Manage profiles" link to Options). There are also two **independent keyboard shortcuts** (configurable at `edge://extensions/shortcuts`), neither of which triggers the other:
- **`Ctrl+Shift+F` / `Cmd+Shift+F`** — fills the form only, no Sheets logging.
- **`Ctrl+Shift+L` / `Cmd+Shift+L`** — logs the current page to your Sheet only (if configured), without touching the form.

Use whichever combination fits the moment — popup for the combined fill+log convenience with a profile switch, the fill shortcut alone if you just want the form filled, the log shortcut alone to track a job you're not filling out right now.

## 3. One-time Google Sheets setup (only needed if you want job logging)

Autofill works fully without this — Google Sheets logging is optional, and skipped silently if unconfigured. Do this once if you want every autofilled job automatically appended as a row: **Company | Role | JD | Applied Date | Status | Job Link** (columns A-F, in that exact order — this must match your sheet's actual header order, since the extension writes positionally, not by header name).

**Important — Edge-specific:** this uses `chrome.identity.launchWebAuthFlow()`, not `chrome.identity.getAuthToken()`. The latter is Chrome-only (Microsoft's own docs confirm it's unsupported on Edge — confirmed live: "This API is not supported on Microsoft Edge"). `launchWebAuthFlow` is the standard cross-browser identity API and works in both, but it requires a **"Web application"** OAuth client in Google Cloud Console, not a "Chrome Extension" one, and the client ID is entered in the extension's Options page rather than baked into `manifest.json`.

**3.1 — Confirm the extension's ID matches what's registered.** `manifest.json` pins the extension's ID via its `key` field so it doesn't change between reloads. After loading unpacked (§2), open `edge://extensions`, find **Resume Autofill**, and confirm the **ID** shown is `ignhcekcmpbdpgeolbfnodlhigdfddee`. If it's different, the `key` field in `manifest.json` was changed or removed — restore it before continuing, or the redirect URI below won't match.

**3.2 — Create/reuse a Google Cloud project and enable the Sheets API.**
1. Go to [console.cloud.google.com](https://console.cloud.google.com/) and create a new project (or pick an existing one you're fine using for this).
2. In the search bar, find **"Google Sheets API"** and click **Enable**.

**3.3 — Configure the OAuth consent screen.**
1. Go to **APIs & Services → OAuth consent screen**.
2. Choose **External**, fill in the required fields (app name, your email for support/developer contact) — this is fine to leave in **Testing** mode for personal use; you don't need Google's app verification process.
3. Under **Test users**, add your own Google account email (accounts must be explicitly added while the app is in Testing mode, or sign-in will be blocked).
4. Under **Scopes**, add `https://www.googleapis.com/auth/spreadsheets` (search for "Google Sheets API" and select the full read/write scope).

**3.4 — Create the OAuth Client ID (type: Web application).**
1. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
2. Application type: **Web application** (not "Chrome Extension" — that type only works with `getAuthToken`, which Edge doesn't support).
3. Under **Authorized redirect URIs**, add exactly:
   ```
   https://ignhcekcmpbdpgeolbfnodlhigdfddee.chromiumapp.org/
   ```
   (This is `chrome.identity.getRedirectURL()`'s output for this extension's fixed ID — the trailing slash matters.)
4. Create it, then copy the resulting **Client ID** (looks like `123456789-abc...apps.googleusercontent.com`). You won't need the client secret — extensions use the implicit OAuth flow and never handle it.

**3.5 — Configure everything in Options.** Open Options (right-click the icon → Options, or the popup's "Manage profiles" link) → **Google Sheets job log** section → paste the **Client ID** from step 3.4, your sheet's **URL**, and the **worksheet/tab name** you want rows appended to → click **Test connection**. A Google sign-in popup will appear the first time (approve access) — a successful "Connected" message confirms both auth and that the tab name resolves.

Once this is done, the popup's "Autofill this page" button will also try to log the job after filling, and the `Ctrl+Shift+L`/`Cmd+Shift+L` shortcut will log the job on its own, independent of filling — see §7 common issues if either doesn't work.

## 4. Reloading after changes
- **manifest.json / background.js changes**: go to `edge://extensions`, click the reload icon on the extension card.
- **content script / popup / options changes**: reload the extension card, then refresh the target job-application tab.
- **popup.html/js only**: closing and reopening the popup is often enough; if stale, reload the extension.

## 5. Debugging
- **Background service worker logs**: `edge://extensions` → extension card → "service worker" link → opens DevTools for background.js. This is also where keyboard-shortcut-triggered failures log (`console.error("Resume Autofill: autofill failed —", ...)`) — the toolbar badge briefly shows "!" on failure too, but the real error text is only in this console. Popup-triggered failures show their error directly in the popup's status line instead.
- **Content script logs**: open DevTools on the actual job-application page (F12) → Console; content script logs appear there (prefix logs with `[resume-autofill]` for easy filtering).
- **Popup/options logs**: right-click the popup or Options page → Inspect.
- **Storage inspection**: DevTools → Application tab → Storage → Extension storage (or run `chrome.storage.local.get(null, console.log)` in the background worker console).

## 6. Manual QA checklist (run before each release / merge to main)
1. **Profile CRUD**: create a profile, edit each field type, delete a profile, switch active profile — confirm persistence after closing/reopening the browser.
2. **Resume upload + local-Ollama parsing**:
   - With `ollama serve` running and a model pulled (e.g. `ollama pull llama3.1`), open Options → click **Test connection** → confirm the model dropdown populates and a model is selectable.
   - Upload a sample PDF resume → click **Parse with Ollama** → confirm the profile form below pre-fills with reasonable values (name, email, most recent experience/education, skills) — nothing should be saved to storage until you click **Save profile**.
   - Edit one pre-filled field, save, reopen Options, confirm the edit persisted (not the original LLM value).
   - Stop `ollama serve`, retry **Parse with Ollama** → confirm a clear inline error appears (not a silent failure) and the manual form remains usable.
   - Upload a scanned/image-only PDF (no extractable text) → confirm a clear "no text found" message instead of a confusing empty parse.
3. **Generic autofill**: test against a plain HTML form (e.g. a local test fixture in `tests/fixtures/generic-form.html`) — confirm name/email/phone/links/**role description** fill correctly.
3a. **Multi-entry form (repeated Work Experience blocks)** — behavior differs by field matching method (§3b):
   - **Traditional**: with a real or fixture form with 2+ "Company"/"Title"/"Start Date"/"End Date" sets, confirm only the *first* block gets filled with `experience[0]`'s data; the second/third block's fields should be left blank and show as "skipped — already used for another field" in the review panel (not silently repeat the same job). Click "Fill anyway" on one of those — confirm it re-fills with `experience[0]`'s data again (Traditional has no concept of a second entry — this is expected, not a bug).
   - **Fallback or Full SLM/analyze**, with a profile that has 2+ experience entries and a field-match model configured: same multi-block form → confirm the *second* block now fills with `experience[1]`'s data (a genuinely different job — check the company/title values actually differ between the two blocks, not just that both are non-empty), shown as "(AI-matched)" in the review panel. This is the actual value of the LLM tiers over Traditional — they can tell "this is a second, separate job section" apart from "this is a duplicate field," which Traditional structurally cannot.
3b. **Field matching method — three tiers (Options → "Field matching method")**:
   - **Traditional** (default): autofill a form with an unusually-worded field (e.g. "Where do you currently work" instead of "Company") → confirm it's simply skipped/invisible in the review panel, everything else fills normally, no network calls at all (check DevTools Network tab).
   - **Fallback**, no field-match model configured: autofill the same form → confirm it behaves identically to Traditional (fails soft, no error, no message) — a missing model here should never be surprising since this tier is a bonus on top of a complete keyword pass.
   - **Fallback**, with a small/fast model configured (e.g. `gemma4:e2b-mlx`): autofill the same form → confirm easy fields (Email, Name) still fill via the fast keyword path (no LLM call needed for those), and the unusually-worded field now also fills, shown as `(AI-matched)` in the review panel.
   - **Full SLM/analyze**, no field-match model configured: autofill → confirm a clear on-page message ("SLM field matching is selected but no model is configured") appears instead of silently doing nothing — unlike Fallback, this tier must not fail silently.
   - **Full SLM/analyze**, with a model configured: autofill the unusually-worded-field form → confirm it fills and shows `(AI-matched)` — and confirm easy fields (e.g. "Email") *also* went through the LLM this time, not the keyword matcher (hardest to verify directly, but stopping `ollama serve` and re-running should make *everything* fail to fill, including the easy fields, proving the keyword matcher wasn't used as a silent fallback).
   - Stop `ollama serve` while **Full SLM/analyze** + a model are selected → autofill → confirm a clear message appears (not a hang or a silent no-op) since the model call failed.
   - Test a page with many unrelated fields (search bar, filters, etc.) in **Fallback** or **Full SLM/analyze** → confirm the review panel isn't cluttered with fields the LLM had no reasonable match for — it should omit those, not force a match.
   - Switch back to **Traditional** → confirm behavior reverts exactly to the keyword-only flow, no residual LLM calls in any case.
4. **ATS adapters** (Phase 3+, not yet built): test against live application pages for each supported ATS:
   - Greenhouse (e.g. a public `boards.greenhouse.io/...` posting)
   - Lever (e.g. a public `jobs.lever.co/...` posting)
   - Workday (e.g. a public `myworkdayjobs.com/...` posting)
   Confirm: text fields fill, dropdowns/comboboxes fill, review overlay lists filled/skipped/ambiguous fields accurately.
5. **No unexpected network egress**: DevTools → Network tab, confirm the *only* outgoing requests from the extension are (a) to the configured Ollama address during an explicit resume parse, (b) to `sheets.googleapis.com` during autofill only when a sheet is configured, and (c) zero requests at all during profile edit and unconfigured autofill.
6. **EEO fields off by default**: fresh install → confirm EEO section is empty/disabled until explicitly enabled in settings.
7. **React-controlled form**: test against a form built with React (e.g. a Greenhouse Job Board embedded form) to confirm the native-setter + dispatchEvent fill approach registers correctly (value doesn't revert on blur). A local fixture for this case is included in `tests/fixtures/generic-form.html` ("React-controlled input" section).
7a. **ARIA combobox / Workday custom dropdown**: test against a real Workday-hosted application form (`*.myworkdayjobs.com`) — confirm plain text fields (name, email) still fill normally, and confirm a dropdown field (e.g. Country, State) opens, filters/selects, and shows the chosen value, with the review overlay marking it "filled." This is newly-added, unverified-live logic (see §7 common issues) — report back exactly what does/doesn't work.
8. **Google Sheets job logging** (after completing §3's one-time setup):
   - With a sheet + tab name configured and "Test connection" successful, click the popup's "Autofill this page" on a real, multi-paragraph/bulleted job posting → confirm a new row appears with Company/Role/JD/Job Link populated reasonably (Company may be blank on pages without a recognizable signal — see TRD §3.8), Applied Date set to today, and Status set to "Applied". **Specifically check the JD cell renders as multiple lines/paragraphs with bullet points intact (click into the cell — Sheets may show it truncated to one visual line until you widen the row or click in), not as one giant run-on sentence.**
   - **Confirm a green on-page toast** ("Job saved to your Google Sheet.") appears near the top-right of the page itself (to the left of the fill-review panel, not overlapping it) — this is separate from the popup's status text and the toolbar badge, and should auto-dismiss after a few seconds.
   - On a different job page, press `Ctrl+Shift+L`/`Cmd+Shift+L` (log-only shortcut) without filling the form → confirm a row still appears, the form itself is untouched, and the same green on-page toast shows (no review panel this time, since the form wasn't touched).
   - Press `Ctrl+Shift+F`/`Cmd+Shift+F` (fill-only shortcut) on a page → confirm the form fills and no new row appears in the sheet, and no Sheets-related toast shows.
   - Clear the sheet URL/tab name in Options → click the popup button again → confirm it still works normally with no error surfaced, no new row, and no toast (silent skip, not a failure); then press the log shortcut directly → confirm the badge briefly shows "?" **and** an amber on-page toast ("Google Sheets isn't configured yet...") appears, since that shortcut is an explicit ask that shouldn't go silent.
   - Set the tab name to something that doesn't exist in the sheet → trigger logging via either path → confirm a red on-page toast with the error appears, alongside the popup's "Job not saved: ..." message or the badge "!" + console error on the shortcut path.
   - Revoke the extension's Google access (myaccount.google.com → Security → Third-party access) → trigger logging → confirm a fresh sign-in prompt appears rather than a silent failure.
   - **Duplicate detection**: log the same job page a second time (same URL) → confirm an on-page Yes/No dialog appears ("This job is already in your sheet. Add another entry anyway?") instead of silently adding a second row. Click **Skip** → confirm no new row was added and an info toast confirms the skip. Log the same job again, click **Add anyway** → confirm a second row IS added this time. Log it a third time and just wait 30+ seconds without clicking anything → confirm it auto-resolves to "Skip" (no new row) rather than hanging.

## 7. Common issues

| Symptom | Likely cause | Fix |
|---|---|---|
| Fields fill visually but revert instantly | Framework-controlled input, value set via `.value =` without dispatching correct events | Use native setter + `input`/`change` event dispatch (see TRD §3.4) |
| Content script doesn't run on a page | Injected on-demand — neither the popup button nor the keyboard shortcut was used on that tab yet, or `activeTab` permission not granted for that tab | Click the extension icon → "Autofill this page" (or use the keyboard shortcut) on that tab; check `chrome.scripting.executeScript` call succeeded in background worker console |
| Toolbar badge flashes red "!" and nothing fills (`autofill-page` shortcut only) | `runAutofill()` threw in `background.js` (bad host permissions on that page, no active profile, etc.) | Open the background service worker console (see §5) — the full error is logged there via `console.error`. Using the popup button instead shows the same error directly in the popup. |
| Toolbar badge shows amber "?" after pressing the log shortcut | `log-job-to-sheet` ran but Google Sheets isn't configured (URL/tab name/client ID missing) — a normal state, not a bug | Finish the setup in §3, or ignore if you didn't mean to log this job |
| Custom dropdown (Workday) doesn't fill | Native `.value` assignment doesn't work on div-based comboboxes | `content/filler.js` now detects the ARIA combobox pattern (`role="combobox"`/`aria-haspopup="listbox"`) and handles it via click + type + wait-for-listbox + click-matching-option — not Workday-specific, works for any site using the standard pattern. **This needs live verification** — I couldn't inspect Workday's actual rendered DOM (it's a pure JS SPA) to confirm it uses standard ARIA roles rather than a non-standard custom widget. If a dropdown still doesn't fill after this fix, open DevTools on the stuck field and check its `outerHTML` for `role`/`aria-haspopup`/`aria-controls` attributes — if they're absent or different from the ARIA combobox pattern, this generic fix won't reach it and we'd need exact selectors for that specific widget instead |
| Storage data missing after browser update/profile switch | Wrong storage key or `chrome.storage.local` quota exceeded | Check `chrome.storage.local.getBytesInUse()`; keep resume file text extracted-only (don't store raw file blobs long-term) |
| Extension blocked by page CSP | Some ATS pages sandbox iframes | Confirm autofill target frame; may need `all_frames: true` in scripting injection and per-frame field detection |
| Extension doesn't appear after "Load unpacked" | Edge occasionally needs Developer mode re-toggled after an Edge update | Re-toggle Developer mode at `edge://extensions`, reload unpacked |
| "Test connection" / "Parse with Ollama" fails immediately | `ollama serve` isn't running, wrong base URL, or firewall blocking localhost | Run `ollama serve` in a terminal; confirm the base URL in Options matches (default `http://localhost:11434`) |
| Ollama returns **403** specifically | Ollama's built-in `OLLAMA_ORIGINS` allowlist rejects the extension's `chrome-extension://...` request Origin by default (confirmed: requests without an Origin header get 200, the same request with a `chrome-extension://` Origin gets 403) | macOS + Ollama.app (menu bar app): `launchctl setenv OLLAMA_ORIGINS "chrome-extension://*"` then quit and reopen Ollama.app so `ollama serve` restarts with the new env var. If running `ollama serve` manually instead, export `OLLAMA_ORIGINS="chrome-extension://*"` in the same shell before starting it. |
| "Ollama did not return valid JSON" error | Chosen model doesn't reliably honor `format: "json"`, or resume text was very long/garbled | Try a different/larger model; check the extracted text isn't garbage by temporarily logging it in `pdf-text.js` |
| "Ollama response did not include message content" with `done_reason: "length"` | A reasoning/"thinking"-capable model burned its entire `num_predict` budget on internal chain-of-thought reasoning (streamed as `message.thinking`, which the extension never read) before ever emitting `message.content`. Reproduced live: 1025 tokens of duplicated reasoning, zero JSON output, even with a 65536-token context configured. | `ollama-client.js` now sends `think: false` to disable this — fixed in testing (same request went from 96s/1025 tokens to 19s/186 tokens and produced valid JSON). If it still happens after updating: your resume + prompt may genuinely exceed your configured context window (check with `ollama show <model>`) — increase it (Modelfile `PARAMETER num_ctx`) or use a shorter resume. |
| Same error, but with an actual Ollama-side error instead of `done_reason: "length"` | A genuine server-side failure (out of memory, model failed to load, etc.) | Now surfaced directly as `"Ollama error: ..."` in the extension's error message (via a `chunk.error` check) instead of this generic text — read that message, or check the terminal running `ollama serve` for the full error |
| Parse succeeds but fields are mostly empty | Model under-extracted, or the PDF had little real text (image-heavy resume) | Try a stronger model; for scanned resumes, fall back to manual entry — no OCR step exists yet |
| Company/title/dates fill in but `location`/`description` are blank | Smaller/quantized local models sometimes skip fields that take more effort than copying a literal value, even when instructed to extract verbatim — the prompt in `parsing/ollama-client.js` explicitly requires verbatim (not summarized) extraction with a worked example, but compliance still varies by model | Try a larger/stronger model (7B+ instruction-tuned models are noticeably better at following extraction instructions than 1-4B ones); or fill `location`/`description` manually in the review form after parsing |
| **On the actual application form**: same job/role gets stamped into multiple "Work Experience" blocks | Autofill only ever targets `experience[0]` (see `data/field-synonyms.json`) — every repeated block's fields matched the same profile field with equal confidence | With **Traditional**: expected — `content.js` dedupes by profile field per run, only the first matching block gets filled, later ones are left for manual entry (this is a structural limitation of keyword matching, not a bug). With **Fallback**/**Full SLM/analyze**: should now correctly assign the second block to `experience[1]` instead — if it's still repeating the same job even with a field-match model configured, you're on an older build (before `expandRepeatablePaths()` was added to `background.js`); reload the extension. If it's still happening on a current build, the model may not be strong enough to recognize the repeated-block pattern from the prompt — try a larger field-match model |
| **On the actual application form**: bare "Company"/"Title"/"Role" labels don't fill even though `experience[0]` has data | Those exact bare words weren't in `data/field-synonyms.json` — only longer phrasings like "company name"/"job title" were, which score below the fill threshold against a short bare label | Fixed — bare `"company"`, `"title"`, `"role"` are now direct synonym entries. Note: bare `"title"` maps to job title, which can occasionally mis-fill a personal salutation field (Mr./Ms./Dr.) if a form reuses that exact word for that instead — a known, accepted trade-off (see `CLAUDE.md`) |
| An unusually-worded field still doesn't fill in Fallback or Full SLM/analyze mode | Several possible causes: the model isn't running/pulled, `ollamaFieldMatchModel` wasn't actually saved (reload Options and re-check the dropdown), the LLM genuinely couldn't confidently match it (it's instructed to omit rather than force a guess), or the page has 40+ fields and this one got cut off by the `MAX_LLM_FIELDS` cap | Open the background service worker console (§5) — failures are logged via `console.error("Resume Autofill: LLM field-match fallback failed —", ...)`. In Full SLM/analyze mode a missing/failed model shows a clear on-page message; in Fallback mode (or a genuine per-field non-match in either mode) it fails soft with no page-visible error — the console is the only place to see what happened |
| Field-match model dropdown is empty in Options | You haven't clicked "Test connection" yet in this session, or `ollama serve` wasn't running when Options last loaded | Start `ollama serve`, click **Test connection** — both the resume-parsing and field-match dropdowns populate from the same model list |
| Switched to "Full SLM/analyze" but keyword-obvious fields (e.g. "Email") stopped filling reliably | Expected — Full SLM/analyze bypasses the keyword matcher entirely, so *every* field's fate depends on the LLM's judgment, not just the ones it used to struggle with | If the model is unreliable even for easy fields, try a larger/stronger field-match model, or switch to "Fallback" instead — that tier keeps the fast/reliable keyword path for easy fields and only spends the LLM on genuine leftovers |
| Full SLM/analyze performs noticeably worse overall than Fallback with the same model | Observed with a small/fast model (e.g. `gemma4:e2b-mlx`): in Full SLM/analyze, the model's mistakes affect *every* field, including ones the keyword matcher would have gotten right instantly; in Fallback, the same model only ever has to get the genuine leftovers right, so its weaknesses matter less. This isn't a bug — smaller/faster models trade accuracy for speed, and Full SLM/analyze is the mode most exposed to that trade-off | Prefer **Fallback** as the default LLM-assisted mode for smaller/faster models — reserve Full SLM/analyze for evaluating a specific model's matching quality in isolation, or pair it with a larger/stronger field-match model if you want to use it day-to-day |
| "This API is not supported on Microsoft Edge" | You're on an older copy of the code that still used `chrome.identity.getAuthToken()`, which is Chrome-only | Update to the current code — `integrations/google-sheets.js` uses `chrome.identity.launchWebAuthFlow()` instead, which works on both Edge and Chrome |
| "Google Sheets API error: ..." / job never appears in the sheet | Usually one of: no Client ID entered in Options, the OAuth client in Google Cloud Console is the wrong type ("Chrome Extension" instead of "Web application" — see §3.4), the redirect URI doesn't exactly match `https://ignhcekcmpbdpgeolbfnodlhigdfddee.chromiumapp.org/`, the worksheet/tab name is misspelled, or your Google account wasn't added as a Test user while the OAuth consent screen is in Testing mode | Re-check §3 step by step — most commonly it's the OAuth client type/redirect URI (re-verify in Google Cloud Console → Credentials) or the tab name (must exactly match the sheet's tab, case-sensitive) |
| Google sign-in popup never appears / "Sign-in flow was cancelled" / "did not approve access" | `chrome.identity.launchWebAuthFlow` didn't complete — could be a popup blocker, the user closing the sign-in window, or `access_denied` from Google (e.g. account not in Test users list) | Retry and complete the sign-in popup fully; confirm your Google account is added under **Test users** in the OAuth consent screen (§3.3) |
| Have to sign in to Google on every single autofill, not just occasionally | Two possible causes, both fixed in current code: (1) the auth URL was hardcoding `prompt: "consent"`, which forces the consent screen every time and specifically breaks the silent/non-interactive reuse path entirely; (2) tokens weren't cached anywhere, so every call re-ran the full flow even when a valid token already existed | Update to the current code (`integrations/google-sheets.js` no longer sets `prompt`, and caches tokens in `chrome.storage.session` for their ~1hr lifetime). If it's still happening after updating: check whether your browser/profile blocks third-party cookies for the Google sign-in domain in the identity webview — that can prevent the silent reuse path from working even without the `prompt` bug |
| "No Google OAuth Client ID configured" | The Client ID field in Options → Google Sheets job log is empty | Paste the Client ID from Google Cloud Console (§3.4) into Options and click **Test connection** again |
| Company column comes out blank | The page has no `JobPosting` JSON-LD, no `og:site_name` meta tag, a `<title>` that doesn't split on `" at "`/`" - "`/`" \| "`, and isn't hosted on a recognized ATS domain (greenhouse.io/lever.co/ashbyhq.com/myworkdayjobs.com) — no reliable signal exists on that specific page layout | Best-effort by design; fill it in manually in the sheet after the fact. If this is a platform you apply through often, it may be worth adding a dedicated extraction rule for it — see `content/job-capture.js`'s `extractCompany()` fallback chain |
| JD looks cut off mid-sentence | You're on an older copy of the code that still capped descriptions at 5000 characters | Update to the current code — the cap is now 45000, well under the real 50k Sheets cell limit |
| Autofill itself fails/behaves differently after adding Google Sheets config | Shouldn't happen — `captureAndSaveJob()` is called *after* `runAutofill()` succeeds and is wrapped in its own try/catch that never rethrows into the fill flow | If this happens, it's a real bug — check the background service worker console for exactly where the exception is thrown and whether it's inside `runAutofill` (fill logic) or `captureAndSaveJob` (should be caught) |

## 8. Release checklist
1. Run manual QA checklist (§6) in full.
2. Bump `version` in `manifest.json` (semver).
3. Zip the extension folder (exclude `docs/`, `tests/`, `.git/`) for Edge Add-ons upload, if publishing:
   ```bash
   zip -r resume-autofill-v<version>.zip . -x "docs/*" "tests/*" ".git/*" "*.md"
   ```
4. If publishing to the Edge Add-ons store: upload via the [Microsoft Edge Add-ons Developer Dashboard](https://partner.microsoft.com/dashboard/microsoftedge/overview) (requires a one-time free Microsoft Partner Center registration), update listing description/screenshots, submit for review. The same package also works unmodified on the Chrome Web Store if you ever want to publish there too, since it's a standard Manifest V3 extension.
5. If personal-use only: no store submission needed — just keep using "Load unpacked" with the latest code.

## 9. Rollback
Since this is a local/personal extension with no deployed backend, rollback = `git checkout` a previous commit/tag and reload unpacked in `edge://extensions`. If published to the Edge Add-ons store, use the dashboard to revert to the previously published package version.
