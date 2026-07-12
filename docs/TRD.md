# TRD — Resume Autofill Extension (Microsoft Edge)

## 1. Overview
Microsoft Edge extension (Chromium, Manifest V3), vanilla JavaScript/HTML/CSS (no build step for v1, revisit TypeScript/bundler if complexity grows). All data local to the browser via `chrome.storage.local` — Edge implements the same `chrome.*` extension APIs as Chrome, so this is standard Manifest V3 code with no Edge-specific branching; it also happens to run unmodified in Chrome if ever needed. No backend service in v1.

## 2. Architecture

```
┌─────────────────────────┐     ┌───────────────────────────┐
│   Popup UI (popup.html) │     │  Keyboard shortcut          │
│   profile switcher +    │     │  (chrome.commands,           │
│   "Autofill this page"  │     │   default Ctrl/Cmd+Shift+F)  │
└───────────┬──────────────┘     └───────────┬───────────────────┘
            │ chrome.runtime.sendMessage      │ chrome.commands.onCommand
            └────────────────┬─────────────────┘
                              │
                ┌─────────────▼──────────────┐
                │  Background Service         │  ← shared runAutofill(): loads synonyms,
                │  Worker (background.js)     │     two-stage injection, storage access
                └─────────────┬───────────────┘
                              │ chrome.scripting.executeScript
                ┌─────────────▼──────────────┐
                │  Content Script              │  ← DOM field detection, field mapping,
                │  (content.js)                │    fill execution, review-overlay injection
                └─────────────┬───────────────┘
                              │ (fill complete — then, best-effort, if Sheets configured:)
                ┌─────────────▼──────────────┐     ┌──────────────────────────┐
                │  job-capture.js (content)    │────▶│  Google Sheets API         │
                │  generic title/description/  │     │  (integrations/            │
                │  link extraction             │     │   google-sheets.js)        │
                └───────────────────────────────┘     └──────────────────────────┘
                              │
                ┌─────────────▼──────────────┐
                │  Options Page                │  ← profile CRUD, resume upload/parse,
                │  (options.html)              │    Ollama + Google Sheets settings
                └───────────────────────────────┘

Storage: chrome.storage.local
  - profiles: { [profileId]: ProfileObject }
  - activeProfileId: string
  - siteOverrides: { [hostname]: FieldMappingOverride[] }
  - settings: { includeEEO: boolean, ollamaBaseUrl, ollamaModel, ollamaFieldMatchModel, fieldMatchMethod, googleSheetUrl, googleSheetTabName, googleOAuthClientId }
```

## 3. Components

### 3.1 Manifest (Manifest V3)
- `manifest_version: 3`
- `permissions`: `storage`, `activeTab`, `scripting`, `identity` (the last one for Google OAuth — see §3.8)
- `host_permissions`: `<all_urls>` (needed to run content script/autofill on arbitrary ATS domains) — scoped down later if we restrict to a site allowlist
- `action`: `default_popup: popup/popup.html` — clicking the icon opens the profile-switcher popup, as normal.
- `commands`: two independent `chrome.commands` keyboard shortcuts (both user-configurable at `edge://extensions/shortcuts`), neither of which triggers the other:
  - `autofill-page` (default `Ctrl+Shift+F` / `Cmd+Shift+F`) — calls `runAutofill()` only. Fills the form against the active profile, bypassing the popup entirely, no Sheets logging.
  - `log-job-to-sheet` (default `Ctrl+Shift+L` / `Cmd+Shift+L`) — calls `captureAndSaveJob()` only. Logs the current page to Sheets (if configured), without touching the form at all.

  Both coexist with the popup's own "Autofill this page" button, which still does the combined fill-then-log in one action (see §3.8) — three independent triggers total, not alternatives where adding one means removing another.
- `background`: service_worker background.js (module type)
- `content_scripts`: injected on-demand via `chrome.scripting.executeScript` from `background.js` (triggered by either the popup's message or the keyboard-shortcut command) rather than declarative `matches: ["<all_urls>"]`, to avoid running on every page and to keep the extension lean/less invasive.
- `options_page`: options.html — reachable via the popup's "Manage profiles" link, or the browser's automatic right-click-icon → "Options" menu item
- `key`: a fixed RSA public key (generated once, private key discarded — not needed again for local unpacked use) so the extension's ID stays the same (`ignhcekcmpbdpgeolbfnodlhigdfddee`) across every "Load unpacked"/reload. Without this, Chrome/Edge assigns a fresh random ID on some reload paths, which would invalidate the Google OAuth redirect URI (§3.8) every time. **Do not remove or regenerate this key** without re-registering the OAuth client's redirect URI against the new ID.
- No `oauth2` manifest block — that key is only read by `chrome.identity.getAuthToken()`, which this extension deliberately does not use (see §3.8: it's unsupported on Edge). The Google OAuth Client ID instead lives in `settings.googleOAuthClientId` (Options), passed at call time to `chrome.identity.launchWebAuthFlow()`.

### 3.2 Data model
```ts
interface Profile {
  id: string;
  name: string;
  personal: {
    firstName: string; lastName: string; email: string; phone: string;
    address?: { city: string; state: string; country: string; postalCode: string };
  };
  links: { linkedin?: string; github?: string; portfolio?: string; other?: string[] };
  experience: Array<{
    company: string; title: string; startDate: string; endDate: string | "Present";
    location?: string; description?: string;
  }>;
  education: Array<{
    school: string; degree: string; field: string; startDate: string; endDate: string;
  }>;
  projects: Array<{
    name: string; description: string; technologies: string[]; link: string;
    startDate: string; endDate: string;
  }>;
  skills: string[];
  workAuth: { authorizedToWork: boolean; requiresSponsorship: boolean };
  compensation?: { desiredSalary?: string; currency?: string };
  eeo?: { gender?: string; race?: string; veteranStatus?: string; disability?: string }; // opt-in only
  coverLetterBoilerplate?: string;
}

interface FieldMappingOverride {
  hostname: string;
  selector: string;
  profileField: string; // dot-path into Profile
}
```

### 3.3 Field detection (content script)
1. Query all `input`, `textarea`, `select`, and `[contenteditable]` elements within visible, non-disabled form containers.
2. For each field, gather signal: associated `<label>` text (via `for`/wrapping), `placeholder`, `aria-label`, `name`, `id`, nearby text nodes.
3. Normalize signal text (lowercase, strip punctuation) and match against a keyword/synonym dictionary per profile field (e.g. `["first name", "given name", "fname"]` → `personal.firstName`).
4. Score matches; only auto-fill above a confidence threshold, otherwise mark "ambiguous" for the review UI.
5. Check `siteOverrides[hostname]` first — explicit overrides always win over heuristic matches.
6. **Dedupe by profile field within the run**: the synonym dictionary only ever targets index `0` of repeatable sections (`experience.0.*`, `education.0.*` — there's no `experience.1.*`, deliberately out of scope, see PRD/CLAUDE.md). On a form with multiple repeated "Work Experience" blocks, every block's Company/Title/Date fields match the *same* profile field with equal confidence. Without a guard, the same job would get stamped into every block. `content.js` tracks a `usedProfileFields` Set and only fills the first matching element per profile field; later matches are left untouched and shown in the review panel as "skipped — already used for another field," with a "Fill anyway" override if duplicating really is what the user wants.

**Injection is two-stage, driven entirely by `background.js` — content.js never calls `chrome.runtime.getURL`/`fetch` for its own data.** `chrome.runtime.getURL()` called from *inside* an injected content script has been observed to intermittently return the placeholder `chrome-extension://invalid/` (reproduced on both `file://` and plain `http://` pages in testing), causing any `fetch()` of the extension's own bundled resources (e.g. `data/field-synonyms.json`) to fail with `TypeError: Failed to fetch` — even though `chrome.storage.local` calls succeeded fine in the same script. The fix: `background.js` (the service worker — a much more reliable extension context) loads `field-synonyms.json` itself, then injects in two steps:
1. `chrome.scripting.executeScript({ files: [field-matcher.js, filler.js, overlay.js, content.js] })` — this only *defines* `window.ResumeAutofillContent.run(synonyms)`, it doesn't execute the fill yet.
2. `chrome.scripting.executeScript({ func: (synonyms) => window.ResumeAutofillContent.run(synonyms), args: [synonyms] })` — invokes it, passing the already-loaded synonyms in via `args` rather than having the content script fetch them itself.

If any other extension-bundled JSON/data ever needs to reach a content script, follow this same pattern (load in `background.js`, pass via `args`) rather than adding another `chrome.runtime.getURL` call inside `content/*.js`.

### 3.3a Field matching method: three tiers
- **`settings.fieldMatchMethod`** (Options → "Field matching method") picks how `content/content.js`'s `main()` *identifies* which DOM element maps to which profile field. This setting only changes identification — actual filling always goes through the same `content/filler.js` regardless of method; the LLM never touches the DOM directly, it only returns `{ index, profileField }` pairs for `content.js` to act on. Three values:
  1. **`"traditional"`** (default): the keyword/synonym matcher (`content/field-matcher.js` against `data/field-synonyms.json`) decides every match, alone, exactly as described in §3.3 above. No network call of any kind, works fully offline. A below-threshold keyword guess is still shown as "ambiguous"; a field with zero keyword overlap at all is silently omitted from the review panel (avoids cluttering it with every unrelated input on the page — search boxes, filters, newsletter signups).
  2. **`"fallback"`**: runs the exact same keyword pass as `"traditional"` first — anything it confidently resolves is filled immediately, unchanged. Whatever's left over (no match, or below threshold) is then batched into a *second*, LLM-driven pass at the end. This is the middle ground: fast/offline for the fields the keyword matcher already handles well, LLM only spent on the leftovers. Fails soft and silently if no field-match model is configured or the call errors — this pass is a bonus on top of an already-complete keyword pass, so there's nothing broken to report; leftover fields simply keep whatever "ambiguous"/omitted state they'd have had under plain `"traditional"`.
  3. **`"slm"`** ("Full SLM/analyze"): the keyword matcher isn't consulted at all — every candidate field on the page is sent to the local LLM in one batched request, and its judgment is the sole source of truth for every match. Since choosing this mode is an explicit intent (not an opportunistic bonus like `"fallback"`), a missing model or a failed call is surfaced clearly on-page (e.g. "SLM field matching is selected but no model is configured") rather than failing silently.
- **Why three, not just traditional + SLM**: the keyword matcher only knows the exact phrasings baked into `data/field-synonyms.json` — a field labeled with genuinely different wording (e.g. "Where do you currently work" for company) scores 0 and would otherwise be invisible. `"fallback"` catches that class of miss while keeping the fast/offline path for everything else and degrading gracefully if the LLM isn't available. `"slm"` exists as a separate, stricter tier for deliberately analyzing/re-checking every field via the model rather than only patching gaps — useful for evaluating the LLM's matching quality in isolation, or for pages where the keyword matcher's fast-path guesses are themselves suspect.
- **Shared LLM plumbing** (used by both `"fallback"` and `"slm"`): `content.js` sends `chrome.runtime.sendMessage({ type: "RESOLVE_FIELDS_WITH_LLM", fields: [{index, signal}, ...] })` to `background.js` — a message round-trip (the same channel `popup.js` already uses to reach `background.js`), not a second `chrome.scripting.executeScript` injection. `signal` is the field's already-computed human-readable label. **Capped at 40 fields per request** (`MAX_LLM_FIELDS` in `content.js`) to bound prompt size/latency.
- **`background.js`'s handler** (`RESOLVE_FIELDS_WITH_LLM`): reads `settings.ollamaFieldMatchModel` — if blank, responds `{ matches: [] }` immediately with no network call. Otherwise builds `allowedPaths` from `data/field-synonyms.json`'s keys (excluding `eeo.*` unless `settings.includeEEO`, same opt-in gate as the keyword path), **then expands them** via `expandRepeatablePaths()` (see below), and calls `matchFieldsWithLlm(baseUrl, model, fields, allowedPaths)`. Any failure (Ollama unreachable, model error) is caught and responds `{ matches: [] }` — this handler itself never distinguishes `"fallback"` from `"slm"` callers; it's the caller's job (`content.js`) to decide how to react to an empty result.
- **Multi-entry experience/education for the LLM tiers** (`expandRepeatablePaths()` in `background.js`): `data/field-synonyms.json` only ever defines index `0` of repeatable sections — that's deliberately all the fast keyword matcher targets. But a real resume/application often has 2+ jobs or degrees, and a form can have multiple separate "Company"/"Title"/date blocks for them. Since the LLM tiers *can* reason about which block is which (given the right paths to choose from), `expandRepeatablePaths()` generates `experience.1.*`/`experience.2.*` and `education.1.*`/`education.2.*` variants from the index-0 base paths before sending them to the model (`MAX_REPEATABLE_INDEX = 2`, so indices 0-2 / up to 3 entries). The field-match prompt (`buildFieldMatchPrompt` in `parsing/ollama-client.js`) explicitly instructs the model to assign repeated groups of similarly-labeled fields to *different* indices in page order, with a worked example, rather than collapsing every occurrence onto index 0 — without both the expanded paths and this instruction, a second job's fields had no way to ever be assigned anywhere but index 0, which is exactly what was observed happening (a second job's fields kept getting the same, most-recent job's data, even via "Fill anyway", since that button just re-fills the same already-resolved `profileField`).
- **`"fallback"` mode also routes confident-but-duplicate keyword matches through the LLM pass**, not just low-confidence ones. This matters specifically for the multi-entry case above: a second job's "Company" field scores a *confident* keyword match (its label is just "Company," identical to the first job's) — but to the *same* `experience.0.company` the first job already used. Without special-casing this, `content.js` would finalize it as "duplicate" immediately and never give the LLM (with its now-expanded index-1/2 paths) a chance to correctly reassign it. So: a confident match to an *already-used* profile field is queued into the same `pending` list as genuinely low-confidence/unmatched fields, specifically in `"fallback"` mode (`"traditional"` has no LLM pass to hand it to, so it still finalizes as duplicate immediately, unchanged). If the LLM pass still can't resolve it, it falls back to showing either "ambiguous" (never used) or "skipped — duplicate" (still used), whichever is now accurate.
- **`parsing/ollama-client.js`'s `matchFieldsWithLlm`**: same `chatJson` machinery as `parseResume` (streamed, `think: false`, no `num_ctx` override — see §3.6), reusing a factored-out helper both functions share. Uses a much smaller `num_predict` cap (4096 vs. 65536) since the output is just a short list of index/path pairs, not a full resume. The prompt instructs the model to match by *meaning*, not just shared words, explains that repeated groups of similar fields should be assigned to successive indices (0, 1, 2...) in page order rather than all collapsing to index 0, and to respond with `{ "matches": [{ "index": 0, "profileField": "..." }] }`, omitting fields with no reasonable match rather than forcing one. Note: the `"index"` in a match refers to which *input field* it's about (position in the list sent to the model) — unrelated to any number inside `"profileField"` (which refers to which repeated-section slot, e.g. `experience.1`). **Every returned match is validated before use** — `index` must be one that was actually sent, `profileField` must be exactly one of the (expanded) allowed paths — anything else (hallucinated index, invented path) is silently dropped. Never trust the model to only return what was asked for.
- **A dedicated, separate model setting** (`settings.ollamaFieldMatchModel`, Options → "Field-match model") from resume parsing's `settings.ollamaModel`, since the two have very different latency requirements (every autofill vs. an occasional resume upload). Both share the same `settings.ollamaBaseUrl`.
- **Applying results**: each returned match is filled the same way as a keyword match — subject to the *same* `usedProfileFields` dedupe (an LLM match resolving to an already-used profile field is marked "skipped — duplicate," not filled twice; this check happens *before* the AI-matched check in `content/overlay.js`'s rendering, so a duplicate never incorrectly shows as "filled"). Successfully-filled LLM matches get `aiMatched: true` on their result, rendered as "(AI-matched)" instead of a numeric confidence percentage — the keyword matcher's score doesn't apply here. If `"slm"` mode resolves zero fields at all, `content.js` shows a clear "the local model couldn't resolve any fields on this page" message rather than an empty/confusing review panel.

### 3.4 Fill execution
- Set `.value` via the native property setter (bypass React's overridden setter) then dispatch `input` and `change` events with `bubbles: true`, so React/Vue-controlled forms register the change:
  ```js
  const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  nativeInputValueSetter.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
  ```
- For `<select>`, set `.value` and dispatch `change`; if no exact option match, pick closest by normalized string match (`findBestTextMatch` in `content/filler.js`, shared with the ARIA combobox path below).
- For custom dropdown/autocomplete widgets (common in Workday, also seen elsewhere): rather than a site-specific adapter, `content/filler.js` detects the **ARIA combobox pattern** generically (`role="combobox"` or `aria-haspopup="listbox"`, a W3C-standardized interaction pattern, not a per-site guess) via `isAriaCombobox()`/`fillAriaCombobox()`. The fill sequence: focus + click to open the widget, type into it if it's a real `<input>` (reuses the native-setter approach to trigger the site's own filtering), poll (up to 2s) for its associated listbox (`aria-controls`/`aria-owns`, falling back to the most-recently-opened `[role="listbox"]` in the document) to render `[role="option"]` children, then click the best text match. `fillField()` is therefore `async` — `content/content.js`'s fill loop and the review overlay's "Fill anyway" re-fill both `await` it. This approach was chosen over building the (not-yet-existing) `adapters/` registry with exact Workday selectors, since Workday's rendered DOM couldn't be inspected directly (pure client-side SPA — the raw HTML has no form fields at all) to verify exact attribute names, and the ARIA pattern is standards-based rather than guessed. If a real Workday widget turns out to use non-standard markup instead of proper ARIA roles, this won't reach it and exact-selector adapter work becomes necessary instead — unverified as of this writing, pending live testing.

### 3.5 Site adapters
- `adapters/greenhouse.js`, `adapters/lever.js`, `adapters/workday.js`, etc. Each exports `{ matches(hostname), fieldMap, customFillHandlers }`.
- Adapter registry in content.js picks the matching adapter by hostname; falls back to `adapters/generic.js` heuristics otherwise.

### 3.6 Resume parsing (Phase 2 — implemented via local Ollama)
- **PDF text extraction**: `parsing/pdf-text.js` uses a vendored, unmodified `pdf.js` build (`lib/vendor/pdfjs/`, no CDN) to extract plain text client-side. No network involved in this step. DOCX is not yet supported.
- **Structured extraction**: rather than regex/heading heuristics, extracted text is sent to a **user-configured local or LAN Ollama server** (`parsing/ollama-client.js`, default `http://localhost:11434`) via `POST /api/chat` with `stream: true`, `format: "json"`, `think: false`, `options.num_predict: 65536`, `keep_alive: 0`, and a schema-describing system prompt requiring verbatim (not summarized/paraphrased) extraction. This is a deliberate, scoped exception to the "no network calls" default — see `CLAUDE.md`'s non-negotiable constraints for the exact boundary (local/LAN only, explicit user action only, never a cloud endpoint).
- **`think: false`**: reasoning-capable models stream their internal chain-of-thought as a separate `message.thinking` field, which `ollama-client.js` never reads. Without disabling it, that reasoning can consume the entire `num_predict` budget before any `message.content` is emitted — reproduced live: a thinking-enabled model used 1025 tokens (mostly duplicated reasoning) on a trivial resume and never reached the JSON content, hitting `done_reason: "length"` with **zero output** even though `num_ctx`/`num_predict` were both generous. With `think: false` the same request used 186 tokens and went straight to content (~5x fewer tokens, ~5x faster). Models that don't support `think` simply ignore the field. `parseResume()`'s stream reader only ever accumulates `message.content`, never `message.thinking`, as a defensive backstop even if a model ignores the flag.
- **Markdown-fence stripping**: `parseModelResponse()` strips a leading/trailing ` ```json ... ``` ` wrapper before `JSON.parse`, since `format: "json"` doesn't universally prevent every model from occasionally wrapping output in a code fence (observed live on an otherwise-valid response).
- **Do not set `options.num_ctx`**: it was briefly set to a hardcoded `8192` to work around models that default to a small context window, but this is wrong — `num_ctx` overrides whatever context window the server/model is already configured with, per request. A user with a larger context window already configured (e.g. 65536) would get silently capped down to whatever we hardcoded, which is worse than not setting it. Context window sizing is the user's/server's decision (via the model's Modelfile `PARAMETER num_ctx` or Ollama's own defaults), not something this extension should second-guess. If a resume genuinely doesn't fit, the fix is a shorter resume or the user increasing their own Ollama config — not us overriding it downward.
- **Streaming, not blocking**: the response is streamed and read as newline-delimited JSON chunks rather than awaited as a single `stream: false` response. Local model inference (especially larger models, and especially with grammar-constrained `format: "json"` decoding) can take tens of seconds to minutes; without streaming, `options.js` has no way to distinguish "working normally" from "hung," so it surfaces elapsed time and characters-generated via an `onProgress` callback as chunks arrive. Streamed chunks are also checked for an `error` field and a non-`"stop"` `done_reason`, surfacing Ollama-side failures (model load failure, context window exceeded, etc.) instead of a generic "no content" error. `num_predict: 65536` (matched to a 64k context window) caps worst-case generation length as a backstop against a runaway/looping model, without acting as a real-world bottleneck — with `think: false` disabling reasoning overhead, actual generations land far below this.
- **`keep_alive: 0`**: unloads the model from memory (RAM/VRAM) as soon as the parse request completes, instead of Ollama's default 5-minute keep-alive. Resume parsing is a rare, one-off action — there's no benefit to holding a multi-GB model resident afterward, and this frees that memory back up immediately for other uses.
- **Ollama's origin allowlist**: Ollama rejects requests whose `Origin` header doesn't match its `OLLAMA_ORIGINS` allowlist (confirmed empirically: a request with `Origin: chrome-extension://...` gets HTTP 403 against a default Ollama install, while the same request with no Origin header succeeds). This is unrelated to the extension's own CORS/host_permissions setup — it's Ollama-side. See `docs/RUNBOOK.md` §6 for the `OLLAMA_ORIGINS` fix.
- **Why an extension page, not a content script**: `fetch()` to the Ollama server runs from `options.js` (an extension page). Extension pages bypass CORS for origins covered by `host_permissions` (already `<all_urls>` in `manifest.json`), so no CORS configuration is required on the Ollama server. A content script would not have this exemption.
- **Merge, don't overwrite**: the LLM's JSON output is passed through `parsing/profile-merge.js` (`mergeParsedIntoProfile`), a pure function that defensively coerces/skips malformed fields and overlays only the fields the LLM actually returned onto the existing profile — fields it can't know about (work authorization, compensation, EEO) are left untouched. The merged result populates the on-screen form for review; nothing is written to storage until the user clicks "Save profile."
- **Complete extraction, not just the most recent entry**: the prompt asks for *every* experience, education, and projects entry found in the resume (not just the first), and `mergeParsedIntoProfile` merges the full arrays rather than a single entry. The Options UI (`options/options.js`) renders each array via a shared `createRepeatableList` helper — one "Add"/"Remove"-capable list per section (experience, education, projects) — rather than fixed single-entry fields, so nothing beyond entry 0 gets silently dropped on save. When adding another repeatable profile section in the future, reuse `createRepeatableList` rather than hand-rolling another one.
- **Failure mode**: if the Ollama server is unreachable or returns non-JSON content, `ollama-client.js` throws a descriptive error that `options.js` surfaces inline — the manual form remains fully usable regardless.
- **Model discovery**: `listModels()` calls `GET /api/tags` to populate a model dropdown in Options, so the user doesn't have to type an exact model name.

### 3.7 Review UI
- Injected overlay (shadow DOM to avoid CSS collisions with host page) listing: field label, filled value, confidence, source (profile field / override), with inline edit and re-fill.
- `content/overlay.js` also exposes `showToast(message, variant)` — a smaller, auto-dismissing (4s) on-page confirmation, positioned to the left of the review panel so the two don't overlap if both are showing. Used by `background.js`'s `showToast(tabId, message, variant)` helper to surface Google Sheets results directly on the page (not just the popup's status line or the toolbar badge): green for a successful save, amber for "not configured" (only shown when the user explicitly triggered logging via the `log-job-to-sheet` shortcut — the combined popup-button path stays silent on this state, matching its existing "skip quietly if unconfigured" behavior), red for a real failure. `background.js` re-injects `overlay.js` unconditionally before calling this, since the caller may not have gone through the fill flow (which is what normally loads it) — e.g. the log-only shortcut never calls `runAutofill`.
- `content/overlay.js` also exposes `showConfirm(message) -> Promise<boolean>` — an on-page Yes/No dialog (same shadow-DOM pattern), used before adding a duplicate job-log entry (see §3.8's duplicate detection). Auto-resolves to `false` (skip) after 30 seconds if the user doesn't respond, rather than leaving the calling `chrome.scripting.executeScript` await hanging indefinitely.

### 3.8 Google Sheets job logging
- **Trigger**: two paths. (1) The popup's "Autofill this page" button — `background.js` calls `runAutofill(tabId)` first (must succeed), then best-effort calls `captureAndSaveJob(tabId)`; a Sheets failure is caught, logged, and surfaced as a soft status (not thrown back as an autofill failure). (2) The independent `log-job-to-sheet` keyboard shortcut — calls `captureAndSaveJob(tabId)` directly, with no dependency on `runAutofill` at all; this lets you log a job you haven't filled yet (or don't intend to fill), or fill without logging via the separate `autofill-page` shortcut.
- **Config gate**: `captureAndSaveJob` reads `settings.googleSheetUrl`/`settings.googleSheetTabName`/`settings.googleOAuthClientId`; if any is unset, it returns `{ saved: false }` immediately with no network call at all — this is the normal "not configured" state, not an error.
- **Column layout — fixed, matches the user's sheet exactly**: `Company | Role | JD | Applied Date | Status | Job Link` (columns A-F). `Applied Date` (today's date, `YYYY-MM-DD`) and `Status` (always `"Applied"`) are **not** scraped from the page — `background.js`'s `captureAndSaveJob()` generates them at the moment of autofill, since that's when the "application" event happens. Company/Role/JD/Link come from `content/job-capture.js`. If the sheet's column order ever changes, update both `appendJobRow`'s row-building in `integrations/google-sheets.js` and this doc together — there's no header-name lookup, it's a fixed positional mapping.
- **Extraction**: `content/job-capture.js` (separate injection from the fill content scripts, only when Sheets is configured). First checks for **Schema.org `JobPosting` JSON-LD** (`<script type="application/ld+json">`) — most ATS/job-board platforms embed this for Google for Jobs SEO, and it's a far more reliable, purpose-built source than any DOM heuristic when present (`hiringOrganization.name` → Company, `title` → Role, `description` → JD, HTML-stripped). Falls back to heuristics per field when JSON-LD is absent or a field is missing from it:
  - **Role**: page's first `<h1>` (fallback: splits `document.title` on `" at "`/`" - "`/`" | "` and takes the role-side, fallback: full `document.title`).
  - **Company**: `<meta property="og:site_name">` if present (fallback: the company-side of the same `document.title` split used for Role, fallback: first URL path segment for known ATS hosts — `greenhouse.io`/`lever.co`/`ashbyhq.com`/`myworkdayjobs.com` all put the company slug there, e.g. `boards.greenhouse.io/<company>/...` — humanized via hyphen→space + title-case, fallback: left blank — genuinely unknown on custom/unrecognized page layouts).
  - **JD (description)**: largest text block inside `<main>`/`[role="main"]`/`<article>` if present (fallback: largest block anywhere, fallback: `<meta name="description">`), capped at **45000** characters (Sheets cell limit is 50k — a full JD including company blurb, responsibilities, requirements, benefits, and legal boilerplate can easily exceed a few thousand characters; the original 5000-char cap was truncating real content mid-sentence). Converted from HTML to plain text via `htmlToStructuredText()`, which inserts real `\n` characters after block elements (`<p>`, `<div>`, headings, etc.) and prefixes `<li>` items with `- ` before flattening — plain `.textContent` alone (the original implementation) concatenates every text node with **zero** separators, silently collapsing a multi-paragraph, bulleted JD into one run-on sentence. Google Sheets cells render embedded `\n` as real line breaks (word-wrapped, multi-line), so this is sufficient for the sheet to actually display the structure.
  - **Job Link**: `location.href`.
  - Still no bespoke per-site adapter in this pass — the JSON-LD path covers a large fraction of ATS platforms out of the box since it's a shared standard, and the ATS-URL-path fallback covers several more specifically for Company; expect occasional blank Company on custom/unrecognized page layouts with neither signal.
- **Auth**: `integrations/google-sheets.js`'s `getAccessToken(clientId)` uses `chrome.identity.launchWebAuthFlow()` — **not** `chrome.identity.getAuthToken()`. The latter is Chrome-only (confirmed live: `getAuthToken` fails on Microsoft Edge with "This API is not supported on Microsoft Edge"). `launchWebAuthFlow` is the standard cross-browser WebExtensions identity API. It constructs a Google OAuth 2.0 implicit-flow (`response_type=token`) authorization URL using `chrome.identity.getRedirectURL()` as the redirect URI, tries a silent (`interactive: false`) attempt first to reuse an existing session, and falls back to an interactive sign-in popup if that fails. The access token is parsed out of the redirect URL's `#access_token=...` fragment — no client secret is ever needed or handled, matching the implicit flow's design for public clients that can't keep a secret. Requires a **"Web application"**-type OAuth client (not "Chrome Extension") registered in Google Cloud Console with the exact redirect URI — see §3.1/RUNBOOK §3.
  - **Do not add `prompt: "consent"` (or any `prompt` param) to the auth URL.** This was a real bug: `prompt: "consent"` forces Google to show the consent UI on *every* request, including `interactive: false` ones — but Chrome/Edge refuses to show any UI at all when `interactive: false`, so with that flag set the silent attempt can never succeed, permanently forcing the interactive popup on every single call. Omitting `prompt` lets Google ask for consent once and silently reuse the existing grant/session afterward, which is what makes the silent-first path in `getAccessToken` actually work.
  - **Token caching**: `getAccessToken` caches `{ token, expiresAt }` in `chrome.storage.session` (not `chrome.storage.local` — session storage clears on browser close and is never treated as profile data) keyed by `googleSheetsAccessToken`, checked before running any auth flow at all. This matters specifically because `background.js` is an MV3 service worker that gets killed and respawned frequently on idle — a plain in-memory/module-level cache would be wiped on every respawn, effectively re-running the OAuth flow (silent or not) on nearly every autofill. `chrome.storage.session` survives service-worker respawns within the same browser session, so a token is reused for its actual lifetime (~1 hour, minus a 1-minute expiry buffer) rather than re-fetched every call.
- **Write**: `appendJobRow(clientId, spreadsheetId, tabName, { company, role, jd, appliedDate, status, link })` — `POST https://sheets.googleapis.com/v4/spreadsheets/{id}/values/{tabName}:append?valueInputOption=USER_ENTERED` against range `A:F`, row `[company, role, jd, appliedDate, status, link]` (that exact order — see column layout above). Tab names containing non-alphanumeric characters (spaces, etc.) are single-quoted per A1 notation before URL-encoding.
- **Duplicate detection**: before appending, `captureAndSaveJob()` calls `jobLinkExists(clientId, spreadsheetId, tabName, link)` — a `GET` on column `F:F` (Job Link), checking for an exact string match against the current page's URL (not normalized; differing query strings/tracking params on an otherwise-identical posting won't match). If found, it injects `content/overlay.js`'s `showConfirm()` — an on-page Yes/No dialog ("This job is already in your sheet. Add another entry anyway?"), not `window.confirm()` (an intrusive native dialog that blocks the page and can get auto-suppressed by the browser after repeated use). Choosing "Skip", or not responding within 30 seconds (auto-skip, favoring the safer default), returns `{ saved: false, skippedDuplicate: true }` without appending; choosing "Add anyway" proceeds with the normal append.
- **Sheet ID parsing**: `extractSpreadsheetId(urlOrId)` accepts either a full Sheets URL (`.../d/<id>/edit...`) or a bare ID, via regex — pure and unit-tested (`tests/google-sheets.test.mjs`).
- **Test connection**: Options' "Test connection" button calls `testConnection(clientId, spreadsheetId, tabName)`, a `GET` against `A1` of the configured tab — confirms both auth and that the tab name resolves, before the user relies on it during a real application.

## 4. Tech stack
- Vanilla JS (ES modules for `options/`/`popup/`/`lib/`/`parsing/`/`integrations/`; classic UMD-lite scripts for `content/`), HTML, CSS — no framework, no bundler for v1.
- `pdf.js` vendored locally for PDF text extraction (`lib/vendor/pdfjs/`, no CDN — Manifest V3 CSP disallows remote-hosted code). DOCX parsing (`mammoth` or similar) not yet built.
- No backend, no analytics/telemetry. Two scoped cloud exceptions: `parsing/ollama-client.js` talks to a user-configured **local/LAN Ollama server only** (§3.6); `integrations/google-sheets.js` talks to the **Google Sheets API only, for job title/description/link, only when configured** (§3.8). See `CLAUDE.md` for the exact boundary of both.

## 5. Storage & privacy
- `chrome.storage.local` only. No `chrome.storage.sync` (avoids syncing sensitive PII through Google's infra) unless user explicitly opts in later.
- No network requests from the extension except (a) the explicit, user-triggered local-Ollama resume-parse call (§3.6), and (b) the Google Sheets append call during autofill, only when a sheet is configured (§3.8) — verified via CSP (`content_security_policy` in manifest disallows remote script execution) and manual network-tab check during QA (confirm outgoing requests only ever target the configured Ollama address or `sheets.googleapis.com`).
- **Profile/resume data never reaches Google.** Only page-derived job metadata (company, role, JD, link) plus two extension-generated fields (applied date, status) are sent to Sheets — the Sheets integration has no access to `Profile` data at all; `captureAndSaveJob()` in `background.js` never passes profile fields into `appendJobRow()`.
- EEO/demographic fields disabled by default; user must explicitly enable in settings before they populate or fill.

## 6. Testing strategy
- Manual QA checklist against a fixed set of target sites (see Runbook) each release.
- Unit tests (plain Node + a lightweight test runner, e.g. `node --test`) for the field-matching heuristic and data model validation — these don't need a browser.
- No automated E2E in v1 (Puppeteer-based E2E against live ATS demo/sandbox pages is a Phase 3+ stretch goal, since ATS demo environments are unreliable to script against).

## 7. Security considerations
- Content script must not `eval()` or inject remote scripts (CSP-compliant).
- Sanitize any text pulled from the page before rendering in the review overlay (avoid XSS via `textContent`, never `innerHTML` with page-derived text).
- Resume PDF text extraction happens fully client-side. The extracted text is transmitted only to the user-configured local/LAN Ollama endpoint, only on explicit "Parse with Ollama" click — never automatically, never to a third-party/cloud host.
- The Google Sheets OAuth token (`chrome.identity.launchWebAuthFlow`) is scoped to exactly `https://www.googleapis.com/auth/spreadsheets` — no broader Google account access is requested. It's cached in `chrome.storage.session` (cleared automatically on browser close), never in `chrome.storage.local` — it doesn't persist beyond the browser session and is never treated as part of the extension's durable profile data.
- `manifest.json`'s `key` field (and the extension ID it produces) is not a secret — it's fine for it to be visible in the repo. The corresponding *private* key was discarded after generation and is not needed again for local unpacked use.

## 8. Directory structure
```
resume_autofill/
├── manifest.json
├── background.js       # runAutofill() + captureAndSaveJob(), triggered by popup message or keyboard-shortcut command
├── popup/
│   ├── popup.html
│   ├── popup.js
│   └── popup.css
├── options/
│   ├── options.html
│   ├── options.js
│   └── options.css
├── content/
│   ├── content.js
│   ├── overlay.js
│   ├── filler.js
│   ├── field-matcher.js
│   └── job-capture.js   # generic job title/description/link extraction, only injected when Sheets is configured
├── adapters/            # Phase 3, not yet built
│   ├── generic.js
│   ├── greenhouse.js
│   ├── lever.js
│   └── workday.js
├── parsing/
│   ├── pdf-text.js      # PDF -> plain text, via vendored pdf.js
│   ├── ollama-client.js # talks to local Ollama only
│   └── profile-merge.js # pure: merges LLM-parsed fields onto a Profile
├── integrations/
│   └── google-sheets.js # Sheets API v4 client, OAuth via chrome.identity
├── lib/
│   ├── storage.js
│   └── vendor/pdfjs/    # vendored pdf.js build, see VENDORED.md
├── data/
│   └── field-synonyms.json
├── tests/
├── docs/
│   ├── PRD.md
│   ├── TRD.md
│   ├── RUNBOOK.md
└── CLAUDE.md
```
