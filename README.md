# Job App Autofill

A personal-use Microsoft Edge (Manifest V3, Chromium) extension that autofills job application forms from a locally-stored profile — built manually or parsed from an uploaded resume via a local LLM. All data stays on your machine; the only network calls are to a local/LAN Ollama server you configure yourself, and optionally the Google Sheets API for job-application tracking.

## Features

- **Autofill job application forms** — detects and fills text fields, dropdowns, checkboxes, and custom ARIA-combobox widgets (e.g. Workday-style pickers) from a stored profile.
- **Multiple profiles** — switch between different profiles (e.g. different roles/focus areas) from the toolbar popup.
- **Resume parsing via local LLM** — upload a PDF resume and parse it into a structured profile using a locally-running [Ollama](https://ollama.com) model. Nothing leaves your machine; parsed data is always shown for review before saving, never auto-saved.
- **Three field-matching tiers** — choose the trade-off between speed and coverage:
  - `traditional` (default): fast local keyword matching only, zero network calls.
  - `fallback`: keyword matching first, then a local LLM resolves whatever it couldn't confidently match.
  - `slm`: a local LLM matches every field itself.
- **Multi-entry support** — correctly distributes multiple work experience / education entries across repeated form blocks (e.g. "Job 1", "Job 2") rather than stamping the same entry into every block.
- **Optional Google Sheets logging** — automatically append applied jobs (Company, Role, JD, Applied Date, Status, Job Link) to a Google Sheet, with duplicate-entry detection. Fully optional and independent of autofill.
- **No auto-submit** — the extension only fills forms; it never submits/applies on your behalf.
- **EEO/demographic fields are opt-in and off by default.**

## Install (unpacked, no build step)

1. Clone this repo.
2. Open `edge://extensions`, enable **Developer mode**.
3. Click **Load unpacked** and select the repo folder.
4. Pin the extension icon in the toolbar.

See [`docs/RUNBOOK.md`](docs/RUNBOOK.md) for full setup (including optional Ollama and Google Sheets configuration), debugging tips, and the manual QA checklist.

## Usage

- **Popup button** ("Autofill this page") — fills the form and logs to Sheets together (if configured).
- **`Ctrl+Shift+F` / `Cmd+Shift+F`** — fills the form only.
- **`Ctrl+Shift+L` / `Cmd+Shift+L`** — logs the current job to Sheets only, without touching the form.

After filling, a review panel appears listing every field matched, its confidence, and a "Fill anyway" option for anything skipped or ambiguous — nothing is applied silently without visibility into what happened.

## Documentation

| Doc | Contents |
|---|---|
| [`docs/PRD.md`](docs/PRD.md) | Product scope, user stories |
| [`docs/TRD.md`](docs/TRD.md) | Architecture, data model, fill mechanics, testing strategy |
| [`docs/RUNBOOK.md`](docs/RUNBOOK.md) | Local setup, debugging, QA checklist, release steps |
| [`CLAUDE.md`](CLAUDE.md) | Engineering conventions, non-negotiable constraints, and a log of real bugs/trade-offs behind non-obvious code decisions |

## Architecture at a glance

- `background.js` — service worker: message/command routing, storage access, orchestrates autofill and Sheets logging.
- `content/` — injected on-demand into the active tab: field detection (`field-matcher.js`), fill execution (`filler.js`), the on-page review overlay (`overlay.js`), and orchestration (`content.js`).
- `popup/` — toolbar popup UI.
- `options/` — profile CRUD, resume import, settings, Google Sheets configuration.
- `parsing/` — PDF text extraction (via vendored [pdf.js](lib/vendor/pdfjs/VENDORED.md)), Ollama client, resume-to-profile merge logic.
- `integrations/google-sheets.js` — Google Sheets API client (OAuth via `chrome.identity.launchWebAuthFlow()`, required for Edge compatibility).
- `data/field-synonyms.json` — the keyword-matching synonym dictionary.

Vanilla JS (ES modules), no bundler, no framework — "Load unpacked" stays the entire dev workflow.

## Privacy

No data leaves your machine except:
1. To a **local/LAN Ollama server you configure** (default `http://localhost:11434`) — for resume parsing and/or field matching, both explicitly opt-in.
2. To the **Google Sheets API**, only if you configure Sheets logging, and only for job metadata (never your profile/resume data).

See the "Non-negotiable constraints" section of [`CLAUDE.md`](CLAUDE.md) for the exact, enforced scope of both.

## License

[MIT](LICENSE)
