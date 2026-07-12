// Pure logic, no DOM globals beyond what's passed in — kept unit-testable with `node --test`.
// UMD-lite: content scripts are injected as classic (non-module) scripts, so this
// attaches to `window` in the browser and uses `module.exports` under Node for tests.
(function (root) {
  const CONFIDENCE_THRESHOLD = 0.7;

  function normalize(text) {
    return (text || "")
      .toLowerCase()
      .replace(/[*:_-]/g, " ")
      .replace(/[^\w\s]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function scoreAgainstKeyword(normalizedSignal, normalizedKeyword) {
    if (!normalizedSignal || !normalizedKeyword) return 0;
    if (normalizedSignal === normalizedKeyword) return 1;
    if (
      normalizedSignal.includes(normalizedKeyword) ||
      normalizedKeyword.includes(normalizedSignal)
    ) {
      const shorter = Math.min(normalizedSignal.length, normalizedKeyword.length);
      const longer = Math.max(normalizedSignal.length, normalizedKeyword.length);
      return shorter / longer;
    }
    return 0;
  }

  // signals: a single string, or an array of independent signal strings (label text,
  // aria-label, placeholder, name attr, id attr, ...). Each signal source is scored
  // against the synonym dictionary separately and the best score wins — concatenating
  // sources into one string before matching (the original approach) dilutes the match
  // ratio badly (e.g. "First Name" + "first_name" scores far below either alone) and
  // was the cause of real fields never clearing the confidence threshold.
  // synonyms: { profileFieldPath: string[] }
  function matchField(signals, synonyms) {
    const signalList = (Array.isArray(signals) ? signals : [signals])
      .map(normalize)
      .filter(Boolean);

    if (signalList.length === 0) {
      return { profileField: null, confidence: 0 };
    }

    let best = { profileField: null, confidence: 0 };

    for (const [profileField, keywords] of Object.entries(synonyms)) {
      for (const keyword of keywords) {
        const normalizedKeyword = normalize(keyword);
        if (!normalizedKeyword) continue;

        for (const normalizedSignal of signalList) {
          const confidence = scoreAgainstKeyword(normalizedSignal, normalizedKeyword);
          if (confidence > best.confidence) {
            best = { profileField, confidence };
          }
        }
      }
    }

    return best;
  }

  // element: a DOM element (input/textarea/select/contenteditable). Caller resolves
  // the associated <label> text and passes it in, since label lookup is DOM-specific.
  // Returns an array of independent signal strings — see matchField's note on why
  // these are kept separate rather than joined into one string.
  function extractFieldSignal(element, { labelText } = {}) {
    const parts = [
      labelText,
      element.getAttribute && element.getAttribute("aria-label"),
      element.placeholder,
      element.name,
      element.id,
    ];
    return parts.filter(Boolean);
  }

  const api = { CONFIDENCE_THRESHOLD, normalize, matchField, extractFieldSignal };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.ResumeAutofillMatcher = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
