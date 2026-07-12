import test from "node:test";
import assert from "node:assert/strict";
import { parseModelResponse, listModels, parseResume, matchFieldsWithLlm } from "../parsing/ollama-client.js";

// Builds a fake fetch Response whose body streams the given NDJSON lines (Ollama's
// streaming /api/chat format: one JSON object per line, one line per token/chunk).
function streamingResponse(lines) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (index >= lines.length) return { done: true, value: undefined };
            const value = encoder.encode(lines[index] + "\n");
            index += 1;
            return { done: false, value };
          },
        };
      },
    },
  };
}

test("parseModelResponse parses valid JSON content", () => {
  const result = parseModelResponse('{"personal": {"firstName": "Ada"}}');
  assert.equal(result.personal.firstName, "Ada");
});

test("parseModelResponse throws a clear error on invalid JSON", () => {
  assert.throws(() => parseModelResponse("not json"), /did not return valid JSON/);
});

test("parseModelResponse throws on non-object JSON", () => {
  assert.throws(() => parseModelResponse("42"), /not a JSON object/);
});

test("parseModelResponse strips a markdown code fence wrapper if present", () => {
  const result = parseModelResponse('```json\n{"personal": {"firstName": "Ada"}}\n```');
  assert.equal(result.personal.firstName, "Ada");
});

test("parseModelResponse strips a fence with no \"json\" language tag too", () => {
  const result = parseModelResponse('```\n{"skills": ["Go"]}\n```');
  assert.deepEqual(result.skills, ["Go"]);
});

test("listModels returns model names from /api/tags", async (t) => {
  t.mock.method(global, "fetch", async (url) => {
    assert.equal(url, "http://localhost:11434/api/tags");
    return {
      ok: true,
      json: async () => ({ models: [{ name: "llama3.1" }, { name: "mistral" }] }),
    };
  });

  const models = await listModels("http://localhost:11434");
  assert.deepEqual(models, ["llama3.1", "mistral"]);
});

test("listModels throws a clear error on non-ok response", async (t) => {
  t.mock.method(global, "fetch", async () => ({ ok: false, status: 500, statusText: "Server Error" }));
  await assert.rejects(() => listModels("http://localhost:11434"), /500/);
});

test("parseResume streams chunks, posts stream:true + num_predict + keep_alive:0, and returns parsed JSON", async (t) => {
  t.mock.method(global, "fetch", async (url, init) => {
    assert.equal(url, "http://localhost:11434/api/chat");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "llama3.1");
    assert.equal(body.format, "json");
    assert.equal(body.stream, true);
    assert.equal(body.think, false);
    assert.equal(body.keep_alive, 0);
    assert.equal(body.options.num_predict, 65536);
    assert.equal(body.options.num_ctx, undefined); // must not override the server's configured context window
    assert.equal(body.messages[1].content, "Ada Lovelace resume text");
    return streamingResponse([
      JSON.stringify({ message: { content: '{"personal": ' } }),
      JSON.stringify({ message: { content: '{"firstName": "Ada"}}' } }),
      JSON.stringify({ done: true }),
    ]);
  });

  const progressUpdates = [];
  const result = await parseResume("http://localhost:11434", "llama3.1", "Ada Lovelace resume text", {
    onProgress: (len) => progressUpdates.push(len),
  });
  assert.equal(result.personal.firstName, "Ada");
  assert.deepEqual(progressUpdates, [13, 34]);
});

test("parseResume rejects when no model is configured", async () => {
  await assert.rejects(() => parseResume("http://localhost:11434", "", "text"), /No Ollama model/);
});

test("parseResume throws a clear error when the stream yields no content", async (t) => {
  t.mock.method(global, "fetch", async () => streamingResponse([JSON.stringify({ done: true })]));
  await assert.rejects(
    () => parseResume("http://localhost:11434", "llama3.1", "text"),
    /did not include message content/
  );
});

test("parseResume surfaces an error chunk instead of a generic empty-content message", async (t) => {
  t.mock.method(global, "fetch", async () =>
    streamingResponse([JSON.stringify({ error: "model requires more system memory" })])
  );
  await assert.rejects(
    () => parseResume("http://localhost:11434", "llama3.1", "text"),
    /Ollama error: model requires more system memory/
  );
});

test("parseResume hints at context-window truncation when done_reason isn't \"stop\"", async (t) => {
  t.mock.method(global, "fetch", async () =>
    streamingResponse([JSON.stringify({ done: true, done_reason: "length" })])
  );
  await assert.rejects(
    () => parseResume("http://localhost:11434", "llama3.1", "text"),
    /done_reason: "length"/
  );
});

test("parseResume ignores message.thinking chunks (doesn't treat them as content)", async (t) => {
  // Defensive regression guard: even with think:false requested, a model that
  // doesn't honor it might still stream a "thinking" field. Content accumulation
  // must only ever come from message.content, never from message.thinking —
  // otherwise reasoning text would leak into the parsed JSON.
  t.mock.method(global, "fetch", async () =>
    streamingResponse([
      JSON.stringify({ message: { thinking: "Let me reason about this..." } }),
      JSON.stringify({ message: { content: '{"skills": ["Rust"]}' } }),
      JSON.stringify({ done: true }),
    ])
  );

  const result = await parseResume("http://localhost:11434", "llama3.1", "text");
  assert.deepEqual(result.skills, ["Rust"]);
});

test("parseResume processes a final line with no trailing newline", async (t) => {
  // streamingResponse always appends "\n", so simulate the no-trailing-newline
  // case directly via a custom reader that sends one chunk with no \n at the end.
  const encoder = new TextEncoder();
  let served = false;
  t.mock.method(global, "fetch", async () => ({
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (served) return { done: true, value: undefined };
            served = true;
            return { done: false, value: encoder.encode(JSON.stringify({ message: { content: '{"skills": ["Go"]}' } })) };
          },
        };
      },
    },
  }));

  const result = await parseResume("http://localhost:11434", "llama3.1", "text");
  assert.deepEqual(result.skills, ["Go"]);
});

test("matchFieldsWithLlm returns [] immediately without a fetch call when fields is empty", async (t) => {
  const fetchMock = t.mock.method(global, "fetch", async () => {
    throw new Error("should not be called");
  });
  const matches = await matchFieldsWithLlm("http://localhost:11434", "gemma4:e2b-mlx", [], ["personal.email"]);
  assert.deepEqual(matches, []);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("matchFieldsWithLlm posts the fields + allowed paths and returns validated matches", async (t) => {
  t.mock.method(global, "fetch", async (url, init) => {
    assert.equal(url, "http://localhost:11434/api/chat");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "gemma4:e2b-mlx");
    assert.equal(body.format, "json");
    assert.equal(body.think, false);
    assert.equal(body.options.num_predict, 4096);
    assert.ok(body.messages[0].content.includes("personal.email"));
    assert.deepEqual(JSON.parse(body.messages[1].content), [{ index: 0, signal: "Where do you currently work" }]);
    return streamingResponse([
      JSON.stringify({
        message: { content: '{"matches": [{"index": 0, "profileField": "experience.0.company"}]}' },
      }),
      JSON.stringify({ done: true }),
    ]);
  });

  const matches = await matchFieldsWithLlm(
    "http://localhost:11434",
    "gemma4:e2b-mlx",
    [{ index: 0, signal: "Where do you currently work" }],
    ["personal.email", "experience.0.company"]
  );
  assert.deepEqual(matches, [{ index: 0, profileField: "experience.0.company" }]);
});

test("matchFieldsWithLlm drops hallucinated matches (wrong index or path not in the allowed list)", async (t) => {
  t.mock.method(global, "fetch", async () =>
    streamingResponse([
      JSON.stringify({
        message: {
          content: JSON.stringify({
            matches: [
              { index: 0, profileField: "experience.0.company" }, // valid
              { index: 0, profileField: "some.made.up.path" }, // invalid path — not in allowed list
              { index: 99, profileField: "experience.0.company" }, // invalid index — wasn't asked about
            ],
          }),
        },
      }),
      JSON.stringify({ done: true }),
    ])
  );

  const matches = await matchFieldsWithLlm(
    "http://localhost:11434",
    "gemma4:e2b-mlx",
    [{ index: 0, signal: "Where do you currently work" }],
    ["experience.0.company"]
  );
  assert.deepEqual(matches, [{ index: 0, profileField: "experience.0.company" }]);
});

test("matchFieldsWithLlm returns [] when the model returns no matches array", async (t) => {
  t.mock.method(global, "fetch", async () =>
    streamingResponse([JSON.stringify({ message: { content: "{}" } }), JSON.stringify({ done: true })])
  );

  const matches = await matchFieldsWithLlm(
    "http://localhost:11434",
    "gemma4:e2b-mlx",
    [{ index: 0, signal: "Search jobs" }],
    ["experience.0.company"]
  );
  assert.deepEqual(matches, []);
});
