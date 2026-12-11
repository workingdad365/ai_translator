import assert from "node:assert/strict";
import test from "node:test";

test("백그라운드는 Claude 저장 설정으로 배치 번역과 속도 측정을 실행한다", async (t) => {
  const originalChrome = globalThis.chrome;
  t.after(() => {
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  });
  let listener;
  const limits = {};
  let sample = "Home\nModels";
  globalThis.chrome = {
    storage: { local: { async get() {
      return {
        ...limits,
        provider: "claude",
        credentials: { claude: { apiKey: "claude-key", model: "claude-haiku-4-5" } },
      };
    } } },
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`,
      onMessage: { addListener(callback) { listener = callback; } },
    },
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.startsWith("chrome-extension://")) return new Response(sample);
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    assert.equal(options.headers["x-api-key"], "claude-key");
    assert.equal(JSON.parse(options.body).model, "claude-haiku-4-5");
    const text = limits.batchSize ? '{"translations":{"0":"홈"}}' : '{"translations":{"0":"홈","1":"모델"}}';
    return new Response(JSON.stringify({
      content: [{ type: "text", text }],
      usage: { input_tokens: 20, output_tokens: 10 },
    }));
  });
  await import("../src/background.js");
  const send = (message) => new Promise((resolve) => {
    assert.equal(listener(message, {}, resolve), true);
  });
  const batch = await send({ type: "translate-batch", segments: ["Home", "Models"] });
  assert.deepEqual(batch, { translations: ["홈", "모델"], missingIndices: [] });
  const speed = await send({ type: "speed-test" });
  assert.equal(speed.provider, "claude");
  assert.equal(speed.segmentCount, 2);
  assert.equal(speed.batchCount, 1);
  assert.equal(speed.workerCount, 1);
  sample = Array(12).fill("a".repeat(450)).join("\n");
  const defaults = await send({ type: "speed-test" });
  assert.equal(defaults.batchCount, 6);
  assert.equal(defaults.workerCount, 5);
  Object.assign(limits, { batchSize: 2, maxChars: 500, concurrency: 2 });
  sample = ["a".repeat(300), "b".repeat(300), "c".repeat(300)].join("\n");
  const split = await send({ type: "speed-test" });
  assert.equal(split.batchCount, 3);
  assert.equal(split.workerCount, 2);
  assert.ok(split.firstBatchMs <= split.elapsedMs);
  assert.equal(split.outputChars, 3);
  assert.deepEqual(split.usage, { inputTokens: 60, outputTokens: 30, totalTokens: 90 });
  assert.deepEqual(speed.usage, { inputTokens: 20, outputTokens: 10, totalTokens: 30 });
});
