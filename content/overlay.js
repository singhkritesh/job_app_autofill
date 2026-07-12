// Shadow-DOM review overlay. Renders page-derived text via textContent only —
// never innerHTML — since this runs against arbitrary third-party pages.
// Browser-only (touches document/window) — attaches directly to window.
(function (root) {
const OVERLAY_HOST_ID = "resume-autofill-overlay-host";

function removeExistingOverlay() {
  const existing = document.getElementById(OVERLAY_HOST_ID);
  if (existing) existing.remove();
}

function showOverlay(results, { onRefill } = {}) {
  removeExistingOverlay();

  const host = document.createElement("div");
  host.id = OVERLAY_HOST_ID;
  host.style.position = "fixed";
  host.style.top = "16px";
  host.style.right = "16px";
  host.style.zIndex = "2147483647";
  document.body.appendChild(host);

  const shadow = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = `
    .panel { font-family: system-ui, sans-serif; font-size: 13px; width: 320px;
      max-height: 70vh; overflow-y: auto; background: #fff; color: #111;
      border: 1px solid #ddd; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,0.2); }
    .header { display: flex; justify-content: space-between; align-items: center;
      padding: 10px 12px; border-bottom: 1px solid #eee; font-weight: 600; }
    .close-btn { cursor: pointer; border: none; background: none; font-size: 16px; }
    ul { list-style: none; margin: 0; padding: 0; }
    li { padding: 8px 12px; border-bottom: 1px solid #f2f2f2; display: flex; flex-direction: column; gap: 2px; }
    .label { font-weight: 500; }
    .meta { color: #666; font-size: 11px; }
    .status-filled { color: #1a7f37; }
    .status-skipped { color: #999; }
    .status-ambiguous { color: #b45309; }
    .redo-btn { align-self: flex-start; margin-top: 4px; font-size: 11px; cursor: pointer;
      border: 1px solid #ccc; background: #fafafa; border-radius: 4px; padding: 2px 6px; }
  `;
  shadow.appendChild(style);

  const panel = document.createElement("div");
  panel.className = "panel";

  const header = document.createElement("div");
  header.className = "header";
  const title = document.createElement("span");
  title.textContent = `Resume Autofill — ${results.length} field(s)`;
  const closeBtn = document.createElement("button");
  closeBtn.className = "close-btn";
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", () => host.remove());
  header.appendChild(title);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  const list = document.createElement("ul");
  for (const result of results) {
    const li = document.createElement("li");

    const label = document.createElement("span");
    label.className = "label";
    label.textContent = result.label || "(unlabeled field)";
    li.appendChild(label);

    const meta = document.createElement("span");
    meta.className = `meta status-${result.status}`;
    const confidencePct = Math.round((result.confidence || 0) * 100);
    if (result.duplicate) {
      meta.textContent = `skipped — ${result.profileField} already used for another field`;
    } else if (result.aiMatched) {
      // No numeric confidence to show here — the LLM's match doesn't carry a
      // comparable score the way the keyword matcher's does.
      meta.textContent = `${result.status} — ${result.profileField} (AI-matched)`;
    } else {
      meta.textContent = `${result.status} — ${result.profileField || "no match"} (${confidencePct}%)`;
    }
    li.appendChild(meta);

    if ((result.status === "ambiguous" || result.duplicate) && onRefill) {
      const redoBtn = document.createElement("button");
      redoBtn.className = "redo-btn";
      redoBtn.textContent = "Fill anyway";
      redoBtn.addEventListener("click", () => onRefill(result));
      li.appendChild(redoBtn);
    }

    list.appendChild(li);
  }
  panel.appendChild(list);

  shadow.appendChild(panel);
}

const TOAST_HOST_ID = "resume-autofill-toast-host";
const TOAST_COLORS = {
  success: { bg: "#f0fdf4", border: "#16a34a", text: "#15803d" },
  error: { bg: "#fef2f2", border: "#dc2626", text: "#b91c1c" },
  info: { bg: "#fffbeb", border: "#d97706", text: "#b45309" },
};

// Lightweight, auto-dismissing on-page confirmation — used for Google Sheets
// job-log results (separate from the more detailed field-by-field review
// panel above, which is specific to the fill outcome). Stacks below the
// review overlay if both happen to be showing, rather than overlapping it.
function showToast(message, variant = "info", { durationMs = 4000 } = {}) {
  const existing = document.getElementById(TOAST_HOST_ID);
  if (existing) existing.remove();

  const colors = TOAST_COLORS[variant] || TOAST_COLORS.info;

  const host = document.createElement("div");
  host.id = TOAST_HOST_ID;
  host.style.position = "fixed";
  host.style.top = "16px";
  host.style.right = "352px"; // sits to the left of the 320px-wide review panel, avoids overlap
  host.style.zIndex = "2147483647";
  document.body.appendChild(host);

  const shadow = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = `
    .toast { font-family: system-ui, sans-serif; font-size: 13px; max-width: 280px;
      padding: 10px 12px; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,0.15);
      background: ${colors.bg}; border: 1px solid ${colors.border}; color: ${colors.text}; }
  `;
  shadow.appendChild(style);

  const toast = document.createElement("div");
  toast.className = "toast";
  toast.textContent = message;
  shadow.appendChild(toast);

  setTimeout(() => host.remove(), durationMs);
}

const CONFIRM_HOST_ID = "resume-autofill-confirm-host";
const CONFIRM_AUTO_SKIP_MS = 30000; // if the user never responds, default to "Skip" rather than hang forever

// On-page Yes/No confirmation, used before adding a duplicate job-log entry.
// Returns a Promise<boolean> — true if the user chose to proceed anyway, false
// if they chose to skip (including the auto-skip timeout). Deliberately not
// window.confirm(): that's an intrusive native dialog that blocks the page and
// can be suppressed by the browser after repeated use ("prevent this page from
// showing more dialogs"), which would silently break this feature.
function showConfirm(message) {
  const existing = document.getElementById(CONFIRM_HOST_ID);
  if (existing) existing.remove();

  return new Promise((resolve) => {
    const host = document.createElement("div");
    host.id = CONFIRM_HOST_ID;
    host.style.position = "fixed";
    host.style.top = "16px";
    host.style.right = "352px";
    host.style.zIndex = "2147483647";
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      .box { font-family: system-ui, sans-serif; font-size: 13px; max-width: 280px;
        padding: 12px; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,0.2);
        background: #fff; border: 1px solid #ddd; color: #111; }
      p { margin: 0 0 10px; }
      .actions { display: flex; gap: 8px; justify-content: flex-end; }
      button { font: inherit; cursor: pointer; padding: 5px 10px; border-radius: 6px; border: 1px solid #ccc; background: #fafafa; }
      button.primary { background: #2563eb; color: #fff; border-color: #2563eb; }
    `;
    shadow.appendChild(style);

    const box = document.createElement("div");
    box.className = "box";

    const text = document.createElement("p");
    text.textContent = message;
    box.appendChild(text);

    const actions = document.createElement("div");
    actions.className = "actions";

    function settle(result) {
      clearTimeout(autoSkipTimer);
      host.remove();
      resolve(result);
    }

    const skipBtn = document.createElement("button");
    skipBtn.textContent = "Skip";
    skipBtn.addEventListener("click", () => settle(false));

    const addBtn = document.createElement("button");
    addBtn.className = "primary";
    addBtn.textContent = "Add anyway";
    addBtn.addEventListener("click", () => settle(true));

    actions.appendChild(skipBtn);
    actions.appendChild(addBtn);
    box.appendChild(actions);
    shadow.appendChild(box);

    const autoSkipTimer = setTimeout(() => settle(false), CONFIRM_AUTO_SKIP_MS);
  });
}

root.ResumeAutofillOverlay = { showOverlay, showToast, showConfirm };
})(window);
