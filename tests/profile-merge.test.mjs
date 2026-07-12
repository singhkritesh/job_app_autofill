import test from "node:test";
import assert from "node:assert/strict";
import { mergeParsedIntoProfile } from "../parsing/profile-merge.js";

function baseProfile() {
  return {
    id: "profile_1",
    name: "Default",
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

test("merges well-formed parsed fields onto the profile", () => {
  const parsed = {
    personal: { firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" },
    links: { linkedin: "https://linkedin.com/in/ada" },
    experience: [{ company: "Analytical Engines Ltd", title: "Engineer" }],
    education: [{ school: "Royal Institution", degree: "BSc" }],
    skills: ["JavaScript", "Math"],
  };
  const result = mergeParsedIntoProfile(baseProfile(), parsed);

  assert.equal(result.personal.firstName, "Ada");
  assert.equal(result.personal.lastName, "Lovelace");
  assert.equal(result.links.linkedin, "https://linkedin.com/in/ada");
  assert.equal(result.experience[0].company, "Analytical Engines Ltd");
  assert.equal(result.education[0].school, "Royal Institution");
  assert.deepEqual(result.skills, ["JavaScript", "Math"]);
});

test("merges all experience/education/project entries, not just the first", () => {
  const parsed = {
    experience: [
      { company: "Later Corp", title: "Senior Engineer" },
      { company: "Earlier Corp", title: "Engineer" },
    ],
    education: [
      { school: "Second University", degree: "MSc" },
      { school: "First University", degree: "BSc" },
    ],
    projects: [
      { name: "Autofill Extension", technologies: ["JavaScript", "pdf.js"], link: "https://example.com" },
    ],
  };
  const result = mergeParsedIntoProfile(baseProfile(), parsed);

  assert.equal(result.experience.length, 2);
  assert.equal(result.experience[1].company, "Earlier Corp");
  assert.equal(result.education.length, 2);
  assert.equal(result.education[1].school, "First University");
  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].name, "Autofill Extension");
  assert.deepEqual(result.projects[0].technologies, ["JavaScript", "pdf.js"]);
});

test("projects: ignores malformed entries and non-string technologies", () => {
  const parsed = {
    projects: [
      { name: "Real Project", technologies: [1, "Python", null] },
      "not an object",
      null,
    ],
  };
  const result = mergeParsedIntoProfile(baseProfile(), parsed);

  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].name, "Real Project");
  assert.deepEqual(result.projects[0].technologies, ["Python"]);
});

test("leaves fields the LLM did not return untouched", () => {
  const profile = baseProfile();
  profile.workAuth = { authorizedToWork: false, requiresSponsorship: true };
  profile.compensation = { desiredSalary: "120000", currency: "USD" };

  const result = mergeParsedIntoProfile(profile, { personal: { firstName: "Ada" } });

  assert.deepEqual(result.workAuth, { authorizedToWork: false, requiresSponsorship: true });
  assert.deepEqual(result.compensation, { desiredSalary: "120000", currency: "USD" });
});

test("ignores malformed/wrong-typed fields instead of throwing", () => {
  const parsed = {
    personal: { firstName: 12345, email: null },
    experience: "not an array",
    skills: [1, 2, "Python"],
  };
  const result = mergeParsedIntoProfile(baseProfile(), parsed);

  assert.equal(result.personal.firstName, "");
  assert.deepEqual(result.experience, []);
  assert.deepEqual(result.skills, ["Python"]);
});

test("handles completely empty/null parsed input without throwing", () => {
  const profile = baseProfile();
  assert.deepEqual(mergeParsedIntoProfile(profile, null), profile);
  assert.deepEqual(mergeParsedIntoProfile(profile, {}), profile);
});

test("does not mutate the original profile object", () => {
  const profile = baseProfile();
  mergeParsedIntoProfile(profile, { personal: { firstName: "Ada" } });
  assert.equal(profile.personal.firstName, "");
});
