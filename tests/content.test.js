import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createI18n } from "./i18n-mock.js";

const source = await readFile(new URL("../src/content.js", import.meta.url), "utf8");
const url = "https://get.crackerbox.app/crackerbox/install/";

function createContent(responses = [], hostname = "www.reddit.com") {
  class Element {
    constructor(html) {
      this.tagName = "P";
      this.innerHTML = html;
      this.textContent = `Install ${url}`;
      this.isConnected = true;
      this.parentElement = null;
    }
    getAttribute() { return null; }
    cloneNode() { return new Element(this.innerHTML); }
    querySelectorAll() { return []; }
    replaceChildren(fragment) { this.innerHTML = fragment.textContent; }
    getRootNode() { return {}; }
    getBoundingClientRect() {
      return { top: 10, bottom: 30, left: 10, right: 110, width: 100, height: 20 };
    }
    closest(selector) {
      if (selector.includes("advertise-button") && this.tagName === "ADVERTISE-BUTTON") return this;
      if (selector.includes('[data-part="advertise"]') && this.dataPart === "advertise") return this;
      return this.parentElement?.closest(selector) ?? null;
    }
    querySelector(selector) { return this.child?.closest(selector) ?? null; }
  }
  const window = { innerWidth: 1024, innerHeight: 768 };
  const timers = [];
  const requests = [];
  let change;

  const context = vm.createContext({
    window, Element, performance, document: {}, ShadowRoot: class {},
    getComputedStyle: (el) => ({ display: el.display ?? "block", visibility: "visible" }),
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    location: { hostname },
    chrome: {
      i18n: createI18n(),
      storage: {
        local: { async get() { return {}; } },
        onChanged: { addListener(fn) { change = fn; } },
      },
      runtime: {
        onMessage: { addListener() {} },
        async sendMessage({ segments }) {
          requests.push([...segments]);
          return responses.shift();
        },
      },
    },
  });
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, `
    let cleared = 0;
    let scans = 0;
    clearTranslationOverlay = () => { cleared++; };
    const originalScan = scheduleScan;
    scheduleScan = (root) => { scans++; originalScan(root); };
    const scanned = [];
    collectBlocks = (el) => scanned.push(el);
    observeBlocks = () => {};
    sortByViewportPriority = () => {};
    isStableOverlayTarget = () => false;
    restoreProtectedHtml = (html) => html === "invalid-placeholder" ? null : { textContent: html };
    fragmentToHtml = (fragment) => fragment.textContent;
    const stop = stopTranslation;
    const notices = [];
    showToast = (text, kind) => { notices.push({ text, kind }); lastToastKind = kind; };
    stopTranslation = () => { active = false; };
    active = true;
    window.test = {
      blockContainer, isTranslatableBlock,
      translateBatch, queuedBlocks, failedBlocks, scanned, stop, notices, skippedSources,
      queue(...elements) {
        for (const el of elements) pendingBlocks.add(el);
        scheduleFlush();
      },
      get active() { return active; },
      get inFlight() { return inFlightBatches; },
      getBlockSourceKey, matchesPreparedBlock, createAppliedState, handleMutations,
      overlayTranslationCache, appliedBlockStates, translatedBlocks,
      get cleared() { return cleared; },
      get scans() { return scans; },
    };
  })();`), context);
  return { ...window.test, hooks: window.test, Element, requests, timers, change };
}

test("YouTube 제목 요소를 유지하고 숨겨진 배지 옆의 댓글 본문도 수집한다", () => {
  const api = createContent([], "www.youtube.com");
  function element(tagName, display, parentElement, id = "") {
    const el = Object.assign(new api.Element("中文"), {
      tagName, display, parentElement, id, children: [],
      matches(selector) {
        const tag = tagName.toLowerCase();
        return selector.split(", ").some((part) =>
          (parentElement?.tagName === "H1" && part === `h1 > ${tag}`) ||
          part === `${tag}#${id}`);
      },
    });
    parentElement?.children.push(el);
    return el;
  }
  const heading = element("H1", "flow-root");
  const title = element("YT-FORMATTED-STRING", "inline", heading);
  const content = element("DIV", "flow-root");
  element("YT-PDG-COMMENT-CHIP-RENDERER", "none", content);
  const comment = element("YT-ATTRIBUTED-STRING", "inline", content, "content-text");
  for (const host of [title, comment]) {
    const span = element("SPAN", "inline", host);
    assert.equal(api.blockContainer(span), host);
    assert.equal(api.isTranslatableBlock(host), true);
    assert.equal(api.isTranslatableBlock(host.parentElement), false);
  }
});

test("Reddit 목록의 일반 텍스트 캐시를 링크가 있는 상세 본문에 재사용하지 않는다", () => {
  const api = createContent();
  const summary = new api.Element(`Install ${url}`);
  const detail = new api.Element(`Install <a href="${url}">${url}</a>`);
  api.overlayTranslationCache.set(api.getBlockSourceKey(summary), { text: "설치" });
  assert.equal(api.overlayTranslationCache.get(api.getBlockSourceKey(detail)), undefined);
  const recreated = new api.Element(detail.innerHTML);
  api.overlayTranslationCache.set(api.getBlockSourceKey(detail), { text: "링크 포함" });
  assert.equal(api.overlayTranslationCache.get(api.getBlockSourceKey(recreated)).text, "링크 포함");
});

test("제공자 모듈에서 재시도를 마친 빈 응답은 경고 없이 건너뛴다", async () => {
  const responses = [
    { error: "response has no usable translations (top-level keys: none)", errorCode: "no_usable_translations" },
    { translations: [] },
  ];
  const api = createContent(responses);
  const el = new api.Element("Home");
  api.queuedBlocks.add(el);
  await api.translateBatch([{ el, html: "Home" }]);
  assert.equal(api.hooks.active, true);
  assert.equal(api.skippedSources.has(el), true);
  assert.equal(api.notices.some((notice) => notice.kind === "error"), false);
  assert.equal(api.queuedBlocks.has(el), false);
  assert.equal(api.hooks.inFlight, 0);
  await api.translateBatch([]);
  assert.equal(responses.length, 0);
  assert.equal(api.hooks.active, true);
  assert.equal(api.hooks.inFlight, 0);
});

test("Reddit에서 화면에 남은 미적용 항목만 한 번 안내하고 다음 스크롤에 반복하지 않는다", async () => {
  const api = createContent([
    { translations: ["invalid-placeholder", "invalid-placeholder", "invalid-placeholder", "성공"] },
    { translations: ["다음"] },
  ]);
  const visible = new api.Element("Visible");
  const above = new api.Element("Above");
  const ad = new api.Element("Ad");
  api.queue(visible, above, ad, new api.Element("Success"));
  api.timers.shift().fn();
  above.getBoundingClientRect = () => ({ top: -100, bottom: -80, left: 10, right: 110, width: 100, height: 20 });
  ad.dataPart = "advertise";
  await settle();
  assert.equal(api.notices.at(-1).kind, "info");
  assert.match(api.notices.at(-1).text, /현재 화면 1개 미적용/);
  api.queue(new api.Element("Next"));
  api.timers.shift().fn();
  await settle();
  assert.match(api.notices.at(-1).text, /번역 완료 \(2개 블록\)/);
  assert.equal(api.notices.filter(({ text }) => text.includes("미적용")).length, 1);
  assert.ok(api.notices.every(({ kind }) => kind !== "error"));
});

test("인증, 크레딧, 호출 제한, 서버 장애 등 제공자 오류는 세션을 중단한다", async () => {
  for (const status of [400, 401, 402, 403, 429, 500, 503]) {
    const api = createContent([{ error: `API error (${status})`, errorCode: null }]);
    await api.translateBatch([{ el: new api.Element("Home"), html: "Home" }]);
    assert.equal(api.hooks.active, false);
    assert.equal(api.hooks.inFlight, 0);
    assert.equal(api.notices.at(-1).kind, "error");
    assert.equal(api.requests.length, 1);
  }
});

test("요청 중 같은 텍스트에 링크가 추가되면 이전 번역의 적용을 거부한다", () => {
  const api = createContent();
  const el = new api.Element(`Install ${url}`);
  const block = { sourceText: el.textContent, sourceKey: api.getBlockSourceKey(el), href: null };
  assert.equal(api.matchesPreparedBlock(el, block), true);
  el.innerHTML = `Install <a href="${url}">${url}</a>`;
  assert.equal(api.matchesPreparedBlock(el, block), false);
});

test("오버레이 적용 후 링크가 추가되거나 주소가 바뀌면 원문을 드러내고 재번역한다", () => {
  for (const initialHtml of [`Install ${url}`, `Install <a href="/old">${url}</a>`]) {
    const api = createContent();
    const el = new api.Element(initialHtml);
    api.appliedBlockStates.set(el, api.createAppliedState(el, el.textContent, "설치", "설치", true));
    api.translatedBlocks.add(el);
    api.handleMutations([{ target: el }]);
    assert.equal(api.hooks.cleared, 0);
    el.innerHTML = `Install <a href="${url}">${url}</a>`;
    api.handleMutations([{ target: el }]);
    assert.equal(api.hooks.cleared, 1);
    assert.equal(api.appliedBlockStates.has(el), false);
    assert.equal(api.translatedBlocks.has(el), false);
    assert.ok(api.hooks.scans > 0);
  }
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("Reddit 광고 버튼과 감싸는 블록, 하위 요소, 재생성된 광고는 전송하지 않는다", async () => {
  const api = createContent([{ translations: ["본문"] }]);
  const button = new api.Element("Advertise");
  button.tagName = "ADVERTISE-BUTTON";
  const wrapper = new api.Element("<advertise-button>Advertise</advertise-button>");
  wrapper.child = button;
  const child = new api.Element("Child");
  child.parentElement = button;
  const shadowChild = new api.Element("Tooltip");
  shadowChild.getRootNode = () => ({ host: button });
  api.handleMutations([{ target: child }, { target: shadowChild }]);
  assert.equal(api.timers.length, 0);
  const post = new api.Element("Post");
  api.queue(wrapper, button, child, shadowChild, post);
  api.timers.shift().fn();
  await settle();
  for (let i = 0; i < 3; i++) {
    const recreated = new api.Element("New button " + i);
    recreated.dataPart = "advertise";
    api.queue(recreated);
    api.timers.shift().fn();
  }
  assert.deepEqual(api.requests, [["Post"]]);
  assert.equal(post.innerHTML, "본문");
});

test("Reddit 이외의 사이트는 동일한 속성을 가진 요소도 번역한다", async () => {
  const api = createContent([{ translations: ["광고"] }], "notreddit.com");
  const el = new api.Element("Advertise");
  el.dataPart = "advertise";
  api.queue(el);
  api.timers.shift().fn();
  await settle();
  assert.equal(el.innerHTML, "광고");
});

test("타임아웃은 해당 배치만 원문으로 남기고 대기 중인 요청을 이어서 처리한다", async () => {
  const api = createContent([
    { error: "request timed out after 60000ms", errorCode: "timeout",
      requestStats: { segmentCount: 1, charCount: 4, timeoutMs: 60000 } },
    { translations: ["다음"] },
    { translations: ["변경"] },
  ]);
  api.change({ concurrency: { newValue: 1 }, batchSize: { newValue: 1 } }, "local");
  const slow = new api.Element("Slow");
  const copy = new api.Element("Slow");
  const next = new api.Element("Next");
  api.queue(slow, copy, next);
  api.timers.shift().fn();
  await settle();
  assert.equal(api.hooks.active, true);
  assert.equal(api.hooks.inFlight, 0);
  assert.equal(next.innerHTML, "다음");
  assert.equal(slow.innerHTML, "Slow");
  assert.equal(copy.innerHTML, "Slow");
  api.queue(slow, copy);
  api.timers.shift().fn();
  assert.deepEqual(api.requests, [["Slow"], ["Next"]]);
  slow.innerHTML = "Changed";
  api.queue(slow);
  api.timers.shift().fn();
  await settle();
  assert.equal(slow.innerHTML, "변경");
  assert.ok(api.notices.every(({ kind }) => kind !== "error"));
});

test("단일 HTML의 JSON 잘림은 한 번만 재시도하고 이후 문단을 계속 번역한다", async () => {
  const error = { error: "Unterminated string", errorCode: "invalid_translation_json" };
  const api = createContent([error, error, { translations: ["다음"] }]);
  const html = "<advertise-button>" + "x".repeat(15619) + "</advertise-button>";
  const el = new api.Element(html);
  api.queue(el);
  api.timers.shift().fn();
  await settle();
  assert.equal(el.innerHTML, html);
  assert.equal(api.requests.length, 2);
  assert.equal(api.notices.at(-1).kind, "info");
  assert.equal(api.hooks.active, true);
  const next = new api.Element("Next");
  api.queue(el, next);
  api.timers.shift().fn();
  await settle();
  assert.equal(api.requests.length, 3);
  assert.equal(next.innerHTML, "다음");
  assert.ok(api.notices.every(({ kind }) => kind !== "error"));
});

test("다중 블록 응답 손상은 두 배치로 나누어 동시 요청 한도 안에서 복구한다", async () => {
  for (const failure of [
    { error: "invalid", errorCode: "invalid_translation_json" },
    { error: "max_tokens", errorCode: "output_truncated" },
    { translations: [] },
  ]) {
    const api = createContent([failure, { translations: ["가", "나"] }, { translations: ["다"] }]);
    api.change({ concurrency: { newValue: 1 } }, "local");
    const blocks = ["A", "B", "C", "A"].map((text) => new api.Element(text));
    api.queue(...blocks);
    api.timers.shift().fn();
    await settle();
    assert.deepEqual(api.requests, [["A", "B", "C"], ["A", "B"], ["C"]]);
    assert.deepEqual(blocks.map((el) => el.innerHTML), ["가", "나", "다", "가"]);
    assert.ok(api.notices.every(({ kind }) => kind !== "error"));
    assert.equal(api.hooks.inFlight, 0);
  }
});

test("기본 설정은 10개 또는 1000자에서 배치를 나누고 최대 5개를 동시에 보낸다", async () => {
  const slow = Promise.withResolvers();
  const api = createContent(Array(7).fill(slow.promise));
  const texts = [
    ...Array.from({ length: 10 }, (_, i) => "A" + i),
    ...Array.from({ length: 6 }, (_, i) => "B".repeat(600) + i),
  ];
  api.queue(...texts.map((text) => new api.Element(text)));
  api.timers.shift().fn();
  assert.deepEqual(api.requests.map((r) => r.length), [10, 1, 1, 1, 1]);
  api.stop();
  slow.resolve({ translations: [] });
  await settle();
});

test("새 문단은 이전 응답을 기다리지 않고 빈 요청 슬롯에서 처리한다", async () => {
  const slow = Promise.withResolvers();
  const api = createContent([slow.promise, { translations: ["둘"] }]);
  const first = new api.Element("One");
  const next = new api.Element("Two");
  api.queue(first);
  assert.equal(api.timers[0].ms, 50);
  api.timers.shift().fn();
  api.queue(next);
  api.timers.shift().fn();
  await settle();
  assert.equal(next.innerHTML, "둘");
  assert.equal(api.hooks.inFlight, 1);
  slow.resolve({ translations: ["하나"] });
  await settle();
  assert.equal(first.innerHTML, "하나");
  assert.equal(api.hooks.inFlight, 0);
});

test("진행 중인 요청과 완료된 결과를 공유하고 설정 변경 시 캐시를 비운다", async () => {
  const slow = Promise.withResolvers();
  const api = createContent([slow.promise, { translations: ["새 번역"] }]);
  const blocks = Array.from({ length: 5 }, () => new api.Element("Home"));
  api.queue(blocks[0], blocks[1]);
  api.timers.shift().fn();
  api.queue(blocks[2]);
  api.timers.shift().fn();
  slow.resolve({ translations: ["홈"] });
  await settle();
  api.queue(blocks[3]);
  api.timers.shift().fn();
  assert.deepEqual(api.requests, [["Home"]]);
  assert.ok(blocks.slice(0, 4).every((el) => el.innerHTML === "홈"));
  api.change({ targetLang: { newValue: "en" } }, "local");
  api.queue(blocks[4]);
  api.timers.shift().fn();
  await settle();
  assert.equal(blocks[4].innerHTML, "새 번역");
});

test("누락 재시도는 동시 요청 상한을 지키며 한 번만 실행한다", async () => {
  const slow = Promise.withResolvers();
  const api = createContent([
    { translations: ["", "", ""], missingIndices: [0, 1, 2] },
    slow.promise, slow.promise, { translations: [""], missingIndices: [0] },
  ]);
  api.change({ concurrency: { newValue: 2 } }, "local");
  const blocks = ["A", "B", "C"].map((s) => new api.Element(s));
  api.queue(...blocks);
  api.timers.shift().fn();
  await settle();
  assert.equal(api.hooks.inFlight, 2);
  assert.equal(api.requests.length, 3);
  slow.resolve({ translations: ["완료"] });
  await settle();
  assert.equal(api.requests.length, 4);
  assert.equal(api.skippedSources.has(blocks[2]), true);
  assert.equal(api.hooks.inFlight, 0);
});

test("동적 변경에서 중첩된 추가 노드의 상위 영역만 탐색한다", () => {
  const api = createContent();
  const parent = new api.Element("parent");
  const child = new api.Element("child");
  child.parentElement = parent;
  api.handleMutations([
    { target: new api.Element("root"), addedNodes: [parent] },
    { target: parent, addedNodes: [child] },
  ]);
  api.timers.shift().fn();
  assert.deepEqual([...api.scanned], [parent]);
});

test("중지한 세션에서 늦게 도착한 응답을 적용하지 않는다", async () => {
  const slow = Promise.withResolvers();
  const api = createContent([slow.promise]);
  const el = new api.Element("Home");
  api.queue(el);
  api.timers.shift().fn();
  api.stop();
  slow.resolve({ translations: ["홈"] });
  await settle();
  assert.equal(el.innerHTML, "Home");
});

test("설정 변경 전에 보낸 응답이 새 설정의 캐시를 덮어쓰지 않는다", async () => {
  const slow = Promise.withResolvers();
  const api = createContent([slow.promise, { translations: ["새 번역"] }]);
  const blocks = Array.from({ length: 3 }, () => new api.Element("Home"));
  api.queue(blocks[0]);
  api.timers.shift().fn();
  api.change({ credentials: { newValue: {} } }, "local");
  api.queue(blocks[1]);
  api.timers.shift().fn();
  await settle();
  slow.resolve({ translations: ["이전 번역"] });
  await settle();
  api.queue(blocks[2]);
  api.timers.shift().fn();
  assert.equal(api.requests.length, 2);
  assert.equal(blocks[2].innerHTML, "새 번역");
});

test("과대 블록은 전송하지 않고 원문을 유지하며 나머지 블록을 번역한다", async () => {
  const api = createContent([{ translations: ["경계", "다음"] }]);
  api.change({ maxChars: { newValue: 20000 } }, "local");
  const huge = new api.Element("x".repeat(20001));
  const limit = new api.Element("y".repeat(19996));
  const next = new api.Element("Next");
  api.queue(huge, limit, next);
  api.timers.shift().fn();
  await settle();
  assert.deepEqual(api.requests, [["y".repeat(19996), "Next"]]);
  assert.equal(huge.innerHTML.length, 20001);
  assert.equal(next.innerHTML, "다음");
  assert.equal(api.hooks.active, true);
  api.queue(huge);
  api.timers.shift().fn();
  assert.equal(api.requests.length, 1);
  assert.ok(api.notices.every(({ kind }) => kind !== "error"));
});

async function createFloatingPage({
  stored = {}, responses = [], contentType = "text/html", incognito = false,
} = {}) {
  stored = { translatedSites: ["example.com"], ...stored };
  const children = [];
  class Element {
    constructor() {
      this.listeners = {};
      this.dataset = {};
      this.attributes = {};
      const style = { setProperty(name, value) { style[name] = value; } };
      this.style = style;
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    attachShadow() { return { append: (el) => { this.button = el; } }; }
    appendChild(el) { children.push(el); }
    remove() { children.splice(children.indexOf(this), 1); }
    setPointerCapture() {}
    // 1000x800 화면의 우하단 기본 위치.
    getBoundingClientRect() { return { left: 940, top: 740, right: 984, bottom: 784 }; }
  }
  class Observer { observe() {} disconnect() {} }
  const saved = [];
  let change;
  let onMessage;
  const chrome = {
    i18n: createI18n(),
    extension: { inIncognitoContext: incognito },
    storage: {
      local: {
        async get() { return stored; },
        async set(values) { saved.push(structuredClone(values)); },
      },
      onChanged: { addListener(fn) { change = fn; } },
    },
    runtime: {
      id: "test",
      onMessage: { addListener(fn) { onMessage = fn; } },
      async sendMessage() { return responses.shift(); },
    },
  };
  const window = { innerWidth: 1000, innerHeight: 800 };
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, "window.translateBatch = translateBatch; })();"), vm.createContext({
    window, chrome, performance, Element, ShadowRoot: class {},
    IntersectionObserver: Observer, MutationObserver: Observer,
    CSSStyleSheet: class { replaceSync() {} },
    location: { hostname: "example.com" },
    setTimeout() { return 1; }, clearTimeout() {},
    document: {
      contentType, documentElement: new Element(), body: null,
      scrollingElement: { clientWidth: 1000, clientHeight: 800 },
      createElement: () => new Element(),
      getElementById: (id) => children.find((el) => el.id === id),
    },
  }));
  await new Promise((resolve) => setImmediate(resolve));
  const host = () => children.find((el) => el.id === "__ai-translator-button");
  const fire = (type, x = 0, y = 0, isTrusted = true) =>
    host().button.listeners[type]({ button: 0, pointerId: 1, clientX: x, clientY: y, isTrusted });
  return {
    chrome, saved, host, fire, translateBatch: window.translateBatch,
    change: (key, newValue, oldValue) => change({ [key]: { newValue, oldValue } }, "local"),
    send: (type) => onMessage({ type }, null, () => {}),
    get active() {
      let status;
      onMessage({ type: "get-status" }, null, (value) => { status = value; });
      return status.active;
    },
    press(dx = 0, dy = 0) {
      fire("pointerdown", 960, 760);
      fire("pointermove", 960 + dx, 760 + dy);
      fire("pointerup", 960 + dx, 760 + dy);
      fire("click", 960 + dx, 760 + dy);
    },
  };
}

test("플로팅 버튼은 번역을 실행한 사이트에만 표시하고 사이트를 한 번만 저장한다", async () => {
  const stored = { translatedSites: ["other.example.com"] };
  const page = await createFloatingPage({ stored });
  assert.equal(page.host(), undefined);
  page.send("start-translation");
  assert.equal(page.host().button.textContent, "중지");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(page.saved, [{ translatedSites: ["other.example.com", "example.com"] }]);
  page.press();
  page.press();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.saved.length, 1);

  // 같은 사이트의 다른 탭에서 번역을 실행하면 바로 표시함.
  const otherTab = await createFloatingPage({ stored });
  otherTab.change("translatedSites", ["another.example.com"]);
  assert.equal(otherTab.host(), undefined);
  otherTab.change("translatedSites", ["example.com"]);
  assert.equal(otherTab.host().button.textContent, "번역");

  const hidden = await createFloatingPage({ stored: { ...stored, showFloatingButton: false } });
  hidden.send("start-translation");
  assert.equal(hidden.host(), undefined);
});

test("목록에서 제거한 사이트는 버튼을 바로 숨기고 다시 번역하면 표시한다", async () => {
  const page = await createFloatingPage();
  page.change("translatedSites", ["example.com"], ["example.com", "other.example.com"]);
  assert.equal(page.host().button.textContent, "번역");
  page.change("translatedSites", [], ["example.com"]);
  assert.equal(page.host(), undefined);
  page.send("start-translation");
  assert.equal(page.host().button.textContent, "중지");
});

test("시크릿 창에서 번역한 사이트는 저장하지 않고 현재 페이지에만 버튼을 표시한다", async () => {
  const page = await createFloatingPage({ stored: { translatedSites: undefined }, incognito: true });
  assert.equal(page.host(), undefined);
  page.send("start-translation");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.host().button.textContent, "중지");
  assert.deepEqual(page.saved, []);
  // 다른 사이트가 추가되거나 제거되어도 현재 페이지의 버튼은 유지함.
  page.change("translatedSites", [], ["other.example.com"]);
  assert.equal(page.host().button.textContent, "중지");
});

test("플로팅 버튼은 기본으로 표시하고 설정 변경을 즉시 반영한다", async () => {
  const page = await createFloatingPage();
  assert.equal(page.host().button.textContent, "번역");
  page.change("showFloatingButton", false);
  assert.equal(page.host(), undefined);
  page.send("start-translation");
  page.change("showFloatingButton", true);
  assert.equal(page.host().button.textContent, "중지");

  assert.equal((await createFloatingPage({ stored: { showFloatingButton: false } })).host(), undefined);
  assert.equal((await createFloatingPage({ contentType: "application/pdf" })).host(), undefined);
});

test("플로팅 버튼은 사용자 클릭으로만 번역을 시작하고 중지하며 팝업 조작도 반영한다", async () => {
  const page = await createFloatingPage();
  page.fire("click", 0, 0, false);
  assert.equal(page.active, false);
  page.press(2, 2);
  assert.equal(page.active, true);
  assert.equal(page.host().button.textContent, "중지");
  page.press();
  assert.equal(page.active, false);
  assert.equal(page.host().button.textContent, "번역");
  page.send("start-translation");
  assert.equal(page.host().button.textContent, "중지");
  page.send("stop-translation");
  assert.equal(page.host().button.textContent, "번역");
  assert.deepEqual(page.saved, []);
});

test("플로팅 버튼을 끌면 번역하지 않고 화면 안의 위치만 저장한다", async () => {
  const page = await createFloatingPage();
  page.press(-462, -362);
  assert.equal(page.active, false);
  assert.deepEqual(page.saved, [{ floatingButtonPosition: { x: 0.5, y: 0.5 } }]);
  assert.match(page.host().style.left, /\* 0\.5\)$/);
  page.press(-5000, 5000);
  assert.deepEqual(page.saved[1], { floatingButtonPosition: { x: 0, y: 1 } });
  page.press();
  assert.equal(page.active, true);

  page.change("floatingButtonPosition", { x: 0.25, y: 5 });
  assert.match(page.host().style.left, /\* 1\)$/);
});

test("토스트를 꺼도 번역 오류와 연결 끊김을 플로팅 버튼에 표시한다", async () => {
  const page = await createFloatingPage({
    stored: { showProgressToast: false },
    responses: [{ error: "API 키가 설정되지 않았습니다." }],
  });
  page.press();
  await page.translateBatch([]);
  const { button } = page.host();
  assert.equal(page.active, false);
  assert.equal(button.textContent, "오류");
  assert.match(button.title, /API 키가 설정되지 않았습니다/);
  page.press();
  assert.equal(page.active, true);
  assert.equal(button.dataset.state, "active");
  page.press();

  page.chrome.runtime.id = undefined;
  // 연결이 끊긴 뒤에는 chrome.i18n 호출이 실패하므로 미리 읽어 둔 문구를 사용해야 함.
  page.chrome.i18n.getMessage = () => { throw new Error("Extension context invalidated."); };
  page.press();
  assert.equal(page.active, false);
  assert.match(button.title, /새로 고친 뒤/);
});
