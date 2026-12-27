import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createI18n } from "./i18n-mock.js";

const source = await readFile(new URL("../popup.js", import.meta.url), "utf8");

async function createPopup(stored = {}, items = [], endpointFetch = async () => ({ ok: true, json: async () => ({ data: { endpoints: [] } }) })) {
  const elements = new Map();
  function createElement() {
    return {
      value: "", textContent: "", dataset: {}, options: [], listeners: {},
      selectedOptions: [],
      addEventListener(type, listener) {
        (this.listeners[type] ??= []).push(listener);
      },
      append(option) {
        this.options.push(option);
        option.remove = () => this.options.splice(this.options.indexOf(option), 1);
      },
      replaceChildren(...children) { this.options = children; },
      focus() {},
    };
  }
  const document = {
    documentElement: {},
    querySelectorAll() { return []; },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, createElement());
      return elements.get(id);
    },
    createElement,
  };
  const select = document.getElementById("reasoning-effort");
  for (const value of ["none", "minimal", "low", "default"]) {
    const option = createElement();
    option.value = value;
    select.append(option);
  }
  let selectedValue = "none";
  Object.defineProperty(select, "value", {
    get() { return selectedValue; },
    set(value) {
      selectedValue = this.options.some((option) => option.value === value) ? value : "";
    },
  });
  const storage = structuredClone(stored);
  const permissions = { granted: true, requests: [] };
  const requests = [];
  let pendingSave;
  const context = vm.createContext({
    AbortSignal,
    URL,
    document,
    window: { addEventListener() {} },
    chrome: {
      i18n: createI18n(),
      storage: { local: {
        async get(defaults) { return { ...defaults, ...storage }; },
        async set(values) { Object.assign(storage, structuredClone(values)); },
      } },
      permissions: { async request({ origins }) {
        permissions.requests.push(...origins);
        return permissions.granted;
      } },
      tabs: { async query() { return []; } },
      runtime: { getManifest() { return { version: "test" }; } },
    },
    setTimeout(callback) { pendingSave = callback; return 1; },
    clearTimeout() { pendingSave = null; },
    fetch: async (url, options) => url.endsWith("/endpoints")
      ? endpointFetch(url, options)
      : (requests.push({ url, headers: options.headers }),
        requests.status
          ? { ok: false, status: requests.status }
          : { ok: true, text: async () => JSON.stringify({ data: items }) }),
  });
  vm.runInContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  return {
    storage, select, permissions, requests,
    element: (id) => document.getElementById(id),
    run: (code) => vm.runInContext(code, context),
    async emit(id, type, value) {
      const element = document.getElementById(id);
      element.value = value;
      for (const listener of element.listeners[type] ?? []) await listener({ type, target: element });
    },
    async flush() { if (pendingSave) await pendingSave(); },
  };
}

test("체감 속도를 기본으로 사용하고 세 가지 목적별 배치 설정을 저장하고 복원한다", async () => {
  const popup = await createPopup();
  const fields = ["batch-size", "max-chars", "concurrency"];
  const values = (ui) => fields.map((key) => Number(ui.element(key).value));
  assert.equal(popup.element("batch-preset").value, "speed");
  assert.deepEqual(values(popup), [10, 1000, 5]);
  for (const [preset, expected] of [
    ["balanced", [15, 1500, 3]], ["cost", [30, 5000, 2]], ["speed", [10, 1000, 5]],
  ]) {
    await popup.emit("batch-preset", "change", preset);
    assert.deepEqual(values(popup), expected);
    await popup.flush();
    const reopened = await createPopup(popup.storage);
    assert.equal(reopened.element("batch-preset").value, preset);
    assert.deepEqual(values(reopened), expected);
  }
});

test("플로팅 버튼은 기본으로 표시하고 끈 설정을 저장하고 복원한다", async () => {
  const popup = await createPopup();
  assert.equal(popup.element("show-floating-button").checked, true);
  popup.element("show-floating-button").checked = false;
  await popup.emit("show-floating-button", "input");
  await popup.flush();
  assert.equal(popup.storage.showFloatingButton, false);
  const reopened = await createPopup(popup.storage);
  assert.equal(reopened.element("show-floating-button").checked, false);
});

test("플로팅 버튼을 표시하는 사이트를 현재 사이트부터 보여주고 항목별로 제거한다", async () => {
  const empty = await createPopup();
  assert.equal(empty.element("translated-sites").hidden, true);

  const popup = await createPopup({ translatedSites: ["b.example.com", "c.example.com", "a.example.com"] });
  const rows = () => popup.element("translated-site-list").options;
  const names = () => rows().map((row) => row.options[0].textContent);
  assert.equal(popup.element("translated-sites").hidden, false);
  assert.match(popup.element("translated-sites-summary").textContent, /3개/);
  assert.deepEqual(names(), ["a.example.com", "b.example.com", "c.example.com"]);

  popup.run(`chrome.tabs.query = async () => [{ id: 1, url: "https://c.example.com/page" }]`);
  await popup.run("renderTranslatedSites()");
  assert.deepEqual(names(), ["c.example.com", "a.example.com", "b.example.com"]);

  // 팝업을 연 뒤 다른 탭에서 추가한 사이트를 덮어쓰지 않음.
  popup.storage.translatedSites.push("d.example.com");
  await rows()[0].options[1].listeners.click[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(popup.storage.translatedSites, ["b.example.com", "a.example.com", "d.example.com"]);
  assert.deepEqual(names(), ["a.example.com", "b.example.com", "d.example.com"]);

  // 설정 저장은 사이트 목록을 바꾸지 않음.
  await popup.emit("save-button", "click");
  assert.equal(popup.storage.translatedSites.length, 3);
});

test("속도 측정 결과로 최적화 기준별 배치 설정과 타임아웃을 계산한다", async () => {
  const popup = await createPopup();
  const recommend = (profile, preset, timeout = 60) => {
    const { batchSize, maxChars, concurrency, timeoutSec, timeoutShort } =
      popup.run("recommendBatchSettings")(profile, preset, timeout);
    return [batchSize, maxChars, concurrency, timeoutSec, timeoutShort];
  };
  const cloud = { overheadMs: 1000, msPerChar: 4, parallelism: 3, parallelProbes: 3 };
  assert.deepEqual(recommend(cloud, "speed"), [7, 700, 5, 60, false]);
  assert.deepEqual(recommend(cloud, "balanced"), [22, 2200, 3, 60, false]);
  assert.deepEqual(recommend(cloud, "cost"), [72, 7200, 2, 60, false]);
  assert.deepEqual(recommend(cloud, "cost", 120), [72, 7200, 2, 120, false]);

  const local = { overheadMs: 2000, msPerChar: 100, parallelism: 1.05, parallelProbes: 3 };
  for (const preset of ["speed", "balanced", "cost"]) {
    assert.deepEqual(recommend(local, preset), [5, 500, 1, 105, false]);
  }
  assert.deepEqual(recommend({ ...local, parallelism: 1.9 }, "balanced"), [5, 500, 2, 110, false]);
  assert.deepEqual(recommend({ ...local, msPerChar: 400 }, "speed"), [5, 500, 1, 300, true]);
});

test("속도 측정 후 현재 모델의 결과를 저장하고 선택한 최적화 기준으로 값을 적용한다", async () => {
  const popup = await createPopup({
    provider: "claude", credentials: { claude: { apiKey: "key", model: "slow-model" } },
    batchSize: 15, maxChars: 1500, concurrency: 3,
  });
  const fields = ["batch-size", "max-chars", "concurrency", "timeout-sec"];
  const values = (ui) => fields.map((key) => Number(ui.element(key).value));
  assert.equal(popup.element("batch-preset").value, "balanced");
  popup.run("chrome.runtime").sendMessage = async ({ type }) => {
    assert.equal(type, "speed-test");
    return {
      provider: "claude", model: "slow-model", elapsedMs: 90000, requestCount: 5,
      inputChars: 2500, outputChars: 1200, overheadMs: 2000, msPerChar: 100,
      parallelism: 1.05, parallelProbes: 3, longProbe: { chars: 1100, ms: 112000, outputTokens: 800 },
      usage: { inputTokens: 3000, outputTokens: 1500, totalTokens: 4500 },
    };
  };
  await popup.run("runSpeedTest()");
  assert.deepEqual(values(popup), [5, 500, 1, 105]);
  assert.equal(popup.element("batch-preset").value, "balanced");
  assert.match(popup.element("speed-notice").textContent, /'균형' 기준 적용: 배치 5개 \/ 500자 \/ 동시 1개 \/ 타임아웃 105초/);
  assert.match(popup.element("speed-notice").textContent, /거의 순서대로/);
  assert.match(popup.element("batch-preset-notice").textContent, /속도 측정 결과/);
  assert.deepEqual(Object.keys(popup.storage.speedProfiles), ["claude|||slow-model|none"]);
  assert.deepEqual([popup.storage.batchSize, popup.storage.timeoutSec], [5, 105]);

  const reopened = await createPopup(popup.storage);
  // 느린 모델은 세 기준의 계산값이 같으므로 직접 설정이 아닌 기준으로만 복원되면 됨.
  assert.notEqual(reopened.element("batch-preset").value, "custom");
  await reopened.emit("model", "change", "other-model");
  assert.equal(reopened.element("batch-preset").value, "custom");
  assert.match(reopened.element("batch-preset-notice").textContent, /다시 계산합니다/);
  await reopened.emit("batch-preset", "change", "speed");
  assert.deepEqual(values(reopened), [10, 1000, 5, 105]);
  await reopened.emit("model", "change", "slow-model");
  await reopened.emit("batch-preset", "change", "cost");
  assert.deepEqual(values(reopened), [5, 500, 1, 105]);
});

test("직접 설정 상태에서 속도 측정을 하면 결과만 저장하고 값은 바꾸지 않는다", async () => {
  const popup = await createPopup({
    provider: "claude", credentials: { claude: { apiKey: "key", model: "fast-model" } },
    batchSize: 22, maxChars: 3000, concurrency: 4,
  });
  popup.run("chrome.runtime").sendMessage = async () => ({
    provider: "claude", model: "fast-model", elapsedMs: 5000, requestCount: 5,
    inputChars: 2500, outputChars: 1200, overheadMs: 1000, msPerChar: 4,
    parallelism: 3, parallelProbes: 3, longProbe: { chars: 1100, ms: 5400, outputTokens: null }, usage: null,
  });
  await popup.run("runSpeedTest()");
  assert.equal(popup.element("batch-preset").value, "custom");
  assert.deepEqual(["batch-size", "max-chars", "concurrency"].map((key) => Number(popup.element(key).value)), [22, 3000, 4]);
  assert.match(popup.element("speed-notice").textContent, /직접 설정 상태라 값을 바꾸지 않았습니다/);
  assert.match(popup.element("speed-notice").textContent, /tok\/s 를 계산할 수 없습니다/);
  assert.ok(popup.storage.speedProfiles["claude|||fast-model|none"]);
});

test("기존 설정을 보존하고 직접 조정한 값과 일치하는 최적화 기준을 표시한다", async () => {
  const popup = await createPopup({ batchSize: 30, maxChars: 5000, concurrency: 3 });
  assert.equal(popup.element("batch-preset").value, "custom");
  await popup.emit("concurrency", "input", "2");
  assert.equal(popup.element("batch-preset").value, "cost");
  await popup.emit("batch-size", "input", "22");
  await popup.flush();
  const reopened = await createPopup(popup.storage);
  assert.equal(reopened.element("batch-preset").value, "custom");
  assert.equal(reopened.element("batch-size").value, 22);
});

test("Claude 선택과 재실행 시 서비스별 API 키·모델을 보존한다", async () => {
  const popup = await createPopup({
    provider: "openai",
    credentials: {
      openai: { apiKey: "openai-key", model: "gpt-model" },
      claude: { apiKey: "claude-key", model: "claude-haiku-4-5" },
    },
  });
  await popup.emit("provider", "change", "claude");
  assert.equal(popup.element("api-key").value, "claude-key");
  assert.equal(popup.element("model").value, "claude-haiku-4-5");
  await popup.emit("model", "change", "claude-sonnet-4-6");
  await popup.flush();
  const reopened = await createPopup(popup.storage);
  assert.equal(reopened.element("provider").value, "claude");
  assert.equal(reopened.element("model").value, "claude-sonnet-4-6");
  await reopened.emit("provider", "change", "openai");
  assert.equal(reopened.element("api-key").value, "openai-key");
  assert.equal(reopened.element("model").value, "gpt-model");
});

test("제거된 서비스의 저장 설정은 OpenAI 선택으로 복구하고 다른 자격증명을 섞지 않는다", async () => {
  const popup = await createPopup({
    provider: "removed-provider",
    credentials: {
      "removed-provider": { apiKey: "old-key", model: "old-model" },
      openai: { apiKey: "openai-key", model: "gpt-model" },
    },
  });
  assert.equal(popup.element("provider").value, "openai");
  assert.equal(popup.element("api-key").value, "openai-key");
  assert.equal(popup.element("model").value, "gpt-model");
  await popup.run("saveSettings()");
  assert.equal(popup.storage.provider, "openai");
});

test("OpenRouter 라우팅 선택은 카탈로그 접미사와 수동 추론·실행 제공자를 보존한다", async () => {
  const urls = [];
  const popup = await createPopup({
    provider: "openrouter", reasoningEffort: "low",
    credentials: { openrouter: { apiKey: "key", model: "test/model:free:nitro", providerSlug: "second" } },
    openrouterModelReasoning: {
      "test/model": { mandatory: true, supported_efforts: ["high"] },
      "test/model:free": { mandatory: false, supported_efforts: ["low", "high"] },
    },
  }, [], async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ data: { endpoints: [
      { status: 0, tag: "first" }, { status: 0, tag: "second" },
    ] } }) };
  });
  assert.equal(popup.element("openrouter-routing-field").hidden, false);
  assert.equal(popup.element("openrouter-routing").value, "nitro");
  assert.equal(popup.select.value, "low");
  assert.ok(urls[0].endsWith("test/model%3Afree/endpoints"));
  await popup.emit("openrouter-routing", "change", "floor");
  await popup.flush();
  assert.equal(popup.element("model").value, "test/model:free:floor");
  assert.equal(popup.storage.credentials.openrouter.model, "test/model:free:floor");
  assert.equal(popup.storage.credentials.openrouter.providerSlug, "second");
  assert.equal(popup.select.value, "low");
  assert.equal(urls.length, 1);
  const reopened = await createPopup(popup.storage);
  assert.equal(reopened.element("openrouter-routing").value, "floor");
});

test("수동 조합은 마지막 정렬 접미사를 표시하고 선택 시 정렬 접미사만 교체한다", async () => {
  const popup = await createPopup({ provider: "openrouter" });
  await popup.emit("model", "change", "test/model:nitro:free:exacto:online");
  assert.equal(popup.element("openrouter-routing").value, "exacto");
  await popup.emit("openrouter-routing", "change", "floor");
  assert.equal(popup.element("model").value, "test/model:free:online:floor");
  await popup.emit("openrouter-routing", "change", "");
  assert.equal(popup.element("model").value, "test/model:free:online");
  await popup.emit("model", "change", "");
  assert.equal(popup.element("openrouter-routing").disabled, true);
});

test("모델 검색 입력과 자동 저장은 라우팅 select를 건드리지 않고 확정 시 동기화한다", async () => {
  const popup = await createPopup({
    provider: "openrouter",
    credentials: { openrouter: { model: "test/old:nitro" } },
  });
  const routing = popup.element("openrouter-routing");
  const field = popup.element("openrouter-routing-field");
  let writes = 0;
  for (const [element, property] of [[routing, "value"], [routing, "disabled"], [field, "hidden"]]) {
    let value = element[property];
    Object.defineProperty(element, property, {
      get() { return value; },
      set(next) { writes++; value = next; },
    });
  }
  const candidates = popup.element("model-list").options;
  for (const text of ["", "t", "test/", "test/new", "test/new:floor"]) {
    await popup.emit("model", "input", text);
    await popup.flush();
    assert.equal(writes, 0);
    assert.equal(popup.element("model-list").options, candidates);
  }
  assert.equal(routing.value, "nitro");
  await popup.emit("model", "change", "test/new:floor");
  assert.equal(routing.value, "floor");
  const afterCommit = writes;
  await popup.run("saveSettings()");
  assert.equal(writes, afterCommit);
  assert.equal(popup.storage.credentials.openrouter.model, "test/new:floor");
});

test("라우팅 접미사는 기본 모델 메타데이터를 사용하되 미지원 free를 유료 모델로 대체하지 않는다", async () => {
  const popup = await createPopup({
    provider: "openrouter",
    openrouterModelReasoning: { "test/model": { mandatory: true, supported_efforts: ["high"] } },
  });
  await popup.emit("model", "change", "test/model:nitro");
  assert.equal(popup.select.value, "high");
  await popup.emit("model", "change", "test/model:free:nitro");
  assert.equal(popup.select.value, "default");
  await popup.run("saveSettings()");
  assert.equal(popup.storage.credentials.openrouter.model, "test/model:free:nitro");
});

test("다른 서비스에서는 라우팅 UI를 숨기며 OpenRouter 접미사는 서비스 전환 후 복원한다", async () => {
  const popup = await createPopup({
    provider: "openrouter",
    credentials: { openrouter: { model: "test/model:exacto" }, openai: { model: "gpt-model" } },
  });
  await popup.emit("provider", "change", "openai");
  assert.equal(popup.element("openrouter-routing-field").hidden, true);
  await popup.emit("openrouter-routing", "change", "floor");
  assert.equal(popup.element("model").value, "gpt-model");
  await popup.emit("provider", "change", "openrouter");
  assert.equal(popup.element("model").value, "test/model:exacto");
  assert.equal(popup.element("openrouter-routing").value, "exacto");
});

test("Claude 모델 조회는 전용 인증과 페이지 순회를 사용해 후보를 표시한다", async () => {
  const popup = await createPopup({ provider: "claude", credentials: { claude: { apiKey: "claude-key" } } });
  const requests = [];
  popup.run("globalThis").fetch = async (url, options) => {
    requests.push({ url, ...options });
    const page = requests.length === 1
      ? { data: [{ id: "claude-sonnet-4-6" }], has_more: true, last_id: "claude-sonnet-4-6" }
      : { data: [{ id: "claude-haiku-4-5" }, { id: "claude-sonnet-4-6" }], has_more: false };
    return { ok: true, text: async () => JSON.stringify(page) };
  };
  await popup.run("fetchModelOptions()");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://api.anthropic.com/v1/models?limit=1000");
  assert.match(requests[1].url, /&after_id=claude-sonnet-4-6$/);
  for (const request of requests) {
    assert.equal(request.headers["x-api-key"], "claude-key");
    assert.equal(request.headers["anthropic-version"], "2023-06-01");
    assert.equal(request.headers["anthropic-dangerous-direct-browser-access"], "true");
    assert.equal(request.headers.Authorization, undefined);
  }
  assert.deepEqual(Array.from(popup.element("model-list").options, (option) => option.value),
    ["claude-haiku-4-5", "claude-sonnet-4-6"]);
});

const modelReasoning = {
  optional: { mandatory: false, supported_efforts: ["high", "low", "none"] },
  required: { mandatory: true, supported_efforts: ["high", "low", "minimal"] },
  lowOnly: { mandatory: true, supported_efforts: ["high", "low"] },
  highOnly: { mandatory: true, supported_efforts: ["high"] },
  unrestricted: { mandatory: true, supported_efforts: null },
  budgetOnly: { mandatory: true, supports_max_tokens: true },
  plain: null,
};

function settings(overrides = {}) {
  return {
    provider: "openrouter",
    credentials: { openrouter: { apiKey: "test-key", model: "optional" } },
    openrouterModelReasoning: modelReasoning,
    ...overrides,
  };
}

test("OpenRouter 모델 선택 시 없음 또는 지원하는 최저 추론 강도로 자동 저장한다", async () => {
  const popup = await createPopup(settings());
  for (const [model, expected] of [
    ["required", "minimal"], ["lowOnly", "low"], ["highOnly", "high"],
    ["unrestricted", "minimal"], ["budgetOnly", "default"],
    ["unknown", "default"], ["optional", "none"], ["plain", "none"],
  ]) {
    await popup.emit("model", model === "unknown" ? "change" : "input", model);
    assert.equal(popup.select.value, expected, model);
    assert.ok(popup.select.options.some((option) => option.value === expected && !option.disabled));
    await popup.flush();
    assert.equal(popup.storage.reasoningEffort, expected);
    assert.equal(popup.storage.credentials.openrouter.model, model);
  }
});

test("필수 모델은 없음을 비활성화하고 change 이벤트만으로도 설정을 저장한다", async () => {
  const popup = await createPopup(settings());
  await popup.emit("model", "change", "lowOnly");
  assert.equal(popup.select.options.find((option) => option.value === "none").disabled, true);
  assert.equal(popup.select.options.find((option) => option.value === "minimal").disabled, true);
  await popup.flush();
  assert.equal(popup.storage.reasoningEffort, "low");
  await popup.emit("model", "change", "optional");
  assert.equal(popup.select.options.find((option) => option.value === "none").disabled, false);
});

test("모델 가져오기는 추론 정보를 보존하고 현재 모델에도 즉시 적용한다", async () => {
  const popup = await createPopup(settings({
    credentials: { openrouter: { apiKey: "test-key", model: "required" } },
    openrouterModelReasoning: {},
  }), Object.entries(modelReasoning).map(([id, reasoning]) => ({ id, reasoning })));
  await popup.run("fetchModelOptions()");
  assert.deepEqual(popup.storage.openrouterModelReasoning, modelReasoning);
  assert.equal(popup.select.value, "minimal");
  await popup.flush();
  const reopened = await createPopup(popup.storage);
  await reopened.emit("model", "input", "lowOnly");
  assert.equal(reopened.select.value, "low");
});

test("팝업 재실행 시 필수 모델의 없음은 보정하되 유효한 수동 설정은 유지한다", async () => {
  const stored = settings({ credentials: { openrouter: { apiKey: "test-key", model: "required" } } });
  const popup = await createPopup(stored);
  assert.equal(popup.select.value, "minimal");
  await popup.emit("reasoning-effort", "input", "high");
  await popup.emit("model", "change", "required");
  assert.equal(popup.select.value, "high");
  await popup.flush();
  const reopened = await createPopup(popup.storage);
  assert.equal(reopened.select.value, "high");
});

test("다른 서비스는 추론 강도를 자동 변경하지 않고 OpenRouter 복귀 시 다시 적용한다", async () => {
  const popup = await createPopup(settings({
    credentials: {
      openrouter: { apiKey: "test-key", model: "required" },
      openai: { apiKey: "test-key", model: "other" },
    },
  }));
  await popup.emit("provider", "change", "openai");
  assert.equal(popup.select.options.find((option) => option.value === "none").disabled, false);
  await popup.emit("reasoning-effort", "input", "low");
  await popup.emit("model", "input", "another");
  assert.equal(popup.select.value, "low");
  await popup.emit("provider", "change", "openrouter");
  assert.equal(popup.select.value, "minimal");
});

test("모델 조회 도중 서비스를 바꾸면 늦은 응답이 현재 선택을 덮어쓰지 않는다", async () => {
  const popup = await createPopup(settings(), [{ id: "required", reasoning: modelReasoning.required }]);
  const request = popup.run("fetchModelOptions()");
  await popup.emit("provider", "change", "openai");
  await request;
  assert.equal(popup.element("model-list").options.length, 0);
  assert.equal(popup.element("provider").value, "openai");
});

test("OpenRouter에서 조회한 437개 모델을 표시하고 검색과 선택을 지원한다", async () => {
  const items = Array.from({ length: 437 }, (_, i) => ({ id: `test/m${i}` }));
  const popup = await createPopup({}, items);
  await popup.emit("provider", "change", "openrouter");
  await popup.emit("api-key", "input", "test-key");
  await popup.emit("fetch-models-button", "click", "");
  const list = popup.element("model-list");
  assert.equal(list.hidden, false);
  assert.equal(list.options.length, 437);
  assert.ok(list.options.every((option) => option.textContent === option.value && !option.hidden));
  await popup.emit("model", "input", "M436");
  assert.deepEqual(list.options.filter((option) => !option.hidden).map((option) => option.value), ["test/m436"]);
  await popup.emit("model-list", "click", "test/m436");
  assert.equal(list.hidden, true);
  assert.equal(popup.element("model").value, "test/m436");
  await popup.flush();
  assert.equal(popup.storage.credentials.openrouter.model, "test/m436");
  await popup.emit("model", "input", "custom/model");
  assert.equal(list.hidden, true);
  assert.equal(popup.element("model").value, "custom/model");
  await popup.emit("model", "input", "");
  assert.equal(list.hidden, false);
  assert.ok(list.options.every((option) => !option.hidden));
  await popup.emit("provider", "change", "openai");
  assert.equal(list.hidden, true);
  assert.equal(list.options.length, 0);
});

test("부분 검색 중에는 콤보박스를 다시 만들지 않고 모델 선택 시에만 추론을 갱신한다", async () => {
  const popup = await createPopup(settings(), Object.entries(modelReasoning)
    .map(([id, reasoning]) => ({ id, reasoning })));
  await popup.run("fetchModelOptions()");
  const candidates = [...popup.element("model-list").options];
  const reasoningOptions = [...popup.select.options];
  for (const value of ["", "r", "re", "req", "re", "l", "low"]) {
    await popup.emit("model", "input", value);
    await popup.flush();
    assert.equal(popup.select.value, "none");
    assert.deepEqual(popup.select.options, reasoningOptions);
    assert.deepEqual(popup.element("model-list").options, candidates);
    assert.equal(popup.element("model").value, value);
  }
  await popup.emit("model", "input", "lowOnly");
  assert.equal(popup.select.value, "low");
  const selectedOptions = [...popup.select.options];
  await popup.emit("model", "change", "lowOnly");
  assert.deepEqual(popup.select.options, selectedOptions);
});

test("미조회 모델은 입력 확정이나 번역 직전 저장 시 기본값으로 보정한다", async () => {
  const popup = await createPopup(settings());
  await popup.emit("model", "input", "custom-model");
  assert.equal(popup.select.value, "none");
  await popup.run("saveSettings()");
  assert.equal(popup.storage.reasoningEffort, "default");
  await popup.emit("model", "input", "required");
  await popup.emit("model", "change", "another-custom-model");
  assert.equal(popup.select.value, "default");
});

const providerModels = ["test/multi", "test/single", "test/empty"].map((id) => ({
  id, reasoning: { mandatory: false },
}));
const providerEndpoints = {
  multi: [
    { tag: "deepinfra/turbo", provider_name: "DeepInfra", status: 0 },
    { tag: "groq", provider_name: "Groq", status: 0 },
    { tag: "groq", provider_name: "Groq", status: 0 },
    { tag: "offline", provider_name: "Offline", status: -1 },
    { provider_name: "Missing tag", status: 0 },
  ],
  single: [{ tag: "groq", provider_name: "Groq", status: 0 }],
  empty: [],
};

function endpointResponse(endpoints) {
  return { ok: true, json: async () => ({ data: { endpoints } }) };
}

async function createProviderPopup(endpointFetch, stored = {}) {
  return createPopup(settings({
    credentials: { openrouter: { apiKey: "test-key", model: "" } },
    openrouterModelReasoning: Object.fromEntries(providerModels.map((model) => [model.id, model.reasoning])),
    ...stored,
  }), providerModels, endpointFetch || (async (url) => endpointResponse(
    providerEndpoints[url.split("/").at(-2)] ?? [],
  )));
}

test("모델별 정상 실행 제공자를 식별자로 중복 제거하고 검색 후보에 표시한다", async () => {
  const popup = await createProviderPopup();
  await popup.emit("model", "input", "test/multi");
  const list = popup.element("openrouter-provider-list");
  assert.equal(list.hidden, false);
  assert.deepEqual(Array.from(list.options, (option) => [option.value, option.textContent]), [
    ["deepinfra/turbo", "DeepInfra (deepinfra/turbo)"], ["groq", "Groq (groq)"],
  ]);
  const options = [...list.options];
  for (const value of ["d", "deep", "deepinfra/turbo"]) {
    await popup.emit("openrouter-provider", "input", value);
    assert.equal(popup.element("openrouter-provider").value, value);
    assert.deepEqual(list.options, options);
  }
  await popup.flush();
  assert.equal(popup.storage.credentials.openrouter.providerSlug, "deepinfra/turbo");
  assert.equal(popup.element("openrouter-provider").disabled, false);
});

test("실행 제공자 이름과 식별자로 검색하고 목록에서 선택한 식별자를 저장한다", async () => {
  const popup = await createProviderPopup(async () => endpointResponse([
    { tag: "google-vertex/us-east5", provider_name: "Google Cloud", status: 0 },
    { tag: "groq", provider_name: "Groq", status: 0 },
  ]));
  await popup.emit("model", "change", "test/multi");
  const input = popup.element("openrouter-provider");
  const list = popup.element("openrouter-provider-list");
  assert.equal(input.value, "");
  assert.equal(list.hidden, false);
  for (const query of ["CLOUD", "US-East5"]) {
    await popup.emit("openrouter-provider", "input", query);
    assert.deepEqual(list.options.filter((o) => !o.hidden).map((o) => o.value), ["google-vertex/us-east5"]);
  }
  await popup.emit("openrouter-provider-list", "click", "google-vertex/us-east5");
  assert.equal(list.hidden, true);
  assert.equal(input.value, "google-vertex/us-east5");
  await popup.flush();
  assert.equal(popup.storage.credentials.openrouter.providerSlug, "google-vertex/us-east5");
  await popup.emit("openrouter-provider", "click", input.value);
  assert.equal(list.hidden, false);
  assert.ok(list.options.every((o) => !o.hidden));
  await popup.emit("openrouter-provider", "input", "");
  await popup.flush();
  assert.equal(popup.storage.credentials.openrouter.providerSlug, "");
  await popup.emit("provider", "change", "openai");
  assert.equal(list.hidden, true);
  assert.equal(list.options.length, 0);
});

test("단일 실행 제공자는 자동 저장하고 제공자 입력만 잠그며 모델 전환 시 해제한다", async () => {
  const popup = await createProviderPopup();
  await popup.emit("model", "input", "test/single");
  assert.equal(popup.element("openrouter-provider").value, "groq");
  assert.equal(popup.element("openrouter-provider").disabled, true);
  assert.equal(popup.element("openrouter-provider-list").hidden, true);
  assert.notEqual(popup.element("model").disabled, true);
  await popup.flush();
  assert.equal(popup.storage.credentials.openrouter.providerSlug, "groq");
  await popup.emit("model", "input", "test/multi");
  assert.equal(popup.element("openrouter-provider").value, "");
  assert.equal(popup.element("openrouter-provider").disabled, false);
  await popup.emit("model", "input", "test/single");
  await popup.emit("model", "input", "test/empty");
  assert.equal(popup.element("openrouter-provider").value, "");
  assert.equal(popup.element("openrouter-provider").disabled, false);
  assert.equal(popup.element("openrouter-provider-list").options.length, 0);
});

test("모델 목록 새로고침과 팝업 재실행 시 실행 제공자를 조회하고 유효한 선택을 유지한다", async () => {
  let calls = 0;
  const popup = await createProviderPopup(async () => {
    calls += 1;
    return endpointResponse(providerEndpoints.multi);
  }, { credentials: { openrouter: { apiKey: "test-key", model: "test/multi", providerSlug: "deepinfra" } } });
  assert.equal(calls, 1);
  assert.equal(popup.element("openrouter-provider").value, "deepinfra");
  await popup.run("fetchModelOptions()");
  assert.equal(calls, 2);
  assert.equal(popup.element("model-list").options.length, 3);
  await popup.emit("model", "change", "test/multi");
  assert.equal(calls, 2);
});

test("부분 모델 검색은 요청하지 않으며 늦은 엔드포인트 응답을 무시한다", async () => {
  let resolveFirst;
  let calls = 0;
  const popup = await createProviderPopup(async () => {
    calls += 1;
    return calls === 1 ? new Promise((resolve) => { resolveFirst = resolve; }) : endpointResponse(providerEndpoints.multi);
  });
  const first = popup.emit("model", "input", "test/single");
  await popup.emit("model", "input", "test/m");
  assert.equal(calls, 1);
  await popup.emit("model", "input", "test/multi");
  resolveFirst(endpointResponse(providerEndpoints.single));
  await first;
  assert.equal(popup.element("openrouter-provider").disabled, false);
  assert.equal(popup.element("openrouter-provider-list").options.length, 2);
  await popup.emit("provider", "change", "openai");
  assert.equal(popup.element("openrouter-provider-list").options.length, 0);
});

test("실행 제공자 조회 실패 시 기존 수동 입력을 보존하며 다음 조회로 복구한다", async () => {
  let fail = true;
  const popup = await createProviderPopup(async () => fail
    ? { ok: false, status: 503 }
    : endpointResponse(providerEndpoints.single), {
    credentials: { openrouter: { apiKey: "test-key", model: "test/single", providerSlug: "manual" } },
  });
  assert.equal(popup.element("openrouter-provider").value, "manual");
  assert.equal(popup.element("openrouter-provider").disabled, false);
  assert.match(popup.element("openrouter-provider-notice").textContent, /503/);
  fail = false;
  await popup.run("updateProviderOptions()");
  assert.equal(popup.element("openrouter-provider").value, "groq");
  assert.equal(popup.element("openrouter-provider").disabled, true);
});

test("번역 직전 저장은 진행 중인 엔드포인트 조회와 단일 제공자 선택을 기다린다", async () => {
  let complete;
  const popup = await createProviderPopup(() => new Promise((resolve) => { complete = resolve; }));
  const selection = popup.emit("model", "input", "test/single");
  const save = popup.run("saveSettings()");
  complete(endpointResponse(providerEndpoints.single));
  await selection;
  await save;
  assert.equal(popup.storage.credentials.openrouter.providerSlug, "groq");
});

test("게이트웨이 주소를 API 기본 주소로 정규화하고 잘못된 주소를 거부한다", async () => {
  const popup = await createPopup();
  for (const [input, expected] of [
    ["https://llm.example.com", "https://llm.example.com/v1"],
    [" http://localhost:4000/ ", "http://localhost:4000/v1"],
    ["https://llm.example.com/v1/", "https://llm.example.com/v1"],
    ["https://llm.example.com/v1/chat/completions", "https://llm.example.com/v1"],
    ["https://llm.example.com/api/v1/models?x=1#y", "https://llm.example.com/api/v1"],
    ["llm.example.com", ""],
    ["localhost:4000", ""],
    ["ftp://llm.example.com", ""],
    ["https://user:pass@llm.example.com", ""],
    ["", ""],
  ]) {
    assert.equal(popup.run(`normalizeGatewayUrl(${JSON.stringify(input)})`), expected, input);
  }
});

test("게이트웨이 선택 시 전용 주소를 표시하고 추론 강도를 숨기며 저장값을 복원한다", async () => {
  const popup = await createPopup({
    reasoningEffort: "low",
    credentials: { openai: { apiKey: "openai-key", model: "gpt-model" } },
  });
  assert.equal(popup.element("gateway-url-field").hidden, true);
  assert.equal(popup.element("reasoning-field").hidden, false);
  await popup.emit("provider", "change", "gateway");
  assert.equal(popup.element("gateway-url-field").hidden, false);
  assert.equal(popup.element("reasoning-field").hidden, true);
  assert.equal(popup.element("api-key").value, "");
  popup.element("model").value = "team-model";
  await popup.emit("gateway-url", "input", "https://llm.example.com");
  await popup.flush();
  assert.equal(popup.element("gateway-url").value, "https://llm.example.com");
  assert.equal(popup.storage.credentials.gateway.baseUrl, "https://llm.example.com/v1");
  assert.equal(popup.storage.reasoningEffort, "low");
  const reopened = await createPopup(popup.storage);
  assert.equal(reopened.element("gateway-url").value, "https://llm.example.com/v1");
  assert.notEqual(reopened.element("settings").open, true);
  await reopened.emit("provider", "change", "openai");
  assert.equal(reopened.element("reasoning-field").hidden, false);
  assert.equal(reopened.element("api-key").value, "openai-key");
  await reopened.run("saveSettings()");
  assert.equal("baseUrl" in reopened.storage.credentials.openai, false);
});

test("게이트웨이 모델 조회는 해당 호스트 권한만 요청하고 API 키 없이 동작한다", async () => {
  const popup = await createPopup({
    provider: "gateway", credentials: { gateway: { baseUrl: "http://localhost:4000" } },
  }, [{ id: "team-model" }]);
  await popup.run("fetchModelOptions()");
  assert.deepEqual(popup.permissions.requests, ["http://localhost/*"]);
  assert.equal(popup.requests[0].url, "http://localhost:4000/v1/models");
  assert.equal("Authorization" in popup.requests[0].headers, false);
  assert.equal(popup.element("model-list").options[0].value, "team-model");
  popup.element("api-key").value = "key";
  await popup.run("fetchModelOptions()");
  assert.equal(popup.requests[1].headers.Authorization, "Bearer key");
});

test("게이트웨이 권한이 거부되거나 주소가 잘못되면 요청하지 않고 안내한다", async () => {
  const popup = await createPopup({
    provider: "gateway", credentials: { gateway: { model: "m", baseUrl: "https://llm.example.com/v1" } },
  });
  popup.permissions.granted = false;
  await popup.run("fetchModelOptions()");
  assert.match(popup.element("model-notice").textContent, /권한/);
  await popup.run("startTranslation()");
  assert.match(popup.element("notice").textContent, /권한/);
  await popup.run("runSpeedTest()");
  assert.match(popup.element("speed-notice").textContent, /권한/);
  assert.equal(popup.requests.length, 0);
  popup.element("gateway-url").value = "llm.example.com";
  await popup.run("startTranslation()");
  assert.match(popup.element("notice").textContent, /게이트웨이 주소/);
  assert.equal(popup.permissions.requests.length, 3);
});

test("게이트웨이가 인증을 요구하면 API 키가 없을 때만 입력을 안내한다", async () => {
  const popup = await createPopup({
    provider: "gateway", credentials: { gateway: { baseUrl: "https://llm.example.com/v1" } },
  });
  let focused = 0;
  popup.element("api-key").focus = () => { focused++; };
  popup.requests.status = 401;
  await popup.run("fetchModelOptions()");
  assert.match(popup.element("model-notice").textContent, /API 키가 필요합니다/);
  assert.equal(focused, 1);
  assert.equal(popup.element("fetch-models-button").disabled, false);
  popup.element("api-key").value = "wrong-key";
  await popup.run("fetchModelOptions()");
  assert.match(popup.element("model-notice").textContent, /HTTP 401/);
  popup.element("api-key").value = "";
  popup.requests.status = 500;
  await popup.run("fetchModelOptions()");
  assert.match(popup.element("model-notice").textContent, /HTTP 500/);
  assert.equal(focused, 1);
});

test("콘텐츠 스크립트가 응답하지 않으면 다시 주입한 뒤 번역을 시작한다", async () => {
  const popup = await createPopup({
    provider: "claude", credentials: { claude: { apiKey: "key", model: "model" } },
  });
  const sent = [];
  const injected = [];
  let alive = false;
  let closed = 0;
  popup.run("chrome.tabs").query = async () => [{ id: 7 }];
  popup.run("chrome.tabs").sendMessage = async (tabId, message) => {
    sent.push([tabId, message.type]);
    if (!alive) throw new Error("Could not establish connection. Receiving end does not exist.");
    return { ok: true };
  };
  popup.run("chrome").scripting = {
    async executeScript({ target, files, func }) {
      injected.push([target.tabId, files?.[0] ?? typeof func]);
      if (files) alive = true;
    },
  };
  popup.run("window").close = () => { closed++; };

  await popup.run("startTranslation()");
  assert.deepEqual(injected, [[7, "function"], [7, "src/content.js"]]);
  assert.deepEqual(sent, [[7, "start-translation"], [7, "start-translation"]]);
  assert.equal(closed, 1);

  await popup.run("startTranslation()");
  assert.equal(injected.length, 2, "응답하는 탭에는 다시 주입하지 않음");
  assert.equal(closed, 2);
});

test("스크립트를 주입할 수 없는 페이지는 번역 불가 안내를 표시한다", async () => {
  const popup = await createPopup({
    provider: "claude", credentials: { claude: { apiKey: "key", model: "model" } },
  });
  let closed = 0;
  popup.run("chrome.tabs").query = async () => [{ id: 3 }];
  popup.run("chrome.tabs").sendMessage = async () => { throw new Error("no receiver"); };
  popup.run("chrome").scripting = {
    async executeScript() { throw new Error("Cannot access a chrome:// URL"); },
  };
  popup.run("window").close = () => { closed++; };
  await popup.run("startTranslation()");
  assert.match(popup.element("notice").textContent, /이 페이지에서는 번역을 실행할 수 없습니다/);
  assert.equal(closed, 0);
});

test("기존 용어집을 한국어 용어집으로 옮기고 대상 언어별로 따로 저장한다", async () => {
  const popup = await createPopup({ glossary: "Home=홈", tone: "jondaenmal" });
  const glossary = popup.element("glossary");
  assert.equal(popup.element("target-lang").value, "ko");
  assert.equal(glossary.value, "Home=홈");
  assert.equal(popup.element("tone-field").hidden, false);

  await popup.emit("target-lang", "change", "ja");
  assert.equal(glossary.value, "");
  assert.equal(popup.element("tone-field").hidden, true);
  assert.match(popup.element("target-lang-notice").textContent, /새로 고친 뒤/);
  await popup.emit("glossary", "input", "Home=ホーム");
  await popup.flush();
  assert.equal(popup.storage.targetLang, "ja");
  assert.equal(popup.storage.tone, "jondaenmal");
  assert.deepEqual(popup.storage.glossaries, { ko: "Home=홈", ja: "Home=ホーム" });

  const reopened = await createPopup(popup.storage);
  assert.equal(reopened.element("target-lang").value, "ja");
  assert.equal(reopened.element("glossary").value, "Home=ホーム");
  await reopened.emit("target-lang", "change", "ko");
  assert.equal(reopened.element("glossary").value, "Home=홈");
  assert.equal(reopened.element("tone-field").hidden, false);
});

test("한국어 외의 용어집은 비워 둘 수 있고 한국어 용어집만 기본값으로 복원한다", async () => {
  const popup = await createPopup({ targetLang: "en", glossaries: { en: "가=A" } });
  await popup.emit("glossary", "input", "");
  await popup.run("saveSettings()");
  assert.equal(popup.storage.glossaries.en, "");
  await popup.emit("target-lang", "change", "ko");
  await popup.emit("glossary", "input", "");
  await popup.run("saveSettings()");
  assert.match(popup.storage.glossaries.ko, /Sam Altman=샘 올트먼/);
});
