// Entry point injected on demand via chrome.scripting.executeScript (see background.js).
// Relies on window.ResumeAutofillMatcher / Filler / Overlay having been injected first
// (field-matcher.js, filler.js, overlay.js are listed ahead of this file in the
// executeScript `files` array, so they share this isolated-world global scope).
//
// Does NOT fetch its own data (e.g. data/field-synonyms.json) via chrome.runtime.getURL —
// that call has proven unreliable in some content-script execution contexts (observed
// returning "chrome-extension://invalid/" even on plain http:// pages, while
// chrome.storage still worked fine in the same script). background.js loads the
// synonyms once, in the more reliable service-worker context, and passes them in via
// executeScript's `args`, calling window.ResumeAutofillContent.run(synonyms).
(function () {
  const { matchField, extractFieldSignal, CONFIDENCE_THRESHOLD } = window.ResumeAutofillMatcher;
  const { fillField } = window.ResumeAutofillFiller;
  const { showOverlay } = window.ResumeAutofillOverlay;

  // Bounds the LLM field-match request's prompt size/latency on pages with a
  // large number of fields — most real application forms have far fewer
  // fields than this in practice.
  const MAX_LLM_FIELDS = 40;

  function getByPath(obj, path) {
    return path.split(".").reduce((acc, key) => (acc == null ? acc : acc[key]), obj);
  }

  function labelTextFor(element) {
    if (element.id) {
      const explicit = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      if (explicit) return explicit.textContent;
    }
    const wrapping = element.closest("label");
    if (wrapping) return wrapping.textContent;

    // Some ATS builders (Greenhouse custom questions, Workday) label a field
    // via aria-labelledby pointing at a separate element instead of a <label>
    // or aria-label — without this, such fields fall back to placeholder/name/id
    // (often auto-generated, e.g. "question_1234") and never match any synonym,
    // even though the visible label text is right there in the DOM.
    const labelledBy = element.getAttribute && element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || "")
        .join(" ")
        .trim();
      if (text) return text;
    }

    return "";
  }

  // Combines every same-field label source into one string: a direct label
  // (for/wrapping/aria-labelledby) plus, when present, the enclosing
  // <fieldset>'s <legend> and the element's own aria-label. Needed for
  // sub-fields that have no direct label of their own but sit inside a
  // labelled group — e.g. Workday's date pickers: a <fieldset><legend>From</legend>
  // wraps two spinbutton <input>s with aria-label="Month"/"Year" and no
  // <label for> or aria-labelledby at all, so labelTextFor() alone returns
  // "" for them and displayLabel() used to fall all the way through to the
  // raw id (e.g. "workExperience-16--startDate-dateSectionMonth-input"),
  // both in the review panel and in what got sent to the LLM matcher.
  // Combining legend + aria-label gives "From Month" — enough to resolve to
  // startDate via keyword matching, and to disambiguate start vs end date
  // and month vs year for the LLM tiers, when previously it saw only an
  // opaque id string.
  function ownFieldLabel(element) {
    const direct = labelTextFor(element).trim();
    const ariaLabel = (element.getAttribute && element.getAttribute("aria-label")) || "";
    const legend = element.closest("fieldset")?.querySelector(":scope > legend")?.textContent.trim() || "";

    if (direct && legend && direct !== legend) return `${legend} ${direct}`;
    if (direct) return direct;
    if (legend && ariaLabel) return `${legend} ${ariaLabel}`;
    if (legend) return legend;
    return ariaLabel;
  }

  function displayLabel(element) {
    return ownFieldLabel(element).trim() || element.placeholder || element.name || element.id;
  }

  const SECTION_HEADING_SELECTOR = "h1, h2, h3, h4, h5, h6, [role='heading'], legend";

  // Best-effort lookup of the nearest BROADER section heading above this
  // field on the page — e.g. "Work Experience 2" — as opposed to the
  // field's own local label (ownFieldLabel, above), which might itself be a
  // <legend> like "From"/"To" for a date fieldset. Deliberately starts the
  // walk one level above the field's own immediate fieldset (if any), so a
  // date sub-field doesn't just re-find its own "From"/"To" legend and stop
  // there — it needs to keep walking up to reach the entry-level heading
  // that actually distinguishes "job 1" from "job 2". Only used to enrich
  // what gets sent to the LLM field-matcher (see matchFieldsWithLlm below),
  // never for keyword matching — the keyword matcher's signal scoring wasn't
  // built to handle extra noise like this cleanly. Without this, the LLM has
  // to guess purely from field order which "Company"/"Title"/date group
  // belongs to which job, which is exactly what caused a second job to keep
  // landing on top of the first (see background.js's expandRepeatablePaths
  // comment) — a visible heading is a much stronger signal than order alone.
  function findSectionHeading(element) {
    let node = (element.closest("fieldset") || element).parentElement;

    for (let depth = 0; depth < 8 && node; depth++) {
      const labelledBy = node.getAttribute?.("aria-labelledby");
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent || "")
          .join(" ")
          .trim();
        if (text) return text;
      }

      let sibling = node.previousElementSibling;
      while (sibling) {
        if (sibling.matches?.(SECTION_HEADING_SELECTOR)) {
          const text = sibling.textContent.trim();
          if (text) return text;
        }
        const heading = sibling.querySelector?.(SECTION_HEADING_SELECTOR);
        const headingText = heading?.textContent.trim();
        if (headingText) return headingText;
        sibling = sibling.previousElementSibling;
      }
      node = node.parentElement;
    }
    return "";
  }

  // Fallback for pages with no heading/legend at all separating repeated blocks
  // (confirmed live on a Workday-hosted form: findSectionHeading's ancestor walk
  // found nothing but unrelated page chrome — site header, a skip-link, an
  // unrelated widget — because Workday builds repeated experience/education
  // blocks as sibling elements with matching CSS-in-JS-generated classnames,
  // with no semantic heading marking the boundary between entries at all).
  // Walks up from `element` to find the smallest enclosing ancestor that is one
  // of 2+ siblings sharing the same tag + exact className string — a strong
  // signal of "one instance of a repeated block" in component-generated markup
  // — and returns its 0-based position among those siblings. Returns null if no
  // such repeated-sibling group is found within a reasonable number of levels.
  function findRepeatIndex(element) {
    let node = element;
    for (let depth = 0; depth < 8 && node && node !== document.body; depth++) {
      const parent = node.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (child) => child.tagName === node.tagName && child.className === node.className
        );
        if (siblings.length >= 2) {
          return siblings.indexOf(node);
        }
      }
      node = parent;
    }
    return null;
  }

  // The signal sent to the LLM field-matcher: the field's own label plus
  // whatever positional context is available, so the model can tell apart
  // e.g. two separate "Company"/"Title" groups for different jobs instead of
  // relying on field order alone. Prefers a real heading/legend when present;
  // falls back to DOM-structural repeat-group position (findRepeatIndex) for
  // pages that mark repeated blocks with matching generated markup instead of
  // semantic headings (e.g. Workday).
  function llmSignalFor(element, label) {
    const heading = findSectionHeading(element);
    if (heading) return `${label} (Section: ${heading})`;

    const repeatIndex = findRepeatIndex(element);
    if (repeatIndex !== null) return `${label} (Entry ${repeatIndex + 1})`;

    return label;
  }

  function isFillableCandidate(element) {
    if (element.disabled || element.readOnly) return false;
    if (element.type === "hidden" || element.type === "submit" || element.type === "button") {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // Asks background.js to match a batch of fields via a local LLM (see
  // parsing/ollama-client.js's matchFieldsWithLlm) — a message round-trip
  // rather than a second content-script injection, since content scripts
  // already talk to background.js this way (see popup.js). Resolves to []
  // (not an error) if background.js is unreachable, or if it reports the
  // field-match model isn't configured — the caller decides how to surface that.
  async function matchFieldsWithLlm(fields) {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "RESOLVE_FIELDS_WITH_LLM",
        fields: fields.slice(0, MAX_LLM_FIELDS),
      });
      return response?.matches || [];
    } catch {
      return [];
    }
  }

  async function main(synonyms) {
    const { profiles, activeProfileId, settings } = await chrome.storage.local.get([
      "profiles",
      "activeProfileId",
      "settings",
    ]);
    const profile = activeProfileId ? (profiles || {})[activeProfileId] : null;

    if (!profile) {
      showOverlay([
        { label: "No active profile", status: "skipped", profileField: null, confidence: 0 },
      ]);
      return;
    }

    const includeEEO = Boolean(settings && settings.includeEEO);
    // Three field matching methods, see Options' "Field matching method" setting:
    // - "traditional" (default): the fast local keyword matcher decides every
    //   match, alone. No network calls.
    // - "fallback": keyword matching runs first (identical to "traditional");
    //   whatever it *couldn't* confidently resolve is then sent to a local LLM
    //   as a second pass, to catch fields worded differently than any synonym.
    // - "slm": the keyword matcher isn't consulted at all — a local LLM
    //   identifies every field's match by itself.
    // In all three, content/filler.js does the actual DOM filling identically —
    // the setting only ever changes how a field gets *identified*.
    const rawMethod = settings && settings.fieldMatchMethod;
    const fieldMatchMethod = rawMethod === "fallback" || rawMethod === "slm" ? rawMethod : "traditional";

    const candidates = Array.from(document.querySelectorAll("input, textarea, select, [contenteditable]"))
      .filter(isFillableCandidate);

    const results = [];

    // Some ATS date pickers (confirmed live on Workday) split one logical
    // date into TWO separate inputs — a Month spinbutton and a Year
    // spinbutton, distinguished only by their own aria-label — rather than
    // one text field for the whole date. Our Profile schema stores a single
    // string per startDate/endDate, so both subfields resolve to the SAME
    // profileField; without special handling, the full date string gets
    // stamped into whichever subfield fills first (garbage for a
    // month-only or year-only spinbutton) and the other is blocked as a
    // "duplicate" of the first, leaving it empty. componentTypeOf() detects
    // this case; extractDateComponent() pulls just the relevant piece out
    // of the stored value.
    function componentTypeOf(element) {
      const ariaLabel = ((element.getAttribute && element.getAttribute("aria-label")) || "").toLowerCase();
      if (ariaLabel.includes("month")) return "month";
      if (ariaLabel.includes("year")) return "year";
      if (ariaLabel.includes("day")) return "day";
      return null;
    }

    const MONTH_NAMES = [
      "january", "february", "march", "april", "may", "june",
      "july", "august", "september", "october", "november", "december",
    ];

    // Best-effort — the stored date string's format isn't constrained
    // anywhere (resume parsing copies whatever the resume said verbatim),
    // so this only handles common shapes (YYYY-MM, MM/YYYY, "May 2021",
    // bare YYYY). Returns null (rather than guessing) when it can't find
    // the requested component, so the caller can leave that subfield
    // untouched instead of writing something wrong into it.
    function extractDateComponent(value, componentType) {
      const str = String(value).trim();
      if (componentType === "year") {
        const match = str.match(/\b(19|20)\d{2}\b/);
        return match ? match[0] : null;
      }
      if (componentType === "month") {
        const numeric = str.match(/\b(0?[1-9]|1[0-2])[/-]/) || str.match(/[/-](0?[1-9]|1[0-2])\b/);
        if (numeric) return String(parseInt(numeric[1], 10)).padStart(2, "0");
        const lower = str.toLowerCase();
        for (let i = 0; i < MONTH_NAMES.length; i++) {
          if (lower.includes(MONTH_NAMES[i]) || lower.includes(MONTH_NAMES[i].slice(0, 3))) {
            return String(i + 1).padStart(2, "0");
          }
        }
        return null;
      }
      return null;
    }

    // Tracks which (profileField, date-component) combinations have already
    // been used to fill a real element on this page. All three matching
    // methods only ever target a single entry per repeatable section
    // (experience.0.*, education.0.*) — on a form with multiple "Work
    // Experience" blocks (job #1, job #2, ...), every block's Company/Title/
    // Date fields would otherwise match the same profile field, stamping the
    // same job into every block. Only the first matching element per key
    // gets auto-filled; subsequent ones are left alone and flagged in the
    // review panel (with a "Fill anyway" option, in case duplicating really
    // is correct). Keyed by profileField+component (not just profileField)
    // so a split date's Month and Year subfields don't block each other —
    // they're two different elements both legitimately targeting the same
    // profileField for the same job.
    const usedProfileFields = new Set();

    function dedupKey(profileField, element) {
      const component = componentTypeOf(element);
      return component ? `${profileField}::${component}` : profileField;
    }

    async function applyMatch(element, label, profileField, extra) {
      if (profileField.startsWith("eeo.") && !includeEEO) return;

      const key = dedupKey(profileField, element);
      if (usedProfileFields.has(key)) {
        results.push({ label, status: "skipped", profileField, element, duplicate: true, ...extra });
        return;
      }

      let value = getByPath(profile, profileField);
      const component = componentTypeOf(element);
      if (component && value) {
        value = extractDateComponent(value, component);
        if (value === null) {
          results.push({ label, status: "skipped", profileField, element, ...extra });
          return;
        }
      }

      const filled = await fillField(element, value);
      if (filled) usedProfileFields.add(key);
      results.push({ label, status: filled ? "filled" : "skipped", profileField, element, ...extra });
    }

    if (fieldMatchMethod === "slm") {
      // Pure SLM: keyword matcher isn't consulted at all — every field's fate
      // depends entirely on the LLM. Configuration/failure here is surfaced
      // clearly on-page rather than failing soft, since choosing this mode is
      // an explicit intent that deserves a clear signal when it can't run.
      if (!settings || !settings.ollamaFieldMatchModel) {
        showOverlay([
          {
            label: "SLM field matching is selected but no model is configured",
            status: "skipped",
            profileField: null,
            confidence: 0,
          },
        ]);
        return;
      }

      const fields = candidates
        .map((element, index) => ({ index, signal: displayLabel(element), element }))
        .filter((f) => f.signal);

      const matches = await matchFieldsWithLlm(
        fields.map(({ index, signal, element }) => ({ index, signal: llmSignalFor(element, signal) }))
      );

      if (!matches.length) {
        showOverlay([
          {
            label: "The local model couldn't resolve any fields on this page",
            status: "skipped",
            profileField: null,
            confidence: 0,
          },
        ]);
        return;
      }

      const byIndex = new Map(fields.map((f) => [f.index, f]));
      for (const match of matches) {
        const field = byIndex.get(match.index);
        if (!field) continue;
        await applyMatch(field.element, field.signal, match.profileField, { aiMatched: true, confidence: null });
      }
    } else {
      // "traditional" and "fallback" both start with the same keyword pass.
      // "fallback" additionally queues anything the keyword matcher couldn't
      // confidently resolve for a second, LLM-driven pass at the end.
      const pending = []; // { element, label, keywordProfileField, keywordConfidence }

      for (const element of candidates) {
        const labelText = labelTextFor(element);
        // The enclosing <fieldset>'s <legend> (if any — e.g. "From"/"To" on a
        // date fieldset with no direct label of its own) is added as its OWN
        // independent signal, not concatenated into labelText/ownFieldLabel —
        // combining "From" + "Month" into one string dilutes the match ratio
        // to ~0.4 against the "from" synonym instead of an exact 1.0 (see
        // CLAUDE.md's note on field-matcher.js scoring signal sources
        // independently). ownFieldLabel's concatenation is only appropriate
        // for the LLM-bound signal (displayLabel/llmSignalFor), not here.
        const legendText = element.closest("fieldset")?.querySelector(":scope > legend")?.textContent.trim() || "";
        const signal = [...extractFieldSignal(element, { labelText }), legendText].filter(Boolean);
        const { profileField, confidence } = matchField(signal, synonyms);
        const label = displayLabel(element);

        if (profileField && profileField.startsWith("eeo.") && !includeEEO) continue;

        if (profileField && confidence >= CONFIDENCE_THRESHOLD) {
          // A confident keyword match to a profile field that's already used
          // isn't necessarily a true duplicate — it's exactly what a second
          // "Company"/"Title" block (a second job) looks like to the keyword
          // matcher, since it only ever knows about index 0. In "fallback"
          // mode, queue it for the LLM pass instead of finalizing it as a
          // duplicate immediately — the LLM can be given index 1/2 paths and
          // may correctly reassign it to the second job instead. "traditional"
          // mode has no LLM pass to hand this to, so it finalizes right away.
          if (fieldMatchMethod === "fallback" && usedProfileFields.has(dedupKey(profileField, element))) {
            pending.push({ element, label, keywordProfileField: profileField, keywordConfidence: confidence });
            continue;
          }
          await applyMatch(element, label, profileField, { confidence });
          continue;
        }

        if (fieldMatchMethod === "fallback") {
          pending.push({ element, label, keywordProfileField: profileField, keywordConfidence: confidence });
        } else if (profileField) {
          // "traditional": a below-threshold keyword guess is still shown as
          // "ambiguous" (with a "Fill anyway" option); a field with zero
          // keyword overlap at all is silently skipped rather than cluttering
          // the review panel with every unrelated input on the page.
          results.push({ label, status: "ambiguous", profileField, confidence, element });
        }
      }

      if (fieldMatchMethod === "fallback" && pending.length > 0) {
        // Same cap as background.js's MAX_REPEATABLE_INDEX — kept in sync
        // manually since content.js doesn't import background.js.
        const MAX_REPEATABLE_INDEX = 2;

        // Most `pending` items got here specifically because the keyword
        // matcher WAS confident about the field TYPE (e.g. "location") but
        // its path was already used by an earlier same-labeled field from a
        // different job/education entry — the only open question is which
        // index. Asking the field-match LLM to solve that turned out to be
        // unreliable in practice even with strong hints (confirmed live: a
        // batch of ~6 duplicate fields for a second job came back with only
        // 1 resolved) — small/fast field-match models just aren't reliable
        // at reconstructing multiple correct index assignments in one JSON
        // response. But we don't actually need the LLM to guess this: on
        // every real multi-block form seen so far, repeated blocks appear in
        // DOM document order matching their recency (job 1's fields all
        // precede job 2's, etc.) — `pending` is itself already in that same
        // document order (built by iterating `candidates` sequentially), so
        // the Nth occurrence of a given confidently-typed field can be
        // assigned directly to index N, no model call needed. Only fields
        // the keyword matcher had NO confident type guess for at all still
        // go to the LLM — a genuinely ambiguous case that needs real
        // semantic reasoning, not just an index.
        const confidentDuplicates = pending.filter(
          (p) => p.keywordProfileField && p.keywordConfidence >= CONFIDENCE_THRESHOLD
        );
        const trulyAmbiguous = pending.filter(
          (p) => !(p.keywordProfileField && p.keywordConfidence >= CONFIDENCE_THRESHOLD)
        );

        // Grouped by base pattern PLUS date-component type (month/year/day),
        // not base pattern alone — a split date field (see componentTypeOf
        // above) has its Month and Year subfields both keyword-matched to
        // the SAME base path ("experience.N.startDate", since the keyword
        // matcher only ever sees their shared <legend> text, not which
        // subfield each input is), so grouping by base path alone put job
        // 2's Month at index 1 and its Year at index 2 — a different job's
        // year (confirmed live: a "real-looking but wrong" year appeared).
        // Splitting the group by component keeps Month and Year each on
        // their own sequential counter, so both land on the same index.
        const groups = new Map(); // "base pattern::component" -> items, in DOM order
        for (const p of confidentDuplicates) {
          const base = p.keywordProfileField.replace(/\.\d+\./, ".N.");
          const component = componentTypeOf(p.element) || "";
          const groupKey = `${base}::${component}`;
          if (!groups.has(groupKey)) groups.set(groupKey, []);
          groups.get(groupKey).push(p);
        }

        for (const items of groups.values()) {
          let nextIndex = 1; // index 0 is already used by the original confident match
          for (const p of items) {
            if (nextIndex > MAX_REPEATABLE_INDEX) {
              results.push({
                label: p.label,
                status: "skipped",
                profileField: p.keywordProfileField,
                element: p.element,
                duplicate: true,
              });
              continue;
            }
            const candidatePath = p.keywordProfileField.replace(/\.\d+\./, `.${nextIndex}.`);
            await applyMatch(p.element, p.label, candidatePath, { confidence: p.keywordConfidence });
            nextIndex++;
          }
        }

        // Unlike "slm" mode, a missing/failed model here fails soft and
        // silently — this pass is a bonus on top of the keyword matcher,
        // which already did its job; there's nothing broken to report.
        if (trulyAmbiguous.length > 0) {
          const fields = trulyAmbiguous.map((p, index) => ({ index, signal: llmSignalFor(p.element, p.label) }));
          const matches = settings && settings.ollamaFieldMatchModel ? await matchFieldsWithLlm(fields) : [];

          const resolvedIndexes = new Set();
          for (const match of matches) {
            const p = trulyAmbiguous[match.index];
            if (!p) continue;
            resolvedIndexes.add(match.index);
            await applyMatch(p.element, p.label, match.profileField, { aiMatched: true });
          }

          for (let i = 0; i < trulyAmbiguous.length; i++) {
            if (resolvedIndexes.has(i)) continue;
            const p = trulyAmbiguous[i];
            if (!p.keywordProfileField) continue; // zero keyword overlap AND unresolved — silently skipped, same as "traditional"

            results.push({
              label: p.label,
              status: "ambiguous",
              profileField: p.keywordProfileField,
              confidence: p.keywordConfidence,
              element: p.element,
            });
          }
        }
      }
    }

    showOverlay(results, {
      onRefill: async (result) => {
        const value = getByPath(profile, result.profileField);
        await fillField(result.element, value);
      },
    });
  }

  window.ResumeAutofillContent = { run: main };
})();
