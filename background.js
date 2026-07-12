// Two ways to trigger autofill:
// - The popup's "Autofill this page" button (sends AUTOFILL_ACTIVE_TAB below):
//   fills the form AND best-effort logs the job to Google Sheets in one action,
//   for when you want to see/switch the active profile first.
// - The "autofill-page" keyboard shortcut (default Ctrl+Shift+F / Cmd+Shift+F,
//   configurable at edge://extensions/shortcuts): fills the form ONLY, no
//   popup needed.
// A third, independent trigger — the "log-job-to-sheet" keyboard shortcut
// (default Ctrl+Shift+L / Cmd+Shift+L) — logs the current page to Sheets ONLY,
// without touching the form at all. This lets you fill and log independently
// from the keyboard (e.g. log a job you're not ready to fill yet, or fill
// without logging), while the popup keeps the original combined convenience.

import { storage } from "./lib/storage.js";
import { extractSpreadsheetId, appendJobRow, jobLinkExists } from "./integrations/google-sheets.js";
import { matchFieldsWithLlm } from "./parsing/ollama-client.js";

const CONTENT_FILES = [
  "content/field-matcher.js",
  "content/filler.js",
  "content/overlay.js",
  "content/content.js",
];

const JOB_CAPTURE_FILES = ["content/overlay.js", "content/job-capture.js"];
const OVERLAY_FILES = ["content/overlay.js"];

// Loaded here (service-worker context) rather than inside the injected content
// script — chrome.runtime.getURL()/fetch() of the extension's own bundled files
// has proven unreliable from within some content-script execution contexts
// (observed failing with "chrome-extension://invalid/" even on plain http:// pages),
// while it works reliably from the background service worker.
async function loadFieldSynonyms() {
  const url = chrome.runtime.getURL("data/field-synonyms.json");
  const response = await fetch(url);
  return response.json();
}

// Brief badge feedback for the keyboard-shortcut path, which has no popup UI to
// show status in (the popup button path shows status in the popup itself instead).
function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

// On-page confirmation for Google Sheets results — mirrors the on-page review
// overlay already shown for autofill (content/overlay.js's showOverlay), so a
// successful/failed sheet save is visible on the page itself, not just in the
// popup's status line or the toolbar badge. Re-injects overlay.js unconditionally
// (idempotent — just (re)defines window.ResumeAutofillOverlay) since the caller
// may not have gone through runAutofill/captureAndSaveJob's own injection yet
// (e.g. the log-job-to-sheet shortcut's "not configured" early-return path).
async function showToast(tabId, message, variant) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: OVERLAY_FILES });
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (msg, v) => window.ResumeAutofillOverlay.showToast(msg, v),
      args: [message, variant],
    });
  } catch (error) {
    console.error("Resume Autofill: could not show on-page confirmation —", error);
  }
}

async function runAutofill(tabId) {
  const synonyms = await loadFieldSynonyms();

  // Stage 1: inject the shared utility files + content.js. content.js only
  // defines window.ResumeAutofillContent.run() here, it doesn't execute yet.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: CONTENT_FILES,
  });

  // Stage 2: invoke it, passing the synonyms loaded above via `args` — this
  // avoids the content script needing chrome.runtime.getURL/fetch at all.
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (synonymsArg) => window.ResumeAutofillContent.run(synonymsArg),
    args: [synonyms],
  });
}

// Best-effort, non-blocking: logs the current page's job info to the user's
// configured Google Sheet, matching its exact column order: Company | Role |
// JD | Applied Date | Status | Job Link. Never throws back into the autofill
// flow — autofill having already succeeded must not be undone by this failing.
// Returns { saved: boolean, skippedDuplicate?: boolean } so callers can surface
// it if useful. Before adding, checks the Job Link column for an existing entry
// with the same URL — if found, asks on-page (showConfirm) rather than silently
// duplicating or silently skipping; if the user doesn't respond within 30s, or
// chooses "Skip", the row is not added.
async function captureAndSaveJob(tabId) {
  const settings = await storage.getSettings();
  const spreadsheetId = extractSpreadsheetId(settings.googleSheetUrl);
  if (!spreadsheetId || !settings.googleSheetTabName || !settings.googleOAuthClientId) {
    return { saved: false }; // not configured — silently skip, this is a normal state
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: JOB_CAPTURE_FILES,
  });

  const [{ result: jobInfo }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => window.ResumeAutofillJobCapture.extractJobInfo(),
  });

  const alreadyLogged = await jobLinkExists(
    settings.googleOAuthClientId,
    spreadsheetId,
    settings.googleSheetTabName,
    jobInfo.link
  );

  if (alreadyLogged) {
    const [{ result: shouldAddAnyway }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () =>
        window.ResumeAutofillOverlay.showConfirm(
          "This job is already in your sheet. Add another entry anyway?"
        ),
    });
    if (!shouldAddAnyway) {
      return { saved: false, skippedDuplicate: true };
    }
  }

  // Applied Date and Status aren't scraped from the page — they're generated
  // here at the moment of autofill, since that's when the "application" happens.
  const row = {
    company: jobInfo.company,
    role: jobInfo.role,
    jd: jobInfo.description,
    appliedDate: new Date().toISOString().slice(0, 10), // YYYY-MM-DD, Sheets auto-recognizes as a date
    status: "Applied",
    link: jobInfo.link,
  };

  await appendJobRow(settings.googleOAuthClientId, spreadsheetId, settings.googleSheetTabName, row);
  return { saved: true };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// data/field-synonyms.json only ever defines index 0 of repeatable sections
// (experience.0.*, education.0.*) — that's deliberately all the fast keyword
// matcher targets (see CLAUDE.md). But the LLM tiers ("fallback"/"slm") can
// reason about multiple similar repeated blocks on a page (e.g. two "Company"/
// "Title"/dates sets for two different jobs), *if* we actually give it index
// 1/2 paths to choose from — without this, every occurrence could only ever
// be assigned to index 0, which is exactly why a second job kept landing on
// top of the first no matter what. 3 entries (indices 0-2) covers realistic
// resume history depth without an unbounded allowed-paths list.
const MAX_REPEATABLE_INDEX = 2;

function expandRepeatablePaths(basePaths) {
  const expanded = new Set(basePaths);
  for (const path of basePaths) {
    const match = path.match(/^(experience|education)\.0\.(.+)$/);
    if (!match) continue;
    const [, section, field] = match;
    for (let i = 1; i <= MAX_REPEATABLE_INDEX; i++) {
      expanded.add(`${section}.${i}.${field}`);
    }
  }
  return Array.from(expanded);
}

// Resolves a batch of fields via the local LLM field-match model — sent here via
// chrome.runtime.sendMessage from inside the injected content script
// (content/content.js), same pattern as the popup already uses to reach
// background.js, rather than a second executeScript round-trip. Used by both
// the "fallback" tier (leftover fields after the keyword pass) and the "slm"
// tier (every field on the page) — see content.js's comments for the full
// three-tier design. Silently returns no matches (not an error) if no
// field-match model is configured — content.js is responsible for deciding
// how to surface that (e.g. "slm" mode shows a clear message; it should never
// be a silent no-op when the user explicitly chose that mode).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "RESOLVE_FIELDS_WITH_LLM") return false;

  (async () => {
    try {
      const settings = await storage.getSettings();
      if (!settings.ollamaFieldMatchModel || !message.fields?.length) {
        sendResponse({ matches: [] });
        return;
      }

      const synonyms = await loadFieldSynonyms();
      const basePaths = Object.keys(synonyms).filter(
        (path) => settings.includeEEO || !path.startsWith("eeo.")
      );
      const allowedPaths = expandRepeatablePaths(basePaths);

      const matches = await matchFieldsWithLlm(
        settings.ollamaBaseUrl,
        settings.ollamaFieldMatchModel,
        message.fields,
        allowedPaths
      );
      sendResponse({ matches });
    } catch (error) {
      console.error("Resume Autofill: LLM field-match fallback failed —", error);
      sendResponse({ matches: [] }); // fail soft — those fields just stay ambiguous
    }
  })();

  return true; // keep sendResponse alive for the async work above
});

// Triggered by the popup's "Autofill this page" button.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "AUTOFILL_ACTIVE_TAB") return false;

  (async () => {
    try {
      const tab = await getActiveTab();
      if (!tab?.id) {
        sendResponse({ ok: false, error: "No active tab found." });
        return;
      }
      await runAutofill(tab.id);

      let jobSaved = false;
      let jobSaveError;
      try {
        const result = await captureAndSaveJob(tab.id);
        jobSaved = result.saved;
        if (jobSaved) {
          await showToast(tab.id, "Job saved to your Google Sheet.", "success");
        } else if (result.skippedDuplicate) {
          await showToast(tab.id, "Skipped — you chose not to add a duplicate entry.", "info");
        }
      } catch (error) {
        jobSaveError = String(error?.message || error);
        console.error("Resume Autofill: job save failed —", error);
        await showToast(tab.id, `Job not saved: ${jobSaveError}`, "error");
      }

      sendResponse({ ok: true, jobSaved, jobSaveError });
    } catch (error) {
      sendResponse({ ok: false, error: String(error?.message || error) });
    }
  })();

  return true; // keep sendResponse alive for the async work above
});

// Both keyboard shortcuts have no popup involved, so feedback is the toolbar
// badge instead of a status line. They're fully independent of each other —
// triggering one never triggers the other.
chrome.commands.onCommand.addListener(async (command) => {
  const tab = await getActiveTab();
  if (!tab?.id) return;

  if (command === "autofill-page") {
    setBadge("…", "#2563eb");
    try {
      await runAutofill(tab.id);
      setBadge("");
    } catch (error) {
      setBadge("!", "#dc2626");
      console.error("Resume Autofill: autofill failed —", error);
      setTimeout(() => setBadge(""), 4000);
    }
    return;
  }

  if (command === "log-job-to-sheet") {
    setBadge("…", "#2563eb");
    try {
      const { saved, skippedDuplicate } = await captureAndSaveJob(tab.id);
      if (saved) {
        setBadge("✓", "#16a34a");
        await showToast(tab.id, "Job saved to your Google Sheet.", "success");
      } else if (skippedDuplicate) {
        setBadge("?", "#d97706");
        await showToast(tab.id, "Skipped — you chose not to add a duplicate entry.", "info");
      } else {
        // Not configured — a normal state, not an error, but the user explicitly
        // asked for this action via the shortcut, so say so rather than going silent.
        setBadge("?", "#d97706");
        console.warn("Resume Autofill: Google Sheets isn't configured — nothing was logged. Set it up in Options.");
        await showToast(tab.id, "Google Sheets isn't configured yet — set it up in Options.", "info");
      }
      setTimeout(() => setBadge(""), 3000);
    } catch (error) {
      setBadge("!", "#dc2626");
      console.error("Resume Autofill: job save failed —", error);
      await showToast(tab.id, `Job not saved: ${String(error?.message || error)}`, "error");
      setTimeout(() => setBadge(""), 4000);
    }
  }
});
