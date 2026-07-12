const test = require("node:test");
const assert = require("node:assert/strict");
const { normalize, matchField, CONFIDENCE_THRESHOLD } = require("../content/field-matcher.js");

const synonyms = {
  "personal.firstName": ["first name", "given name", "fname"],
  "personal.email": ["email", "email address"],
};

test("normalize lowercases and strips punctuation", () => {
  assert.equal(normalize("First Name*"), "first name");
  assert.equal(normalize("E-Mail_Address"), "e mail address");
  assert.equal(normalize("  extra   spaces  "), "extra spaces");
});

test("matchField finds an exact synonym match with confidence 1", () => {
  const result = matchField("First Name", synonyms);
  assert.equal(result.profileField, "personal.firstName");
  assert.equal(result.confidence, 1);
});

test("matchField handles case/punctuation-insensitive matches", () => {
  const result = matchField("EMAIL-ADDRESS", synonyms);
  assert.equal(result.profileField, "personal.email");
  assert.equal(result.confidence, 1);
});

test("matchField returns null profileField when signal is empty", () => {
  const result = matchField("", synonyms);
  assert.equal(result.profileField, null);
  assert.equal(result.confidence, 0);
});

test("matchField returns low/no confidence for unrelated signal", () => {
  const result = matchField("favorite color", synonyms);
  assert.ok(result.confidence < CONFIDENCE_THRESHOLD);
});

test("matchField partial match scores below exact match", () => {
  const partial = matchField("your fname here", synonyms);
  const exact = matchField("fname", synonyms);
  assert.equal(exact.confidence, 1);
  assert.ok(partial.confidence < exact.confidence);
  assert.equal(partial.profileField, "personal.firstName");
});

test("matchField scores independent signal sources separately, not concatenated", () => {
  // Regression test: a real field typically has label text AND a name/id attribute
  // (e.g. label "First Name" + name="first_name"). Joining these into one string
  // before matching used to dilute the ratio well below CONFIDENCE_THRESHOLD even
  // though either signal alone is an exact match.
  const result = matchField(["First Name", "first_name"], synonyms);
  assert.equal(result.profileField, "personal.firstName");
  assert.equal(result.confidence, 1);
  assert.ok(result.confidence >= CONFIDENCE_THRESHOLD);
});

test("matchField still accepts a plain string for backwards compatibility", () => {
  const result = matchField("Email Address", synonyms);
  assert.equal(result.profileField, "personal.email");
  assert.equal(result.confidence, 1);
});
