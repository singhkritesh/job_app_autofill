import { storage } from "../lib/storage.js";

const profileSelect = document.getElementById("profile-select");
const autofillBtn = document.getElementById("autofill-btn");
const statusEl = document.getElementById("status");
const shortcutHintEl = document.getElementById("shortcut-hint");
const openOptionsLink = document.getElementById("open-options");

function setStatus(text) {
  statusEl.textContent = text;
}

async function populateProfiles() {
  const [profiles, active] = await Promise.all([storage.getProfiles(), storage.getActiveProfile()]);
  const entries = Object.values(profiles);

  profileSelect.textContent = "";

  if (entries.length === 0) {
    const option = document.createElement("option");
    option.textContent = "No profiles yet";
    option.value = "";
    profileSelect.appendChild(option);
    profileSelect.disabled = true;
    autofillBtn.disabled = true;
    setStatus("Create a profile first — click \"Manage profiles\" below.");
    return;
  }

  profileSelect.disabled = false;
  autofillBtn.disabled = false;
  setStatus("");

  for (const profile of entries) {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = profile.name;
    if (active && active.id === profile.id) option.selected = true;
    profileSelect.appendChild(option);
  }
}

async function showShortcutHint() {
  const commands = await chrome.commands.getAll();
  const autofillCommand = commands.find((c) => c.name === "autofill-page");
  shortcutHintEl.textContent = autofillCommand?.shortcut
    ? `Tip: press ${autofillCommand.shortcut} on any page to autofill without opening this popup.`
    : "Tip: assign a keyboard shortcut at edge://extensions/shortcuts to autofill without opening this popup.";
}

profileSelect.addEventListener("change", async () => {
  await storage.setActiveProfile(profileSelect.value);
});

autofillBtn.addEventListener("click", async () => {
  setStatus("Filling...");
  autofillBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: "AUTOFILL_ACTIVE_TAB" });
    if (response?.ok) {
      let text = "Done — check the review panel on the page.";
      if (response.jobSaved) text += " Job saved to your sheet.";
      else if (response.jobSaveError) text += ` (Job not saved: ${response.jobSaveError})`;
      setStatus(text);
    } else {
      setStatus(response?.error || "Autofill failed.");
    }
  } catch (error) {
    setStatus(String(error?.message || error));
  } finally {
    autofillBtn.disabled = false;
  }
});

openOptionsLink.addEventListener("click", (event) => {
  event.preventDefault();
  chrome.runtime.openOptionsPage();
});

populateProfiles();
showShortcutHint();
