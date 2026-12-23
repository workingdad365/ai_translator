import assert from "node:assert/strict";
import test from "node:test";
import { createI18n } from "./i18n-mock.js";

import { translateSegments } from "../src/providers/gateway.js";

const success = () => new Response(JSON.stringify({
  choices: [{ finish_reason: "stop", message: { content: '{"translations":{"0":"홈"}}' } }],
}));
const rejected = (message) => new Response(JSON.stringify({ error: { message } }), { status: 400 });

function request(overrides = {}) {
  return translateSegments({
    baseUrl: "https://gateway.test/v1", apiKey: "key", model: "model",
    segments: ["Home"], timeoutMs: 1000, ...overrides,
  });
}

test("게이트웨이는 입력한 주소로 요청하고 저장된 추론 강도 대신 none을 전송한다", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://gateway.test/v1/chat/completions");
    assert.equal(options.headers.Authorization, "Bearer key");
    const body = JSON.parse(options.body);
    assert.equal(body.model, "model");
    assert.equal(body.reasoning_effort, "none");
    assert.equal("baseUrl" in body, false);
    return success();
  });
  assert.deepEqual([...await request({ reasoningEffort: "default" })], ["홈"]);
});

test("API 키가 없으면 인증 헤더를 생략한다", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal("Authorization" in options.headers, false);
    return success();
  });
  await request({ apiKey: "" });
});

test("인증 오류는 API 키가 없을 때만 입력 안내로 바꾼다", async (t) => {
  globalThis.chrome = { i18n: createI18n() };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, "fetch", async () => new Response("No api key passed in.", { status: 401 }));
  await assert.rejects(request({ apiKey: "" }), /API 키가 필요합니다/);
  await assert.rejects(request(), /LLM Gateway API error \(401\)/);
});

test("지원 목록 없이 추론 값이 거부되면 낮은 순서로 시도하고 결과를 기억한다", async (t) => {
  const efforts = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const effort = JSON.parse(options.body).reasoning_effort;
    efforts.push(effort);
    return effort === "low" ? success() : rejected(`Invalid reasoning effort: ${effort}`);
  });
  await request({ model: "low-only" });
  await request({ model: "low-only" });
  assert.deepEqual(efforts, ["none", "minimal", "low", "low"]);
});

test("추론 파라미터를 지원하지 않는 모델은 파라미터를 생략한다", async (t) => {
  const efforts = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const effort = JSON.parse(options.body).reasoning_effort;
    efforts.push(effort);
    return effort === undefined
      ? success()
      : rejected("litellm.UnsupportedParamsError: openai does not support parameters: ['reasoning_effort']");
  });
  await request({ model: "no-reasoning" });
  assert.deepEqual(efforts, ["none", "minimal", "low", undefined]);
});

test("오류에 지원 목록이 있으면 그중 가장 낮은 추론 값을 사용한다", async (t) => {
  const efforts = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const effort = JSON.parse(options.body).reasoning_effort;
    efforts.push(effort);
    return effort === "medium" ? success() : rejected(
      "Unsupported value: 'reasoning_effort' does not support 'none'. Supported values are: 'medium', 'high'.");
  });
  await request({ model: "listed" });
  assert.deepEqual(efforts, ["none", "medium"]);
});

test("백그라운드는 API 키 없이 게이트웨이를 사용하고 주소가 없으면 요청하지 않는다", async (t) => {
  const originalChrome = globalThis.chrome;
  t.after(() => {
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  });
  let listener;
  const gateway = { model: "model", baseUrl: "http://localhost:4000/v1" };
  globalThis.chrome = {
    i18n: createI18n(),
    storage: { local: { async get() { return { provider: "gateway", credentials: { gateway } }; } } },
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`,
      onMessage: { addListener(callback) { listener = callback; } },
    },
  };
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.startsWith("chrome-extension://")) return new Response("Home\nHome");
    urls.push(url);
    return success();
  });
  await import("../src/background.js");
  const send = (message) => new Promise((resolve) => listener(message, {}, resolve));
  assert.deepEqual((await send({ type: "translate-batch", segments: ["Home"] })).translations, ["홈"]);
  assert.equal((await send({ type: "speed-test" })).provider, "gateway");
  assert.deepEqual(urls, Array(6).fill("http://localhost:4000/v1/chat/completions"));
  gateway.baseUrl = "";
  assert.match((await send({ type: "translate-batch", segments: ["Home"] })).error, /게이트웨이 주소/);
  assert.match((await send({ type: "speed-test" })).error, /게이트웨이 주소/);
  assert.equal(urls.length, 6);
});
