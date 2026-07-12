// Talks only to a user-configured local/LAN Ollama server — never a cloud endpoint.
// Runs from options.js (an extension page), not a content script: extension pages
// with a matching host_permissions entry bypass CORS for that origin, so no changes
// are needed on the Ollama server side. See docs/TRD.md §3.6 and CLAUDE.md.

const RESUME_SCHEMA_INSTRUCTIONS = `You extract structured data from resume text. Respond with ONLY a JSON object (no markdown, no commentary) matching exactly this shape:
{
  "personal": { "firstName": "", "lastName": "", "email": "", "phone": "",
    "address": { "city": "", "state": "", "country": "", "postalCode": "" } },
  "links": { "linkedin": "", "github": "", "portfolio": "" },
  "experience": [ { "company": "", "title": "", "startDate": "", "endDate": "", "location": "", "description": "" } ],
  "education": [ { "school": "", "degree": "", "field": "", "startDate": "", "endDate": "" } ],
  "projects": [ { "name": "", "description": "", "technologies": [""], "link": "", "startDate": "", "endDate": "" } ],
  "skills": [""]
}
Include EVERY experience, education, and project entry found in the resume text, not just the most recent one. experience/education/projects should each be ordered most-recent first. Do not invent information that isn't in the resume text.

EXTRACTION MUST BE VERBATIM. Do not paraphrase, summarize, rewrite, or reword anything — copy text exactly as it appears in the resume, character for character.

Field-specific instructions — do not skip these, they are commonly left blank or wrongly formatted by mistake:
- "location": the city/state/country listed for that specific role, copied verbatim, if the resume states one (roles at the same company may have different locations). Use "" only if truly not stated anywhere for that entry.
- "description": REQUIRED whenever the resume gives any bullet points, responsibilities, or achievements for that role or project. KEEP EACH BULLET POINT ON ITS OWN LINE — join them with a literal "\\n" newline character (a JSON string can contain "\\n"), one bullet per line, each starting with "- ". Do NOT merge bullets into a single sentence, do NOT join with "; " or ". ". Copy each bullet's wording verbatim — do not summarize or reword it. Only use "" if the resume truly lists no detail beyond the title/dates for that entry.
- "technologies": pull from any explicit "tech stack", "built with", or tools/languages mentioned for that project, copied verbatim.

Example (abbreviated) — note description keeps each bullet on its own line via "\\n", verbatim, not summarized, merged, or reworded:
Input: "Senior Engineer, Acme Corp, San Francisco, CA (2021-Present). Led migration of the billing service to Kubernetes, reducing deploy time by 40%. Mentored 3 junior engineers."
Output for that entry: { "company": "Acme Corp", "title": "Senior Engineer", "startDate": "2021", "endDate": "Present", "location": "San Francisco, CA", "description": "- Led migration of the billing service to Kubernetes, reducing deploy time by 40%\\n- Mentored 3 junior engineers" }

Use "" for unknown string fields and [] for unknown lists.`;

export async function listModels(baseUrl) {
  const response = await fetch(`${baseUrl}/api/tags`);
  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status} ${response.statusText}`);
  }
  const data = await response.json();
  return (data.models || []).map((m) => m.name);
}

// Some models occasionally wrap output in a markdown code fence (```json ... ```)
// even under format:"json" — observed on a live test as a stray trailing ``` after
// an otherwise-valid JSON object. Stripping a fence wrapper if present is cheap and
// safe; it only fires when the content actually starts/ends with one.
function stripMarkdownFence(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return match ? match[1] : text;
}

export function parseModelResponse(rawContent) {
  let parsed;
  try {
    parsed = JSON.parse(stripMarkdownFence(rawContent));
  } catch (error) {
    throw new Error("Ollama did not return valid JSON. Try a different model or re-run.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Ollama response was not a JSON object.");
  }
  return parsed;
}

// Caps how much the model can generate. Matches a 64k context window so a
// generous num_predict never becomes the bottleneck even on a long, detailed
// resume with many experience/project entries — with think:false disabling
// reasoning overhead (see above), actual generations land far below this; it's
// a backstop against runaway/looping output, not a value we expect to hit.
const MAX_OUTPUT_TOKENS = 65536;

// Field-matching output is tiny (a short list of {index, profileField} pairs) —
// no need for the full 64k budget, and a smaller cap keeps a slow/looping model
// from dragging out what's meant to be a fast fallback for a handful of fields.
const FIELD_MATCH_MAX_OUTPUT_TOKENS = 4096;

// Shared by parseResume and matchFieldsWithLlm — streams the response instead
// of waiting for the whole thing (Ollama's default with stream:false gives zero
// feedback until generation fully completes, which on a larger model reads as
// "hung" even when it's progressing normally). onProgress(charCount) is called
// as content chunks arrive, purely for UI feedback.
async function chatJson(baseUrl, model, systemPrompt, userContent, { numPredict = MAX_OUTPUT_TOKENS, onProgress } = {}) {
  if (!model) {
    throw new Error("No Ollama model selected.");
  }

  const response = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: true,
      format: "json",
      // Disables reasoning-capable models' internal "thinking" pass. Ollama
      // streams that as a separate message.thinking field (which we never
      // read), and it can consume the entire num_predict budget before any
      // message.content is emitted at all — observed: a thinking-enabled model
      // burned 1025 tokens (mostly chain-of-thought reasoning, repeated twice)
      // on a trivial resume and never got to the actual JSON, hitting
      // done_reason:"length" with zero content. With think:false the same
      // request used 186 tokens and went straight to content (~5x fewer
      // tokens, ~5x faster). Models that don't support "think" simply ignore it.
      think: false,
      // Unload the model from memory as soon as this request completes, rather
      // than Ollama's default 5-minute keep-alive — both resume parsing and
      // field-matching are occasional actions, not worth holding a (often
      // multi-GB) model resident in RAM/VRAM in between.
      keep_alive: 0,
      // Deliberately NOT setting num_ctx here: it overrides whatever context
      // window the server/model is already configured with (per-request, not
      // just a fallback), so any value we picked would silently cap a user
      // whose Ollama setup already has a larger window configured than ours —
      // this was a real bug (a user with a 65536-token setup got capped to our
      // hardcoded 8192, which is *worse* than not setting it at all). Omitting
      // it means Ollama uses its own configured default.
      options: { num_predict: numPredict },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status} ${response.statusText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let content = "";
  let buffer = "";
  let doneReason = null;

  // Surfaces an error Ollama sent mid-stream instead of silently ignoring it —
  // a chunk with no message.content isn't necessarily just a keepalive; Ollama
  // reports failures (model failed to load, out of memory, etc.) as a JSON line
  // with an "error" field instead of a normal message chunk.
  function processLine(line) {
    if (!line.trim()) return;
    const chunk = JSON.parse(line);
    if (chunk.error) {
      throw new Error(`Ollama error: ${chunk.error}`);
    }
    if (chunk.message?.content) {
      content += chunk.message.content;
      onProgress?.(content.length);
    }
    if (chunk.done) {
      doneReason = chunk.done_reason || "stop";
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop(); // last (possibly incomplete) line stays in buffer

    for (const line of lines) processLine(line);
  }
  processLine(buffer); // handle a final line with no trailing newline

  if (!content) {
    const reasonHint =
      doneReason && doneReason !== "stop"
        ? ` (Ollama reported done_reason: "${doneReason}" before generating any output — the input likely exceeded the model's configured context window. Check/increase the context length in your Ollama setup (e.g. \`ollama show <model>\` to see its current config, or the Modelfile's PARAMETER num_ctx), or try shorter input.)`
        : " Check the terminal running `ollama serve` for errors (e.g. model failed to load, out of memory).";
    throw new Error(`Ollama response did not include message content.${reasonHint}`);
  }

  return parseModelResponse(content);
}

export async function parseResume(baseUrl, model, resumeText, { onProgress } = {}) {
  return chatJson(baseUrl, model, RESUME_SCHEMA_INSTRUCTIONS, resumeText, { onProgress });
}

function buildFieldMatchPrompt(allowedPaths) {
  return `You match short descriptions of web form fields to the closest matching field from a fixed allowed list, for autofilling a job application. Respond with ONLY a JSON object (no markdown, no commentary) of this exact shape:
{ "matches": [ { "index": 0, "profileField": "personal.firstName" } ] }

Rules:
- "index" identifies WHICH INPUT FIELD from the list you were given — it must match that field's given index exactly. This is unrelated to any number inside "profileField".
- "profileField" must be EXACTLY one of the allowed paths listed below — never invent a path, never use one not in this list.
- Match based on MEANING, not just shared words — e.g. a field described as "Where do you currently work" means experience.0.company; "What's your current role" means experience.0.title; "Tell us about yourself" is NOT a good match for anything and should be omitted.
- Only include an entry for fields you're reasonably confident about. Omit fields with no reasonable match entirely — do not force a match.

REPEATED SECTIONS: some allowed paths represent a repeatable history with multiple numbered slots — e.g. experience.0.company, experience.1.company, experience.2.company each hold one job's company name (0 = most recent, 1 = next most recent, etc.), same pattern for experience.*.title/startDate/endDate and education.*.school/degree/field. If the input fields include MULTIPLE separate groups of similarly-labeled fields — e.g. two or three distinct sets of "Company"/"Title"/"Start Date"/"End Date" for different jobs — assign them to DIFFERENT indices in the order they appear: the first group's fields all use index 0, the second group's fields all use index 1, the third group's fields all use index 2. Do NOT map every group to index 0 — that would incorrectly collapse multiple different jobs/degrees into one.

Some field descriptions end with "(Section: ...)" — this is the nearest page heading/legend above that field, given as extra context, not part of the field's own label. Use it as a strong signal for grouping: fields sharing the same or an obviously-sequential section (e.g. "Job 1" vs "Job 2", or repeated "Work Experience" headings) belong to the same repeated-section index, and a change in section heading between two similarly-labeled fields is strong evidence they belong to DIFFERENT indices.

Example: given fields "Company (Section: Job 1)" and "Company (Section: Job 2)", the first maps to experience.0.company and the second maps to experience.1.company — never both to experience.0.company.

Some field descriptions instead end with "(Entry N)" — this is used when the page has no real heading to show, but the field's position on the page was determined to belong to the Nth repeated block (1 = first, 2 = second, etc.), a DIRECT, RELIABLE signal of which repeated-section index it belongs to. "(Entry 1)" maps to index 0, "(Entry 2)" maps to index 1, "(Entry 3)" maps to index 2, and so on — treat this exactly like the Section signal above: fields with a different "(Entry N)" number are DIFFERENT jobs/degrees and MUST get different indices, even if their labels are identical.

Some field descriptions end with "(keyword guess: experience.N.location, index unconfirmed)" (or a similar path with a literal "N") — this means a separate, reliable keyword matcher already determined the FIELD TYPE with high confidence (here: it's definitely a location field), it just couldn't tell which numbered index it belongs to because that index is already taken by an earlier field. Trust this field-type guess — your job for that field is ONLY to pick the correct numbered index (replace N with the right number based on Section/Entry context), not to reconsider whether it's a location field at all.

Allowed paths (one per line):
${allowedPaths.join("\n")}`;
}

// Fallback for fields the fast local keyword matcher (content/field-matcher.js)
// couldn't confidently resolve — either no match at all, or below the fill
// confidence threshold. Only called when the user has configured a dedicated
// field-match model in Options (kept separate from the resume-parsing model
// since this benefits from a small/fast model — e.g. gemma4:e2b-mlx — given
// it runs synchronously as part of every autofill, unlike the occasional
// resume-parse action). `fields` is [{ index, signal }], `allowedPaths` is the
// full list of fillable Profile field paths (already excludes eeo.* unless
// the user has that opted in — see background.js's caller).
export async function matchFieldsWithLlm(baseUrl, model, fields, allowedPaths) {
  if (!fields.length) return [];

  const systemPrompt = buildFieldMatchPrompt(allowedPaths);
  const userContent = JSON.stringify(fields.map((f) => ({ index: f.index, signal: f.signal })));

  const parsed = await chatJson(baseUrl, model, systemPrompt, userContent, {
    numPredict: FIELD_MATCH_MAX_OUTPUT_TOKENS,
  });

  const rawMatches = Array.isArray(parsed.matches) ? parsed.matches : [];
  const allowedSet = new Set(allowedPaths);
  const validIndexes = new Set(fields.map((f) => f.index));

  // Defensive validation — never trust the model to only return what was asked
  // for. Anything hallucinated (an index we didn't send, a path not in the
  // allowed list) is dropped rather than applied.
  return rawMatches.filter(
    (m) =>
      m &&
      typeof m.index === "number" &&
      validIndexes.has(m.index) &&
      typeof m.profileField === "string" &&
      allowedSet.has(m.profileField)
  );
}
