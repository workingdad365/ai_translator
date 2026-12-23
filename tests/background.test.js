import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createI18n } from "./i18n-mock.js";

const speedSample = await readFile(new URL("../speed_test.txt", import.meta.url), "utf8");

test("백그라운드는 Claude 저장 설정으로 배치 번역과 속도 측정을 실행한다", async (t) => {
  const originalChrome = globalThis.chrome;
  t.after(() => {
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  });
  let listener;
  let sample = speedSample;
  let languageSettings = {};
  let systemPrompt;
  // 서버 동작 모의: 요청당 고정 50ms + 문자당 0.1ms, serial 이면 한 번에 하나씩 처리함.
  const server = { serial: false, queue: Promise.resolve(), requests: [] };
  globalThis.chrome = {
    i18n: createI18n(),
    storage: { local: { async get() {
      return {
        ...languageSettings,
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
    const body = JSON.parse(options.body);
    systemPrompt = body.system;
    assert.equal(body.model, "claude-haiku-4-5");
    const segments = JSON.parse(body.messages[0].content).segments;
    const chars = Object.values(segments).reduce((sum, text) => sum + text.length, 0);
    server.requests.push(chars);
    const work = () => new Promise((resolve) => setTimeout(resolve, 50 + chars * 0.1));
    if (server.serial) {
      const turn = server.queue.then(work);
      server.queue = turn;
      await turn;
    } else {
      await work();
    }
    const translations = Object.fromEntries(Object.keys(segments).map((key) => [key, `번역${key}`]));
    return new Response(JSON.stringify({
      content: [{ type: "text", text: JSON.stringify({ translations }) }],
      usage: { input_tokens: 20, output_tokens: 10 },
    }));
  });
  await import("../src/background.js");
  const send = (message) => new Promise((resolve) => {
    assert.equal(listener(message, {}, resolve), true);
  });
  const batch = await send({ type: "translate-batch", segments: ["Home", "Models"] });
  assert.deepEqual(batch, { translations: ["번역0", "번역1"], missingIndices: [] });

  // 과거 단일 용어집은 한국어에만 적용하고, 다른 언어는 언어별 용어집만 사용함.
  languageSettings = { glossary: "Home=홈" };
  await send({ type: "translate-batch", segments: ["Home"] });
  assert.match(systemPrompt, /fluent Korean/);
  assert.match(systemPrompt, /"Home" => "홈"/);
  languageSettings = { targetLang: "ja", glossary: "Home=홈", glossaries: { ko: "Home=집", ja: "Home=ホーム" } };
  await send({ type: "translate-batch", segments: ["Home"] });
  assert.match(systemPrompt, /fluent Japanese/);
  assert.match(systemPrompt, /"Home" => "ホーム"/);
  assert.doesNotMatch(systemPrompt, /[가-힣]/);
  languageSettings.targetLang = "unknown";
  await send({ type: "translate-batch", segments: ["Home"] });
  assert.match(systemPrompt, /fluent Korean/);
  assert.match(systemPrompt, /"Home" => "집"/);

  // 속도 측정은 대상 언어 설정과 무관하게 한국어로 실행함.
  languageSettings.targetLang = "en";
  server.requests.length = 0;
  const parallel = await send({ type: "speed-test" });
  assert.equal(parallel.provider, "claude");
  assert.match(systemPrompt, /fluent Korean/);
  assert.equal(parallel.requestCount, 5);
  assert.equal(parallel.parallelProbes, 3);
  assert.equal(server.requests.length, 5);
  assert.ok(server.requests[0] < 100, "첫 요청은 짧은 요청");
  assert.ok(server.requests[1] >= 900, "두 번째 요청은 긴 요청");
  assert.ok(server.requests.slice(2).every((chars) => chars >= 300));
  assert.equal(parallel.inputChars, server.requests.reduce((sum, chars) => sum + chars, 0));
  assert.ok(parallel.msPerChar > 0.05 && parallel.msPerChar < 0.2, `msPerChar=${parallel.msPerChar}`);
  assert.ok(parallel.overheadMs > 20 && parallel.overheadMs < 90, `overheadMs=${parallel.overheadMs}`);
  assert.ok(parallel.parallelism > 2.2, `parallelism=${parallel.parallelism}`);
  assert.equal(parallel.longProbe.chars, server.requests[1]);
  assert.equal(parallel.longProbe.outputTokens, 10);
  assert.deepEqual(parallel.usage, { inputTokens: 100, outputTokens: 50, totalTokens: 150 });

  server.serial = true;
  const serial = await send({ type: "speed-test" });
  assert.ok(serial.parallelism < 1.6, `parallelism=${serial.parallelism}`);

  sample = "Home";
  assert.match((await send({ type: "speed-test" })).error, /예문이 부족/);
});
