// Fill execution: dispatches proper input/change events so framework-controlled
// forms (React, Vue) register the value instead of reverting it. See TRD §3.4.
// Browser-only (touches window.HTMLInputElement) — no Node/test usage, so this
// attaches directly to window rather than using the UMD-lite pattern.
(function (root) {
const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
  window.HTMLInputElement.prototype,
  "value"
).set;
const nativeTextareaValueSetter = Object.getOwnPropertyDescriptor(
  window.HTMLTextAreaElement.prototype,
  "value"
).set;

function setNativeValue(element, value) {
  const setter =
    element instanceof HTMLTextAreaElement ? nativeTextareaValueSetter : nativeInputValueSetter;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

// Segmented date-picker widgets (role="spinbutton", seen e.g. on Workday's
// Month/Year date inputs) are a different animal from a plain text input:
// they're typically built to respond to real per-keystroke typing rather
// than one bulk value assignment, and their VISIBLE display often isn't
// driven by the input's raw .value at all — WAI-ARIA spinbuttons are
// expected to reflect state via aria-valuenow/aria-valuetext, which a
// well-built widget renders from directly. Setting .value and dispatching a
// single input/change event (setNativeValue's normal approach) can silently
// leave the on-screen placeholder (e.g. "YYYY") unchanged even though the
// underlying input technically holds the right string. This dispatches one
// keydown/keyup pair per digit (mirroring how a user would actually type
// it, incrementally growing .value alongside) and explicitly sets
// aria-valuenow/aria-valuetext to match, then blurs (many such widgets only
// commit/validate on blur).
function isSpinbutton(element) {
  return element.getAttribute && element.getAttribute("role") === "spinbutton";
}

async function fillSpinbutton(element, value) {
  const digits = String(value).replace(/\D/g, "");
  if (!digits) return false;

  element.focus();
  setNativeValue(element, "");

  for (const digit of digits) {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: digit, bubbles: true }));
    setNativeValue(element, (element.value || "") + digit);
    element.dispatchEvent(new KeyboardEvent("keyup", { key: digit, bubbles: true }));
  }

  element.setAttribute("aria-valuenow", String(parseInt(digits, 10)));
  element.setAttribute("aria-valuetext", digits);
  element.blur();
  return true;
}

// Shared by native <select> options and ARIA-listbox options below — exact
// text match wins outright, otherwise the option whose text most fully
// overlaps the target value (as a length ratio) wins.
function findBestTextMatch(candidates, value, getText) {
  const normalizedTarget = String(value).toLowerCase().trim();
  let best = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const text = getText(candidate).toLowerCase().trim();
    if (text === normalizedTarget) return candidate;
    if (text.includes(normalizedTarget) || normalizedTarget.includes(text)) {
      const shorter = Math.min(text.length, normalizedTarget.length);
      const longer = Math.max(text.length, normalizedTarget.length) || 1;
      const score = shorter / longer;
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
  }
  return best;
}

function fillSelect(element, value) {
  const option = findBestTextMatch(Array.from(element.options), value, (o) => o.textContent);
  if (!option) return false;
  element.value = option.value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

// Custom dropdowns built on the W3C ARIA combobox pattern (role="combobox",
// aria-haspopup="listbox", pointing via aria-controls/aria-owns at a
// role="listbox" containing role="option" children) — this is a standardized
// interaction pattern, not specific to any one site. Workday's application
// forms use div-based comboboxes that native `.value` assignment can't touch
// at all; this covers Workday and any other site using the same standard
// pattern, without needing site-specific selectors (which would require
// guessing exact attribute names we can't verify without live DOM access).
function isAriaCombobox(element) {
  return element.getAttribute("role") === "combobox" || element.getAttribute("aria-haspopup") === "listbox";
}

function resolveListbox(element) {
  const controlsId = element.getAttribute("aria-controls") || element.getAttribute("aria-owns");
  if (controlsId) {
    const byId = document.getElementById(controlsId);
    if (byId) return byId;
  }
  // Fallback: some implementations don't wire aria-controls correctly even
  // though they otherwise follow the pattern — the newest listbox in the
  // document is the most likely candidate right after opening the widget.
  const listboxes = document.querySelectorAll('[role="listbox"]');
  return listboxes[listboxes.length - 1] || null;
}

function waitFor(conditionFn, { timeoutMs = 2000, intervalMs = 100 } = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      const result = conditionFn();
      if (result) {
        resolve(result);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

async function fillAriaCombobox(element, value) {
  element.focus();
  element.click(); // opens the widget in most implementations

  // Typeable/filterable comboboxes are usually a real <input> under the hood —
  // typing narrows the option list, same native-setter approach as plain text fields.
  if (element instanceof HTMLInputElement) {
    setNativeValue(element, String(value));
  }

  const listbox = await waitFor(() => {
    const box = resolveListbox(element);
    return box && box.querySelectorAll('[role="option"]').length > 0 ? box : null;
  });

  if (!listbox) return false; // widget never opened, or no options rendered in time

  const options = Array.from(listbox.querySelectorAll('[role="option"]'));
  const match = findBestTextMatch(options, value, (o) => o.textContent);
  if (!match) return false;

  match.click();
  return true;
}

async function fillField(element, value) {
  if (value === undefined || value === null || value === "") return false;

  if (isAriaCombobox(element)) {
    return fillAriaCombobox(element, value);
  }

  if (element instanceof HTMLSelectElement) {
    return fillSelect(element, value);
  }

  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    if (element.type === "checkbox" || element.type === "radio") {
      element.checked = Boolean(value);
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    if (isSpinbutton(element)) {
      return fillSpinbutton(element, value);
    }
    setNativeValue(element, String(value));
    return true;
  }

  if (element.isContentEditable) {
    element.textContent = String(value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }

  return false;
}

root.ResumeAutofillFiller = { fillField };
})(window);
