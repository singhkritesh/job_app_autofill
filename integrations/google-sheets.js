// Writes job title/description/link rows to a user-configured Google Sheet via
// the Sheets API v4. This is a deliberate, scoped exception to the "no data
// egress" default — see CLAUDE.md's non-negotiable constraints. Only job
// metadata is ever sent here, never profile/resume data, and only as part of
// the same explicit autofill action, only when the user has configured a
// sheet URL + tab name.
//
// Auth: chrome.identity.launchWebAuthFlow(), NOT chrome.identity.getAuthToken().
// getAuthToken() relies on Chrome's built-in Google-account integration and is
// explicitly unsupported on Microsoft Edge ("This API is not supported on
// Microsoft Edge", confirmed live). launchWebAuthFlow() is the standard
// cross-browser WebExtensions identity API and works in both. This means the
// Google Cloud OAuth client must be type "Web application" (not "Chrome
// Extension"), with chrome.identity.getRedirectURL() registered as an
// authorized redirect URI, and the client ID lives in extension settings
// (Options), not manifest.json's oauth2 block (which only getAuthToken reads).

const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

// Accepts a full Sheets URL (https://docs.google.com/spreadsheets/d/<id>/edit#...)
// or a bare spreadsheet ID. Returns null if no ID could be found.
export function extractSpreadsheetId(urlOrId) {
  if (!urlOrId) return null;
  const trimmed = urlOrId.trim();
  const match = trimmed.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  // Bare ID: Sheets IDs are alphanumeric plus - and _, typically 40+ chars, no slashes.
  if (/^[a-zA-Z0-9-_]+$/.test(trimmed) && !trimmed.includes("/")) return trimmed;
  return null;
}

function buildAuthUrl(clientId, redirectUri) {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "token", // implicit flow — extensions can't hold a client secret
    redirect_uri: redirectUri,
    scope: SCOPE,
    // No `prompt` param here deliberately. `prompt: "consent"` forces Google to
    // show the consent screen on every single request — including
    // interactive:false attempts, which then have no choice but to fail
    // (Chrome/Edge won't show ANY UI when interactive is false), permanently
    // defeating the silent-reuse path below and forcing a visible sign-in
    // popup every time. Omitting it lets Google decide based on the existing
    // session/grant — consent is asked once, silently reused after.
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

function parseTokenResponseFromRedirect(redirectUrl) {
  const fragment = redirectUrl.split("#")[1] || "";
  const params = new URLSearchParams(fragment);
  const error = params.get("error");
  if (error) throw new Error(`Google sign-in was denied or failed: ${error}`);
  const token = params.get("access_token");
  if (!token) throw new Error("Google sign-in did not return an access token.");
  const expiresInSeconds = Number(params.get("expires_in")) || 3600;
  return { token, expiresAt: Date.now() + expiresInSeconds * 1000 };
}

function launchWebAuthFlow(url, interactive) {
  return new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow({ url, interactive }, (redirectUrl) => {
      if (chrome.runtime.lastError || !redirectUrl) {
        reject(new Error(chrome.runtime.lastError?.message || "Sign-in flow was cancelled."));
        return;
      }
      resolve(redirectUrl);
    });
  });
}

// chrome.storage.session persists across MV3 service-worker restarts within
// the same browser session (unlike a plain module-level variable, which would
// be wiped every time the service worker goes idle and respawns — which
// happens often, so without this every autofill would re-run the full OAuth
// flow even for a token that's still valid). Cleared automatically on browser
// close; never written to chrome.storage.local, so it doesn't persist beyond
// the session or get swept up in profile data.
const TOKEN_CACHE_KEY = "googleSheetsAccessToken";
const EXPIRY_BUFFER_MS = 60_000; // treat a token as expired 1 minute early to avoid edge-of-expiry failures

async function getCachedToken() {
  const { [TOKEN_CACHE_KEY]: cached } = await chrome.storage.session.get(TOKEN_CACHE_KEY);
  if (cached && cached.expiresAt > Date.now() + EXPIRY_BUFFER_MS) {
    return cached.token;
  }
  return null;
}

async function setCachedToken(token, expiresAt) {
  await chrome.storage.session.set({ [TOKEN_CACHE_KEY]: { token, expiresAt } });
}

export async function getAccessToken(clientId) {
  if (!clientId) {
    throw new Error("No Google OAuth Client ID configured — set one in Options first.");
  }

  const cached = await getCachedToken();
  if (cached) return cached;

  const redirectUri = chrome.identity.getRedirectURL();
  const authUrl = buildAuthUrl(clientId, redirectUri);

  // Try silently first (reuses an existing Google session/cookie without a
  // visible popup); fall back to an interactive prompt if that fails, which
  // is the normal path the first time or after the session/grant expires.
  let result;
  try {
    const redirectUrl = await launchWebAuthFlow(authUrl, false);
    result = parseTokenResponseFromRedirect(redirectUrl);
  } catch {
    const redirectUrl = await launchWebAuthFlow(authUrl, true);
    result = parseTokenResponseFromRedirect(redirectUrl);
  }

  await setCachedToken(result.token, result.expiresAt);
  return result.token;
}

function encodeRange(tabName, cellRange) {
  // Sheet/tab names containing spaces or special characters must be single-quoted
  // in A1 notation (e.g. 'My Sheet'!A1), then the whole range is URL-encoded.
  const needsQuoting = /[^A-Za-z0-9_]/.test(tabName);
  const quotedTab = needsQuoting ? `'${tabName.replace(/'/g, "''")}'` : tabName;
  return encodeURIComponent(`${quotedTab}!${cellRange}`);
}

async function sheetsRequest(spreadsheetId, tabName, cellRange, { method, query = "", body }, accessToken) {
  const range = encodeRange(tabName, cellRange);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}${query}`;
  const response = await fetch(url, {
    method,
    body,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    const message = errorBody?.error?.message || `${response.status} ${response.statusText}`;
    throw new Error(`Google Sheets API error: ${message}`);
  }

  return response.json();
}

// Confirms auth works and the tab name is valid before the user relies on it
// during a real application — used by the Options "Test connection" button.
export async function testConnection(clientId, spreadsheetId, tabName) {
  const accessToken = await getAccessToken(clientId);
  await sheetsRequest(spreadsheetId, tabName, "A1", { method: "GET" }, accessToken);
}

// Checks whether `link` already appears anywhere in column F (Job Link) of the
// sheet — used to prompt before adding a duplicate entry for the same posting.
// Exact string match against the full URL; not normalized (e.g. query-string
// tracking params would make two visits to "the same" posting look different).
export async function jobLinkExists(clientId, spreadsheetId, tabName, link) {
  if (!link) return false;
  const accessToken = await getAccessToken(clientId);
  const data = await sheetsRequest(spreadsheetId, tabName, "F:F", { method: "GET" }, accessToken);
  const values = data.values || [];
  return values.some((row) => row[0] === link);
}

// Column order matches the user's sheet exactly: Company | Role | JD | Applied Date | Status | Job Link.
export async function appendJobRow(
  clientId,
  spreadsheetId,
  tabName,
  { company, role, jd, appliedDate, status, link }
) {
  const accessToken = await getAccessToken(clientId);
  await sheetsRequest(
    spreadsheetId,
    tabName,
    "A:F",
    {
      method: "POST",
      query: ":append?valueInputOption=USER_ENTERED",
      body: JSON.stringify({
        values: [[company || "", role || "", jd || "", appliedDate || "", status || "", link || ""]],
      }),
    },
    accessToken
  );
}
