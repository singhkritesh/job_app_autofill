# PRD — Resume Autofill Extension (Microsoft Edge)

## 1. Problem
Filling out job application forms is repetitive: the same name, contact info, work history, education, and links get retyped across dozens of ATS platforms (Greenhouse, Lever, Workday, etc.) and custom career pages. This is slow and error-prone.

## 2. Goal
A Microsoft Edge extension (Chromium, Manifest V3) that autofills job application forms using data the user has either (a) uploaded as a resume (PDF/DOCX, parsed into structured fields) or (b) entered directly into a preconfigured profile — with the user able to review and edit before and after autofill.

## 3. Non-goals
- Not a job-board scraper or job-application-submission bot (no auto-submit).
- Not a resume builder/formatter.
- Not multi-user / team software — single local user only, v1.
- No auto-application to jobs without explicit user action per page.

## 4. Target user
The primary user is the extension's owner (personal-use tool), applying to multiple jobs across different ATS platforms and wanting to save time on repetitive form filling.

## 5. Core user stories
1. As a user, I can upload my resume (PDF/DOCX) and have it parsed into a structured profile (name, contact, experience, education, skills, links).
2. As a user, I can manually create/edit a profile of preconfigured data (including fields a resume wouldn't have, e.g. work authorization, salary expectations, EEO answers).
3. As a user, I can maintain multiple profiles (e.g. "Default", "Frontend roles") and choose which one is active.
4. As a user, on any job application page, I can click the extension icon and then "Autofill this page" in the popup (switching profiles first if needed), or press a keyboard shortcut to fill directly against my already-active profile without opening the popup — both detect fillable fields and autofill them.
5. As a user, I can review a summary of what was filled/skipped before or after autofill, and manually correct any field.
6. As a user, unmapped or low-confidence fields are highlighted rather than silently left blank or wrongly filled.
7. As a user, my data stays local to my browser — nothing is sent to a third-party server without explicit opt-in.
8. As a user, I can configure a Google Sheet (URL + worksheet/tab name) so that when I autofill via the popup button, that job's company/role/JD/link are automatically logged as a new row — giving me a running application tracker without manual copy-pasting. If I haven't configured a sheet, autofill works exactly as before with no attempt to log anything.
9. As a user, I have separate keyboard shortcuts for autofilling the form and for logging the current job to my sheet, so I can trigger either independently — e.g. log a job I'm not ready to fill out yet, or fill without logging.

## 6. Functional requirements
- **Profile management**: create, edit, delete, duplicate, switch-active profile. Fields include: personal info, contact, links (LinkedIn/GitHub/portfolio), work experience (repeatable — add/remove any number of entries), education (repeatable), projects (repeatable — name, description, technologies, link, dates), skills, EEO/demographic (optional, off by default), work authorization, compensation expectations, cover-letter boilerplate.
- **Resume import**: upload a PDF resume; text is extracted client-side and parsed into profile fields by a local Ollama model (user-configured base URL and model, default `http://localhost:11434`) — extracting *every* experience, education, and project entry found, not just the most recent one; user reviews/edits/confirms before saving — nothing is auto-saved. DOCX not yet supported.
- **Field detection**: content script scans the current page's form fields (input, textarea, select, contenteditable, custom widgets) and infers semantic meaning from labels, placeholders, `name`/`id` attributes, and ARIA attributes.
- **Field mapping**: match detected fields to profile fields via a heuristic/rules engine; support per-site manual override that is remembered.
- **Field matching method toggle, three tiers**: users choose between **Traditional** (fast, offline, keyword/synonym matching only — the default), **Fallback** (traditional matching first, then a local LLM second pass for whatever it couldn't confidently resolve), and **Full SLM/analyze** (a local Ollama model identifies every field's match on its own, keyword matching not used at all). The LLM tiers are configured separately from resume-parsing's model since they run on every autofill and benefit from a small/fast model (e.g. `gemma4:e2b-mlx`). The LLM's role is strictly to *identify* which field maps to which profile field; the actual filling mechanism (native-setter + event dispatch, ARIA combobox handling) is identical across all three tiers. AI-matched fields are marked as such in the review panel rather than shown identically to a keyword match.
- **Autofill execution**: fill matched fields, dispatch proper input/change events so frameworks (React-controlled forms) register the value.
- **Review UI**: post-fill on-page overlay panel listing what was filled, skipped, or ambiguous, with inline correction.
- **Site-specific adapters**: prioritized support for top ATS platforms (Greenhouse, Lever, Workday, iCIMS) with tailored selectors, falling back to generic heuristics elsewhere.
- **Job application logging**: best-effort extraction of company, role, and job description from the current page (generic heuristics — `JobPosting` JSON-LD if present, else `<meta property="og:site_name">`/`<h1>`/`<title>` splitting/ATS-URL-path parsing, largest main-content text block), appended as a row to a user-configured Google Sheet via the Sheets API in a fixed column layout: `Company | Role | JD | Applied Date | Status | Job Link`. Applied Date (today) and Status ("Applied") are generated at save time, not scraped. Triggered either alongside autofill (popup button — fill then log) or independently (the `log-job-to-sheet` keyboard shortcut — log only, no fill). Skipped silently if no sheet is configured when triggered via the popup; never blocks or fails the autofill itself if logging fails.
- **Duplicate prevention**: before adding a row, checks the sheet's Job Link column for an existing entry with the same URL. If found, asks on-page (an on-screen Yes/No prompt, not the browser's native confirm dialog) whether to add another entry anyway — defaults to skipping if left unanswered for 30 seconds, so a forgotten prompt doesn't silently keep duplicating.
- **Privacy**: all profile/resume data stored locally (`chrome.storage.local`); the only network calls the extension ever makes are (a) to the user-configured local/LAN Ollama server during an explicit "Parse with Ollama" action, and (b) to the Google Sheets API to log the job row above, only when a sheet is configured and only as part of an explicit user action (popup button or the dedicated shortcut) — never a cloud endpoint for profile/resume data, never automatic beyond those two explicitly-scoped paths.

## 7. Success metrics
- Time-to-fill a standard application drops from ~5-10 min manual to <1 min with review.
- >80% of common fields (name, email, phone, links, most recent role/company/dates, education) correctly auto-mapped on top 5 target ATS platforms.
- Zero data egress to any non-local/non-configured destination (verified: outgoing requests only target the configured Ollama address during resume import, and the Google Sheets API during autofill when a sheet is configured — no requests at all outside of those two flows).

## 8. Risks / open questions
- ATS platforms frequently change DOM structure — site adapters need maintenance.
- Some platforms actively block/obfuscate autofill (e.g. via randomized field names) — generic heuristics must degrade gracefully.
- Resume parsing accuracy depends on the local model chosen and resume formatting; scanned/image-only PDFs yield no extractable text.
- Requires the user to have Ollama installed and a model pulled locally — no cloud fallback by design; the manual profile form remains the fallback path.
- EEO/demographic fields are sensitive — must be explicit opt-in, never auto-shared, clearly labeled.
- Google Sheets logging requires a one-time Google Cloud OAuth client setup by the user — not self-service inside the extension, documented as a manual walkthrough in the Runbook.
- Job title/description extraction is generic-heuristic (page structure varies a lot across ATS sites) — expect some noisy/incomplete rows on unusual page layouts; no per-site tailoring in this pass.

## 9. Phasing
- **Phase 1 (MVP)**: manual profile entry, generic field-detection heuristics, local storage, popup-based trigger plus a keyboard-shortcut trigger, review UI. ✅ built.
- **Phase 2**: resume PDF upload + local-Ollama parsing into profile, review-before-save. ✅ built. DOCX support still open.
- **Phase 3**: site-specific adapters for top ATS platforms, per-site field-mapping memory.
- **Phase 4**: Google Sheets job-application logging alongside autofill. ✅ built.
- **Phase 5 (stretch)**: multiple profiles polish, cover-letter templating, analytics on fill success rate.
