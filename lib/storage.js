// Thin wrapper over chrome.storage.local. No network code belongs in this file —
// it is the sole write path for profile data and must stay local-only.

const KEYS = {
  PROFILES: "profiles",
  ACTIVE_PROFILE_ID: "activeProfileId",
  SITE_OVERRIDES: "siteOverrides",
  SETTINGS: "settings",
};

const DEFAULT_SETTINGS = {
  includeEEO: false,
  ollamaBaseUrl: "http://localhost:11434",
  ollamaModel: "",
  ollamaFieldMatchModel: "",
  // "traditional" (keyword matching only), "fallback" (keyword matching, then a
  // local LLM second pass for whatever it couldn't confidently resolve), or
  // "slm" (a local LLM matches every field by itself, keyword matcher unused).
  fieldMatchMethod: "traditional",
  googleSheetUrl: "",
  googleSheetTabName: "",
  googleOAuthClientId: "",
};

function emptyProfile(id, name) {
  return {
    id,
    name,
    personal: { firstName: "", lastName: "", email: "", phone: "", address: null },
    links: { linkedin: "", github: "", portfolio: "", other: [] },
    experience: [],
    education: [],
    projects: [],
    skills: [],
    workAuth: { authorizedToWork: true, requiresSponsorship: false },
    compensation: { desiredSalary: "", currency: "" },
    eeo: { gender: "", race: "", veteranStatus: "", disability: "" },
    coverLetterBoilerplate: "",
  };
}

async function getAll() {
  const result = await chrome.storage.local.get([
    KEYS.PROFILES,
    KEYS.ACTIVE_PROFILE_ID,
    KEYS.SITE_OVERRIDES,
    KEYS.SETTINGS,
  ]);
  return {
    profiles: result[KEYS.PROFILES] || {},
    activeProfileId: result[KEYS.ACTIVE_PROFILE_ID] || null,
    siteOverrides: result[KEYS.SITE_OVERRIDES] || {},
    settings: { ...DEFAULT_SETTINGS, ...(result[KEYS.SETTINGS] || {}) },
  };
}

async function getProfiles() {
  const { profiles } = await getAll();
  return profiles;
}

async function getProfile(id) {
  const profiles = await getProfiles();
  return profiles[id] || null;
}

async function saveProfile(profile) {
  const profiles = await getProfiles();
  profiles[profile.id] = profile;
  await chrome.storage.local.set({ [KEYS.PROFILES]: profiles });
  return profile;
}

async function createProfile(name) {
  const id = `profile_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const profile = emptyProfile(id, name || "New Profile");
  await saveProfile(profile);
  const { activeProfileId } = await getAll();
  if (!activeProfileId) {
    await setActiveProfile(id);
  }
  return profile;
}

async function deleteProfile(id) {
  const state = await getAll();
  delete state.profiles[id];
  await chrome.storage.local.set({ [KEYS.PROFILES]: state.profiles });
  if (state.activeProfileId === id) {
    const remainingIds = Object.keys(state.profiles);
    await setActiveProfile(remainingIds[0] || null);
  }
}

async function getActiveProfile() {
  const { profiles, activeProfileId } = await getAll();
  if (!activeProfileId) return null;
  return profiles[activeProfileId] || null;
}

async function setActiveProfile(id) {
  await chrome.storage.local.set({ [KEYS.ACTIVE_PROFILE_ID]: id });
}

async function getSettings() {
  const { settings } = await getAll();
  return settings;
}

async function setSettings(partial) {
  const settings = await getSettings();
  const next = { ...settings, ...partial };
  await chrome.storage.local.set({ [KEYS.SETTINGS]: next });
  return next;
}

async function getSiteOverrides(hostname) {
  const { siteOverrides } = await getAll();
  return siteOverrides[hostname] || [];
}

export const storage = {
  KEYS,
  emptyProfile,
  getAll,
  getProfiles,
  getProfile,
  saveProfile,
  createProfile,
  deleteProfile,
  getActiveProfile,
  setActiveProfile,
  getSettings,
  setSettings,
  getSiteOverrides,
};
