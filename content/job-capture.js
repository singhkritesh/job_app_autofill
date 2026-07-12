// Generic heuristic extraction of company/role/description/link from an
// arbitrary job-application page. Injected as a classic content script (see
// background.js's two-stage pattern already used for content.js) — no
// chrome.runtime.getURL/fetch here, matching the lesson learned in content.js.
(function (root) {
  // Sheets cell limit is 50,000 characters. Real job descriptions (company blurb +
  // role + responsibilities + requirements + benefits + legal boilerplate) routinely
  // run well past 5000 chars and were getting truncated mid-sentence — 45000 leaves
  // comfortable margin under the real limit while not cutting off legitimate content.
  const MAX_DESCRIPTION_LENGTH = 45000;

  function visibleText(element) {
    if (!element) return "";
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return "";
    return element.textContent || "";
  }

  // Converts a chunk of HTML into plain text that preserves paragraph/list
  // structure — plain `.textContent` concatenates every text node with no
  // separators at all, silently collapsing a multi-paragraph, bulleted job
  // description into one run-on sentence (this was a real bug: structure and
  // readability were lost entirely). Works on a detached DOM node — not
  // attached to the document, so this doesn't affect the actual page.
  // Google Sheets cells DO preserve and render embedded "\n" characters
  // (word-wrapped, multi-line), so producing real newlines here is sufficient
  // for the sheet to actually show the structure.
  function htmlToStructuredText(html) {
    const container = document.createElement("div");
    container.innerHTML = html;

    container.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
    container.querySelectorAll("li").forEach((li) => {
      li.prepend("- ");
      li.append("\n");
    });
    container.querySelectorAll("p, div, section, h1, h2, h3, h4, h5, h6, tr").forEach((el) => {
      el.append("\n");
    });

    const text = container.textContent || "";
    return text
      .replace(/[ \t]+/g, " ") // collapse runs of spaces/tabs from HTML whitespace formatting
      .replace(/\n[ \t]+/g, "\n") // strip leading spaces left on wrapped lines
      .replace(/\n{3,}/g, "\n\n") // collapse 3+ blank lines down to one
      .trim();
  }

  // Most ATS/job-board platforms embed Schema.org JobPosting structured data
  // (JSON-LD) for Google for Jobs SEO — when present, this is a far more
  // reliable source for company/role/description than any DOM heuristic,
  // since it's explicitly machine-readable by design. Checked first; DOM
  // heuristics below are the fallback for pages that don't have it.
  function findJobPostingJsonLd() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const script of scripts) {
      let data;
      try {
        data = JSON.parse(script.textContent);
      } catch {
        continue; // malformed JSON-LD on the page — skip, not our bug to fix
      }
      const candidates = Array.isArray(data) ? data : [data];
      for (const item of candidates) {
        const type = item?.["@type"];
        const isJobPosting = type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"));
        if (isJobPosting) return item;
      }
    }
    return null;
  }

  function h1Text() {
    return visibleText(document.querySelector("h1")).trim();
  }

  // Splits a "<Role> at <Company>" / "<Role> - <Company>" / "<Role> | <Company>"
  // style <title> (common on LinkedIn/Indeed/many ATS pages) into parts.
  // Returns null if no recognized separator is found.
  function splitTitle() {
    const title = (document.title || "").trim();
    for (const sep of [" at ", " - ", " | "]) {
      const idx = title.indexOf(sep);
      if (idx > 0) {
        return { role: title.slice(0, idx).trim(), company: title.slice(idx + sep.length).trim() };
      }
    }
    return null;
  }

  // Common ATS platforms embed the company as the first path segment, e.g.
  // boards.greenhouse.io/<company>/..., jobs.lever.co/<company>/...,
  // jobs.ashbyhq.com/<company>/... — reliable when it matches, since these
  // platforms don't otherwise expose the company name in a consistent DOM
  // location or <title> pattern (their og:site_name is often the ATS brand
  // itself, not the hiring company, and <title> doesn't reliably contain
  // "Role at Company" either).
  const ATS_HOSTS = ["greenhouse.io", "lever.co", "ashbyhq.com", "myworkdayjobs.com"];

  function humanizeSlug(slug) {
    return slug
      .replace(/[-_]+/g, " ")
      .split(" ")
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
  }

  function extractCompanyFromAtsUrl() {
    const host = window.location.hostname;
    if (!ATS_HOSTS.some((atsHost) => host.endsWith(atsHost))) return "";

    const segments = window.location.pathname.split("/").filter(Boolean);
    if (segments.length === 0) return "";
    return humanizeSlug(segments[0]);
  }

  function extractCompany(jobPosting) {
    const fromJsonLd = jobPosting?.hiringOrganization?.name;
    if (typeof fromJsonLd === "string" && fromJsonLd.trim()) return fromJsonLd.trim();

    const ogSiteName = document.querySelector('meta[property="og:site_name"]')?.getAttribute("content");
    if (ogSiteName?.trim()) return ogSiteName.trim();

    const split = splitTitle();
    if (split?.company) return split.company;

    const fromAtsUrl = extractCompanyFromAtsUrl();
    if (fromAtsUrl) return fromAtsUrl;

    return ""; // best-effort — genuinely unknown on custom/unrecognized page layouts
  }

  function extractRole(jobPosting) {
    const fromJsonLd = jobPosting?.title;
    if (typeof fromJsonLd === "string" && fromJsonLd.trim()) return fromJsonLd.trim();

    const h1 = h1Text();
    if (h1) return h1;

    const split = splitTitle();
    if (split?.role) return split.role;

    return (document.title || "").trim();
  }

  // Returns the winning ELEMENT (not text) so the caller can re-serialize it
  // with htmlToStructuredText — comparing raw .textContent length here is fine
  // for picking the largest candidate, structure only matters for the final output.
  function largestTextBlockElementWithin(scopeEl) {
    if (!scopeEl) return null;
    const candidates = scopeEl.querySelectorAll("div, section, article, p");
    let bestEl = null;
    let bestLength = 0;
    for (const el of candidates) {
      const length = visibleText(el).trim().length;
      if (length > bestLength) {
        bestLength = length;
        bestEl = el;
      }
    }
    return bestEl;
  }

  function extractDescription(jobPosting) {
    const fromJsonLd = jobPosting?.description;
    if (typeof fromJsonLd === "string" && fromJsonLd.trim()) {
      return htmlToStructuredText(fromJsonLd).slice(0, MAX_DESCRIPTION_LENGTH);
    }

    const mainContainer =
      document.querySelector("main") ||
      document.querySelector('[role="main"]') ||
      document.querySelector("article");

    const bestEl = largestTextBlockElementWithin(mainContainer) || largestTextBlockElementWithin(document.body);

    if (bestEl) {
      return htmlToStructuredText(bestEl.innerHTML).slice(0, MAX_DESCRIPTION_LENGTH);
    }

    const metaDescription = document.querySelector('meta[name="description"]')?.getAttribute("content") || "";
    return metaDescription.trim().slice(0, MAX_DESCRIPTION_LENGTH);
  }

  function extractJobInfo() {
    const jobPosting = findJobPostingJsonLd();
    return {
      company: extractCompany(jobPosting),
      role: extractRole(jobPosting),
      description: extractDescription(jobPosting),
      link: window.location.href,
    };
  }

  root.ResumeAutofillJobCapture = { extractJobInfo };
})(window);
