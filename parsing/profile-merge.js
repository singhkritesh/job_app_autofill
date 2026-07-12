// Pure logic — overlays LLM-parsed resume fields onto an existing profile,
// defensively coercing/skipping malformed fields rather than throwing. Fields the
// LLM didn't return (workAuth, compensation, eeo, coverLetterBoilerplate, id, name)
// are left untouched on the existing profile.

function str(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function mergeExperienceEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  return {
    company: str(entry.company),
    title: str(entry.title),
    startDate: str(entry.startDate),
    endDate: str(entry.endDate),
    location: str(entry.location),
    description: str(entry.description),
  };
}

function mergeEducationEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  return {
    school: str(entry.school),
    degree: str(entry.degree),
    field: str(entry.field),
    startDate: str(entry.startDate),
    endDate: str(entry.endDate),
  };
}

function mergeProjectEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const technologies = Array.isArray(entry.technologies)
    ? entry.technologies.filter((t) => typeof t === "string" && t.trim())
    : [];
  return {
    name: str(entry.name),
    description: str(entry.description),
    technologies,
    link: str(entry.link),
    startDate: str(entry.startDate),
    endDate: str(entry.endDate),
  };
}

export function mergeParsedIntoProfile(profile, parsed) {
  const next = structuredClone(profile);

  if (parsed && typeof parsed === "object") {
    const personal = parsed.personal;
    if (personal && typeof personal === "object") {
      next.personal = next.personal || {};
      if (typeof personal.firstName === "string") next.personal.firstName = personal.firstName;
      if (typeof personal.lastName === "string") next.personal.lastName = personal.lastName;
      if (typeof personal.email === "string") next.personal.email = personal.email;
      if (typeof personal.phone === "string") next.personal.phone = personal.phone;

      const address = personal.address;
      if (address && typeof address === "object") {
        next.personal.address = next.personal.address || {};
        for (const key of ["city", "state", "country", "postalCode"]) {
          if (typeof address[key] === "string") next.personal.address[key] = address[key];
        }
      }
    }

    const links = parsed.links;
    if (links && typeof links === "object") {
      next.links = next.links || {};
      for (const key of ["linkedin", "github", "portfolio"]) {
        if (typeof links[key] === "string") next.links[key] = links[key];
      }
    }

    if (Array.isArray(parsed.experience)) {
      const entries = parsed.experience.map(mergeExperienceEntry).filter(Boolean);
      if (entries.length > 0) next.experience = entries;
    }

    if (Array.isArray(parsed.education)) {
      const entries = parsed.education.map(mergeEducationEntry).filter(Boolean);
      if (entries.length > 0) next.education = entries;
    }

    if (Array.isArray(parsed.projects)) {
      const entries = parsed.projects.map(mergeProjectEntry).filter(Boolean);
      if (entries.length > 0) next.projects = entries;
    }

    if (Array.isArray(parsed.skills)) {
      const skills = parsed.skills.filter((s) => typeof s === "string" && s.trim());
      if (skills.length > 0) next.skills = skills;
    }
  }

  return next;
}
