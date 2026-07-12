import { storage } from "../lib/storage.js";
import { extractTextFromPdf } from "../parsing/pdf-text.js";
import { listModels, parseResume } from "../parsing/ollama-client.js";
import { mergeParsedIntoProfile } from "../parsing/profile-merge.js";
import { extractSpreadsheetId, testConnection as testSheetsConnection } from "../integrations/google-sheets.js";

const profileListEl = document.getElementById("profile-list");
const newProfileBtn = document.getElementById("new-profile-btn");
const includeEEOCheckbox = document.getElementById("include-eeo");
const eeoFieldset = document.getElementById("eeo-fieldset");
const emptyState = document.getElementById("empty-state");
const importSection = document.getElementById("import-section");
const form = document.getElementById("profile-form");
const deleteBtn = document.getElementById("delete-profile-btn");
const saveStatus = document.getElementById("save-status");

const ollamaBaseUrlInput = document.getElementById("ollama-base-url");
const ollamaModelSelect = document.getElementById("ollama-model");
const ollamaFieldMatchModelSelect = document.getElementById("ollama-field-match-model");
const fieldMatchMethodRadios = document.querySelectorAll('input[name="field-match-method"]');
const ollamaTestBtn = document.getElementById("ollama-test-btn");
const ollamaStatus = document.getElementById("ollama-status");
const resumeFileInput = document.getElementById("resume-file-input");
const parseResumeBtn = document.getElementById("parse-resume-btn");
const importStatus = document.getElementById("import-status");

const sheetsClientIdInput = document.getElementById("sheets-client-id");
const sheetsUrlInput = document.getElementById("sheets-url");
const sheetsTabNameInput = document.getElementById("sheets-tab-name");
const sheetsTestBtn = document.getElementById("sheets-test-btn");
const sheetsStatus = document.getElementById("sheets-status");

let currentProfileId = null;
let extractedResumeText = null;

const experienceList = createRepeatableList({
  containerEl: document.getElementById("experience-list"),
  addBtnEl: document.getElementById("add-experience-btn"),
  fieldConfig: [
    { key: "company", label: "Company" },
    { key: "title", label: "Title" },
    { key: "startDate", label: "Start date", placeholder: "MM/YYYY" },
    { key: "endDate", label: "End date", placeholder: "MM/YYYY or Present" },
    { key: "location", label: "Location" },
    { key: "description", label: "Description", type: "textarea" },
  ],
  emptyEntry: { company: "", title: "", startDate: "", endDate: "", location: "", description: "" },
});

const educationList = createRepeatableList({
  containerEl: document.getElementById("education-list"),
  addBtnEl: document.getElementById("add-education-btn"),
  fieldConfig: [
    { key: "school", label: "School" },
    { key: "degree", label: "Degree" },
    { key: "field", label: "Field of study" },
    { key: "startDate", label: "Start date", placeholder: "MM/YYYY" },
    { key: "endDate", label: "End date", placeholder: "MM/YYYY" },
  ],
  emptyEntry: { school: "", degree: "", field: "", startDate: "", endDate: "" },
});

const projectsList = createRepeatableList({
  containerEl: document.getElementById("projects-list"),
  addBtnEl: document.getElementById("add-project-btn"),
  fieldConfig: [
    { key: "name", label: "Name" },
    { key: "link", label: "Link" },
    { key: "startDate", label: "Start date", placeholder: "MM/YYYY" },
    { key: "endDate", label: "End date", placeholder: "MM/YYYY" },
    { key: "technologies", label: "Technologies (comma-separated)", array: true },
    { key: "description", label: "Description", type: "textarea" },
  ],
  emptyEntry: { name: "", description: "", technologies: [], link: "", startDate: "", endDate: "" },
});

const FIELD_MAP = {
  "f-name": "name",
  "f-firstName": "personal.firstName",
  "f-lastName": "personal.lastName",
  "f-email": "personal.email",
  "f-phone": "personal.phone",
  "f-city": "personal.address.city",
  "f-state": "personal.address.state",
  "f-country": "personal.address.country",
  "f-postalCode": "personal.address.postalCode",
  "f-linkedin": "links.linkedin",
  "f-github": "links.github",
  "f-portfolio": "links.portfolio",
  "f-desiredSalary": "compensation.desiredSalary",
  "f-eeo-gender": "eeo.gender",
  "f-eeo-race": "eeo.race",
  "f-eeo-veteranStatus": "eeo.veteranStatus",
  "f-eeo-disability": "eeo.disability",
  "f-coverLetterBoilerplate": "coverLetterBoilerplate",
};

// Generic repeatable-entry list (used for experience, education, projects) — renders
// N fieldsets from an in-memory array, "Add" appends an entry, each row has a
// "Remove" button. Input edits mutate the array in place via closures, so
// getEntries() just returns the current state (filtered of fully-blank rows)
// rather than needing to re-parse the DOM on save.
function createRepeatableList({ containerEl, addBtnEl, fieldConfig, emptyEntry }) {
  let entries = [];

  function render() {
    containerEl.textContent = "";
    entries.forEach((entry, index) => {
      const wrapper = document.createElement("div");
      wrapper.className = "repeatable-entry";

      const grid = document.createElement("div");
      grid.className = "grid-2";

      for (const field of fieldConfig) {
        const label = document.createElement("label");
        label.textContent = field.label;
        const input = document.createElement(field.type === "textarea" ? "textarea" : "input");
        if (field.type === "textarea") {
          input.rows = 4; // default (2 rows) truncates multi-line bulleted descriptions
        } else {
          input.type = "text";
        }
        if (field.placeholder) input.placeholder = field.placeholder;
        input.value = field.array ? (entry[field.key] || []).join(", ") : entry[field.key] || "";
        input.addEventListener("input", () => {
          entry[field.key] = field.array
            ? input.value.split(",").map((s) => s.trim()).filter(Boolean)
            : input.value;
        });
        label.appendChild(input);
        grid.appendChild(label);
      }
      wrapper.appendChild(grid);

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "remove-entry-btn";
      removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", () => {
        entries.splice(index, 1);
        render();
      });
      wrapper.appendChild(removeBtn);

      containerEl.appendChild(wrapper);
    });
  }

  addBtnEl.addEventListener("click", () => {
    entries.push({ ...emptyEntry });
    render();
  });

  return {
    setEntries(newEntries) {
      entries = (newEntries || []).map((e) => ({ ...emptyEntry, ...e }));
      render();
    },
    getEntries() {
      return entries.filter((entry) =>
        Object.values(entry).some((v) => (Array.isArray(v) ? v.length > 0 : String(v || "").trim()))
      );
    },
  };
}

function getPath(obj, path) {
  return path.split(".").reduce((acc, key) => (acc == null ? acc : acc[key]), obj);
}

function setPath(obj, path, value) {
  const keys = path.split(".");
  let node = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    if (node[key] == null) node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

async function renderProfileList() {
  const [profiles, active] = await Promise.all([storage.getProfiles(), storage.getActiveProfile()]);
  const entries = Object.values(profiles);
  profileListEl.textContent = "";

  for (const profile of entries) {
    const li = document.createElement("li");
    li.textContent = profile.name;
    li.dataset.id = profile.id;
    if (active && active.id === profile.id) li.classList.add("active");
    li.addEventListener("click", () => selectProfile(profile.id));
    profileListEl.appendChild(li);
  }

  if (!currentProfileId && entries.length > 0) {
    currentProfileId = entries[0].id;
  }
}

function fillFormFromProfile(profile) {
  emptyState.classList.add("hidden");
  importSection.classList.remove("hidden");
  form.classList.remove("hidden");

  for (const [inputId, path] of Object.entries(FIELD_MAP)) {
    const el = document.getElementById(inputId);
    if (!el) continue;
    el.value = getPath(profile, path) ?? "";
  }

  experienceList.setEntries(profile.experience || []);
  educationList.setEntries(profile.education || []);
  projectsList.setEntries(profile.projects || []);

  document.getElementById("f-skills").value = (profile.skills || []).join(", ");

  document.getElementById("f-authorizedToWork").checked = Boolean(profile.workAuth?.authorizedToWork);
  document.getElementById("f-requiresSponsorship").checked = Boolean(profile.workAuth?.requiresSponsorship);
}

async function selectProfile(id) {
  currentProfileId = id;
  const profile = await storage.getProfile(id);
  await storage.setActiveProfile(id);
  if (profile) fillFormFromProfile(profile);
  await renderProfileList();
}

newProfileBtn.addEventListener("click", async () => {
  const name = prompt("Profile name?", "New Profile");
  if (!name) return;
  const profile = await storage.createProfile(name);
  await selectProfile(profile.id);
});

deleteBtn.addEventListener("click", async () => {
  if (!currentProfileId) return;
  if (!confirm("Delete this profile? This cannot be undone.")) return;
  await storage.deleteProfile(currentProfileId);
  currentProfileId = null;
  form.classList.add("hidden");
  importSection.classList.add("hidden");
  emptyState.classList.remove("hidden");
  await renderProfileList();
});

function populateModelSelect(selectEl, models, preferredModel) {
  selectEl.textContent = "";
  const blankOption = document.createElement("option");
  blankOption.value = "";
  blankOption.textContent = selectEl === ollamaFieldMatchModelSelect ? "(disabled)" : "";
  selectEl.appendChild(blankOption);
  for (const name of models) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    selectEl.appendChild(option);
  }
  if (preferredModel && models.includes(preferredModel)) {
    selectEl.value = preferredModel;
  }
}

async function refreshOllamaModels(baseUrl, { preferredModel, preferredFieldMatchModel } = {}) {
  const models = await listModels(baseUrl);
  populateModelSelect(ollamaModelSelect, models, preferredModel);
  populateModelSelect(ollamaFieldMatchModelSelect, models, preferredFieldMatchModel);
  return models;
}

ollamaTestBtn.addEventListener("click", async () => {
  const baseUrl = ollamaBaseUrlInput.value.trim() || "http://localhost:11434";
  ollamaStatus.textContent = "Connecting...";
  try {
    const settings = await storage.getSettings();
    const models = await refreshOllamaModels(baseUrl, {
      preferredModel: settings.ollamaModel,
      preferredFieldMatchModel: settings.ollamaFieldMatchModel,
    });
    await storage.setSettings({ ollamaBaseUrl: baseUrl });
    ollamaStatus.textContent = models.length
      ? `Connected — ${models.length} model(s) found.`
      : "Connected, but no models are installed (try `ollama pull <model>`).";
  } catch (error) {
    ollamaStatus.textContent = `Connection failed: ${error.message}`;
  }
});

ollamaModelSelect.addEventListener("change", async () => {
  await storage.setSettings({ ollamaModel: ollamaModelSelect.value });
});

ollamaFieldMatchModelSelect.addEventListener("change", async () => {
  await storage.setSettings({ ollamaFieldMatchModel: ollamaFieldMatchModelSelect.value });
});

for (const radio of fieldMatchMethodRadios) {
  radio.addEventListener("change", async () => {
    if (radio.checked) await storage.setSettings({ fieldMatchMethod: radio.value });
  });
}

sheetsClientIdInput.addEventListener("change", async () => {
  await storage.setSettings({ googleOAuthClientId: sheetsClientIdInput.value.trim() });
});

sheetsUrlInput.addEventListener("change", async () => {
  await storage.setSettings({ googleSheetUrl: sheetsUrlInput.value.trim() });
});

sheetsTabNameInput.addEventListener("change", async () => {
  await storage.setSettings({ googleSheetTabName: sheetsTabNameInput.value.trim() });
});

sheetsTestBtn.addEventListener("click", async () => {
  const clientId = sheetsClientIdInput.value.trim();
  const url = sheetsUrlInput.value.trim();
  const tabName = sheetsTabNameInput.value.trim();
  const spreadsheetId = extractSpreadsheetId(url);

  if (!clientId) {
    sheetsStatus.textContent = "Enter your Google OAuth Client ID first (see the Runbook for setup).";
    return;
  }
  if (!spreadsheetId) {
    sheetsStatus.textContent = "Enter a valid Google Sheets URL (or bare spreadsheet ID) first.";
    return;
  }
  if (!tabName) {
    sheetsStatus.textContent = "Enter the worksheet (tab) name first.";
    return;
  }

  sheetsStatus.textContent = "Connecting... (a Google sign-in popup may appear)";
  try {
    await storage.setSettings({ googleOAuthClientId: clientId, googleSheetUrl: url, googleSheetTabName: tabName });
    await testSheetsConnection(clientId, spreadsheetId, tabName);
    sheetsStatus.textContent = "Connected — ready to log jobs to this sheet.";
  } catch (error) {
    sheetsStatus.textContent = `Connection failed: ${error.message}`;
  }
});

resumeFileInput.addEventListener("change", async () => {
  extractedResumeText = null;
  parseResumeBtn.disabled = true;
  const file = resumeFileInput.files[0];
  if (!file) return;

  importStatus.textContent = "Reading PDF...";
  try {
    const arrayBuffer = await file.arrayBuffer();
    extractedResumeText = await extractTextFromPdf(arrayBuffer);
    importStatus.textContent = extractedResumeText.trim()
      ? "PDF read. Click \"Parse with Ollama\" to extract profile fields."
      : "Could not find any text in that PDF (it may be a scanned image).";
    parseResumeBtn.disabled = !extractedResumeText.trim();
  } catch (error) {
    importStatus.textContent = `Could not read PDF: ${error.message}`;
  }
});

parseResumeBtn.addEventListener("click", async () => {
  if (!currentProfileId || !extractedResumeText) return;

  const settings = await storage.getSettings();
  if (!settings.ollamaModel) {
    importStatus.textContent = "Select an Ollama model above (click \"Test connection\" first).";
    return;
  }

  parseResumeBtn.disabled = true;
  const startedAt = Date.now();
  importStatus.textContent = "Connecting to Ollama...";
  // Ollama streams tokens as they're generated; without live feedback a slower
  // model (larger size, or JSON-grammar-constrained decoding) looks hung even
  // when it's progressing normally, so surface elapsed time + output length.
  const tick = setInterval(() => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    importStatus.textContent = `Parsing with Ollama... ${seconds}s elapsed`;
  }, 1000);

  try {
    const parsed = await parseResume(settings.ollamaBaseUrl, settings.ollamaModel, extractedResumeText, {
      onProgress: (charCount) => {
        const seconds = Math.round((Date.now() - startedAt) / 1000);
        importStatus.textContent = `Parsing with Ollama... ${seconds}s elapsed, ${charCount} characters generated`;
      },
    });
    const profile = await storage.getProfile(currentProfileId);
    const merged = mergeParsedIntoProfile(profile, parsed);
    fillFormFromProfile(merged);
    importStatus.textContent = "Parsed. Review the fields below, then click \"Save profile\" — nothing is saved yet.";
  } catch (error) {
    importStatus.textContent = `Parsing failed: ${error.message}`;
  } finally {
    clearInterval(tick);
    parseResumeBtn.disabled = false;
  }
});

includeEEOCheckbox.addEventListener("change", async () => {
  await storage.setSettings({ includeEEO: includeEEOCheckbox.checked });
  eeoFieldset.classList.toggle("hidden", !includeEEOCheckbox.checked);
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentProfileId) return;

  const profile = await storage.getProfile(currentProfileId);
  if (!profile) return;

  for (const [inputId, path] of Object.entries(FIELD_MAP)) {
    const el = document.getElementById(inputId);
    if (!el) continue;
    setPath(profile, path, el.value);
  }

  profile.experience = experienceList.getEntries();
  profile.education = educationList.getEntries();
  profile.projects = projectsList.getEntries();

  profile.skills = document
    .getElementById("f-skills")
    .value.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  profile.workAuth = {
    authorizedToWork: document.getElementById("f-authorizedToWork").checked,
    requiresSponsorship: document.getElementById("f-requiresSponsorship").checked,
  };

  await storage.saveProfile(profile);
  saveStatus.textContent = "Saved.";
  setTimeout(() => (saveStatus.textContent = ""), 2000);
  await renderProfileList();
});

async function init() {
  const settings = await storage.getSettings();
  includeEEOCheckbox.checked = settings.includeEEO;
  eeoFieldset.classList.toggle("hidden", !settings.includeEEO);
  ollamaBaseUrlInput.value = settings.ollamaBaseUrl;
  for (const radio of fieldMatchMethodRadios) {
    radio.checked = radio.value === settings.fieldMatchMethod;
  }
  sheetsClientIdInput.value = settings.googleOAuthClientId;
  sheetsUrlInput.value = settings.googleSheetUrl;
  sheetsTabNameInput.value = settings.googleSheetTabName;

  await renderProfileList();
  if (currentProfileId) {
    const profile = await storage.getProfile(currentProfileId);
    if (profile) fillFormFromProfile(profile);
  }

  // Best-effort: populate the model dropdown if Ollama happens to already be
  // reachable, but never block init on it (server may not be running yet).
  try {
    await refreshOllamaModels(settings.ollamaBaseUrl, {
      preferredModel: settings.ollamaModel,
      preferredFieldMatchModel: settings.ollamaFieldMatchModel,
    });
  } catch {
    // silent — user can click "Test connection" once Ollama is running
  }
}

init();
