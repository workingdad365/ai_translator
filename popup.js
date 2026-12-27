// 팝업 스크립트
// 설정(대상 언어/AI 서비스/API 키/모델)을 저장소와 동기화하고,
// 활성 탭의 번역 상태에 따라 "이 페이지 번역" / "번역 중지" 버튼을 토글함.
// - 번역을 시작하면 팝업을 즉시 닫음.
// - 번역 중인 페이지에서 팝업을 다시 열면 "번역 중지" 버튼이 표시되고, 누르면 세션을 멈춤.
// - API 키/모델은 AI 서비스별로 개별 저장하므로, 서비스를 전환하면 해당
//   서비스에 저장해 둔 값이 폼에 표시됨.

/**
 * 브라우저 언어에 맞는 UI 문구를 반환함.
 *
 * @param {string} key - _locales 의 messages.json 문구 키.
 * @param {...*} subs - 문구의 $1, $2 자리에 넣을 값.
 * @returns {string} 표시할 문구.
 */
function t(key, ...subs) {
  return chrome.i18n.getMessage(key, subs.map(String));
}

/** popup.html 의 data-i18n* 속성에 지정한 문구를 채움. "키|값" 형식이면 값을 $1 에 넣음. */
function localizeDocument() {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  for (const [data, target] of [
    ["i18n", "textContent"], ["i18nPlaceholder", "placeholder"], ["i18nAlt", "alt"], ["i18nLabel", "ariaLabel"],
  ]) {
    const attribute = data.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    for (const el of document.querySelectorAll(`[data-${attribute}]`)) {
      el[target] = t(...el.dataset[data].split("|"));
    }
  }
}
localizeDocument();

const DEFAULT_PROVIDER = "openai";
const DEFAULT_TARGET_LANG = "ko";
const OPENROUTER_SORTING_VARIANTS = ["nitro", "floor", "exacto"];
const OPENROUTER_ROUTING_VARIANTS = new Set([...OPENROUTER_SORTING_VARIANTS, "online"]);
const AVAILABLE_PROVIDERS = new Set([
  "openai",
  "claude",
  "openrouter",
  "gemini",
  "gateway",
]);

// 프로바이더별 입력 힌트(placeholder). 지원 프로바이더 추가 시 여기에 등록함.
const PROVIDER_META = {
  claude: {
    apiKeyHint: "sk-ant-...",
    modelHint: t("modelHint", "claude-haiku-4-5"),
    modelsEndpoint: "https://api.anthropic.com/v1/models?limit=1000",
  },
  openai: {
    apiKeyHint: "sk-...",
    modelHint: t("modelHint", "gpt-5.4-mini"),
    modelsEndpoint: "https://api.openai.com/v1/models",
  },
  openrouter: {
    apiKeyHint: "sk-or-...",
    modelHint: t("modelHint", "deepseek/deepseek-v4-flash"),
    modelsEndpoint: "https://openrouter.ai/api/v1/models",
  },
  gemini: {
    apiKeyHint: t("apiKeyHintGemini"),
    modelHint: t("modelHint", "gemini-3.1-flash-lite"),
    modelsEndpoint: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
  },
  // 게이트웨이의 모델 목록 주소는 사용자가 입력한 기본 주소로 구성함.
  gateway: {
    apiKeyHint: t("apiKeyHintGateway"),
    modelHint: t("modelHintGateway"),
  },
};

// 저장소 기본값. credentials 는 { [provider]: { apiKey, model } } 구조이며(gateway 는 baseUrl 추가),
// apiKey/model 최상위 키는 과거 단일 형식과의 하위 호환을 위해서만 읽음.
// glossaries 는 { [대상 언어]: 용어집 원문 } 구조이며, 과거 단일 glossary 는 한국어 용어집으로 읽음.
const BATCH_PRESETS = {
  speed: { batchSize: 10, maxChars: 1000, concurrency: 5 },
  balanced: { batchSize: 15, maxChars: 1500, concurrency: 3 },
  cost: { batchSize: 30, maxChars: 5000, concurrency: 2 },
};
const BATCH_FIELDS = ["batchSize", "maxChars", "concurrency"];
const PRESET_LABELS = { speed: t("presetSpeed"), balanced: t("presetBalanced"), cost: t("presetCost") };
// 속도 측정 결과로 최적화 기준별 값을 계산할 때 쓰는 배치 하나의 목표 응답 시간(초).
const PRESET_TARGET_SEC = { speed: 4, balanced: 10, cost: 30 };
// 측정한 병렬도가 동시 요청 수 대비 이 비율 이상이면 동시 요청을 충분히 처리한다고 판단함.
const PARALLEL_READY_RATIO = 0.8;
// 문자 수 캡을 배치 크기로 환산할 때 쓰는 세그먼트 평균 문자 수(기본 프리셋 비율 기준).
const CHARS_PER_SEGMENT = 100;
// 예상 응답 시간 대비 요청 타임아웃 여유 배수.
const TIMEOUT_MARGIN = 2;
const DEFAULT_BATCH_SIZE = BATCH_PRESETS.speed.batchSize;
const DEFAULT_MAX_CHARS = BATCH_PRESETS.speed.maxChars;
const DEFAULT_TIMEOUT_SEC = 60;
const DEFAULT_CONCURRENCY = BATCH_PRESETS.speed.concurrency;
const AUTO_SAVE_DELAY_MS = 300;
// 한국어 용어집에만 적용하는 기본값.
const DEFAULT_GLOSSARY = [
  "Sam Altman=샘 올트먼",
  "Elon Musk=일론 머스크",
  "Gemini=제미나이",
  "Palantir=팔란티어"
].join("\n");

const STORAGE_DEFAULTS = {
  provider: DEFAULT_PROVIDER,
  credentials: {},
  targetLang: DEFAULT_TARGET_LANG,
  tone: "banmal",
  glossaries: {},
  glossary: "",
  reasoningEffort: "none",
  batchSize: DEFAULT_BATCH_SIZE,
  maxChars: DEFAULT_MAX_CHARS,
  concurrency: DEFAULT_CONCURRENCY,
  timeoutSec: DEFAULT_TIMEOUT_SEC,
  debug: false,
  showProgressToast: true,
  showFloatingButton: true,
  apiKey: "",
  model: "",
};

// 프로바이더별 자격증명 메모리 캐시. { [provider]: { apiKey, model } }
let credentials = {};
// 현재 폼에 표시 중인 프로바이더(전환 시 이전 입력값 보존에 사용).
let shownProvider = DEFAULT_PROVIDER;
// 대상 언어별 용어집 메모리 캐시와 현재 폼에 표시 중인 언어.
let glossaries = {};
let shownTargetLang = DEFAULT_TARGET_LANG;
let openrouterModelReasoning = {};
let lastReasoningSelection = "";
let providerSelection = "";
let providerRequest = null;
// 속도 측정 결과. { [speedProfileKey()]: { overheadMs, msPerChar, parallelism, parallelProbes, measuredAt } }
let speedProfiles = {};

const els = {
  targetLang: document.getElementById("target-lang"),
  targetLangNotice: document.getElementById("target-lang-notice"),
  toneField: document.getElementById("tone-field"),
  glossaryLabel: document.getElementById("glossary-label"),
  provider: document.getElementById("provider"),
  gatewayUrlField: document.getElementById("gateway-url-field"),
  gatewayUrl: document.getElementById("gateway-url"),
  apiKey: document.getElementById("api-key"),
  model: document.getElementById("model"),
  openrouterRoutingField: document.getElementById("openrouter-routing-field"),
  openrouterRouting: document.getElementById("openrouter-routing"),
  openrouterProviderField: document.getElementById("openrouter-provider-field"),
  openrouterProvider: document.getElementById("openrouter-provider"),
  openrouterProviderList: document.getElementById("openrouter-provider-list"),
  openrouterProviderNotice: document.getElementById("openrouter-provider-notice"),
  modelList: document.getElementById("model-list"),
  fetchModels: document.getElementById("fetch-models-button"),
  modelNotice: document.getElementById("model-notice"),
  tone: document.getElementById("tone"),
  reasoningField: document.getElementById("reasoning-field"),
  reasoningEffort: document.getElementById("reasoning-effort"),
  glossary: document.getElementById("glossary"),
  batchPreset: document.getElementById("batch-preset"),
  batchPresetNotice: document.getElementById("batch-preset-notice"),
  batchSize: document.getElementById("batch-size"),
  maxChars: document.getElementById("max-chars"),
  concurrency: document.getElementById("concurrency"),
  timeoutSec: document.getElementById("timeout-sec"),
  debug: document.getElementById("debug"),
  showProgressToast: document.getElementById("show-progress-toast"),
  showFloatingButton: document.getElementById("show-floating-button"),
  translatedSites: document.getElementById("translated-sites"),
  translatedSitesSummary: document.getElementById("translated-sites-summary"),
  translatedSiteList: document.getElementById("translated-site-list"),
  translate: document.getElementById("translate-button"),
  save: document.getElementById("save-button"),
  speedTest: document.getElementById("speed-test-button"),
  speedNotice: document.getElementById("speed-notice"),
  settings: document.getElementById("settings"),
  currentSelection: document.getElementById("current-selection"),
  currentProvider: document.getElementById("current-provider"),
  currentModel: document.getElementById("current-model"),
  notice: document.getElementById("notice"),
  saveNotice: document.getElementById("save-notice"),
  appVersion: document.getElementById("app-version"),
};

// 현재 활성 탭의 번역 세션 활성 여부(버튼 표시 상태 결정).
let translating = false;
let autoSaveTimer = null;

/**
 * 속도 측정 결과를 구분하는 키를 현재 폼 값으로 만듦. 응답 속도에 영향을 주는
 * 프로바이더, 게이트웨이 주소, OpenRouter 실행 제공자, 모델, 추론 강도를 포함함.
 *
 * @returns {string} 측정 결과 저장 키.
 */
function speedProfileKey() {
  const provider = els.provider.value;
  return [
    provider,
    provider === "gateway" ? normalizeGatewayUrl(els.gatewayUrl.value) : "",
    provider === "openrouter" ? els.openrouterProvider.value.trim() : "",
    els.model.value.trim(),
    els.reasoningEffort.value,
  ].join("|");
}

/**
 * 속도 측정 결과로 최적화 기준에 맞는 배치 설정을 계산함.
 *
 * 문자 수 캡은 배치 하나의 예상 응답 시간(고정 지연 + 문자당 처리 시간 x 문자 수)이
 * 기준별 목표 시간 안에 들어오도록 정하고, 배치 크기는 이를 세그먼트 평균 길이로 환산함.
 * 동시 실행 수는 기준별 기본값을 넘지 않는 범위에서 측정한 병렬도에 맞춤.
 * 타임아웃은 대기열 대기를 포함한 예상 응답 시간의 여유 배수보다 짧을 때만 늘림.
 *
 * @param {{overheadMs: number, msPerChar: number, parallelism: number, parallelProbes: number}} profile - 측정 결과.
 * @param {"speed"|"balanced"|"cost"} preset - 최적화 기준.
 * @param {*} currentTimeoutSec - 현재 요청 타임아웃(초).
 * @returns {{batchSize: number, maxChars: number, concurrency: number, timeoutSec: number, latencySec: number, timeoutShort: boolean}}
 *   계산한 설정값. latencySec 는 배치 하나의 예상 응답 시간, timeoutShort 는 최대 타임아웃으로도 부족한지 여부.
 */
function recommendBatchSettings(profile, preset, currentTimeoutSec) {
  const targetMs = PRESET_TARGET_SEC[preset] * 1000;
  const maxChars = normalizeMaxChars(
    Math.max(Math.floor((targetMs - profile.overheadMs) / profile.msPerChar / 100) * 100, 500),
  );
  const batchSize = normalizeBatchSize(Math.round(maxChars / CHARS_PER_SEGMENT));
  const ready = profile.parallelism >= profile.parallelProbes * PARALLEL_READY_RATIO;
  const concurrency = Math.min(
    BATCH_PRESETS[preset].concurrency,
    ready ? 10 : Math.max(1, Math.round(profile.parallelism)),
  );
  const latencySec = (profile.overheadMs + profile.msPerChar * maxChars) / 1000;
  const queueFactor = ready ? 1 : Math.max(1, concurrency / profile.parallelism);
  const neededSec = Math.ceil((latencySec * queueFactor * TIMEOUT_MARGIN) / 5) * 5;
  return {
    batchSize,
    maxChars,
    concurrency,
    timeoutSec: Math.max(normalizeTimeoutSec(currentTimeoutSec), normalizeTimeoutSec(neededSec)),
    latencySec,
    timeoutShort: neededSec > 300,
  };
}

/**
 * 최적화 기준에 해당하는 설정값을 반환함. 현재 모델의 속도 측정 결과가 있으면
 * 측정값으로 계산하고, 없으면 고정 프리셋을 사용함.
 *
 * @param {"speed"|"balanced"|"cost"} preset - 최적화 기준.
 * @returns {{batchSize: number, maxChars: number, concurrency: number, timeoutSec?: number}} 설정값.
 */
function presetValues(preset) {
  const profile = speedProfiles[speedProfileKey()];
  return profile
    ? recommendBatchSettings(profile, preset, els.timeoutSec.value)
    : { ...BATCH_PRESETS[preset] };
}

/** 최적화 기준 아래 안내 문구를 측정 결과 유무에 맞춰 표시함. */
function renderPresetNotice() {
  const profile = speedProfiles[speedProfileKey()];
  els.batchPresetNotice.textContent = profile
    ? t("presetNoticeMeasured", String(profile.measuredAt).slice(0, 10))
    : t("presetNotice");
}

// 별도 저장 없이 세 입력값으로 최적화 기준을 복원함.
// 느린 모델은 여러 기준의 계산값이 같아질 수 있으므로 현재 선택을 먼저 확인함.
function syncBatchPreset() {
  const keys = Object.keys(BATCH_PRESETS);
  if (keys.includes(els.batchPreset.value)) keys.unshift(els.batchPreset.value);
  els.batchPreset.value = keys.find((key) => {
    const values = presetValues(key);
    return BATCH_FIELDS.every((field) => Number(els[field].value) === values[field]);
  }) ?? "custom";
  renderPresetNotice();
}

/**
 * 최적화 기준의 설정값을 입력 폼에 반영함. 측정 결과로 계산한 경우 타임아웃도 반영함.
 *
 * @param {string} preset - 최적화 기준.
 * @returns {object|null} 반영한 설정값. 알 수 없는 기준이면 null.
 */
function applyBatchPreset(preset) {
  if (!Object.hasOwn(BATCH_PRESETS, preset)) return null;
  const values = presetValues(preset);
  for (const field of BATCH_FIELDS) els[field].value = values[field];
  if (values.timeoutSec) els.timeoutSec.value = values.timeoutSec;
  return values;
}

/**
 * 배치 크기를 1~100 범위의 정수로 정규화함. 유효하지 않으면 기본값을 반환함.
 *
 * @param {*} value - 검증할 값.
 * @returns {number} 정규화된 배치 크기(1~100).
 */
function normalizeBatchSize(value) {
  // 빈 입력/공백은 기본값으로 처리(실수로 비우고 저장 시 배치=1 폭증 방지).
  if (value === null || value === undefined || String(value).trim() === "") {
    return DEFAULT_BATCH_SIZE;
  }
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_BATCH_SIZE;
  return Math.min(100, Math.max(1, n));
}

/**
 * 문자 수 캡을 500~20000 범위의 정수로 정규화함. 유효하지 않으면 기본값을 반환함.
 *
 * @param {*} value - 검증할 값.
 * @returns {number} 정규화된 문자 수 캡(500~20000).
 */
function normalizeMaxChars(value) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return DEFAULT_MAX_CHARS;
  }
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_MAX_CHARS;
  return Math.min(20000, Math.max(500, n));
}

/**
 * 동시 실행 배치 수를 1~10 범위의 정수로 정규화함. 유효하지 않으면 기본값을 반환함.
 *
 * @param {*} value - 검증할 값.
 * @returns {number} 정규화된 동시 실행 수(1~10).
 */
function normalizeConcurrency(value) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return DEFAULT_CONCURRENCY;
  }
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_CONCURRENCY;
  return Math.min(10, Math.max(1, n));
}

/**
 * 요청 타임아웃(초)을 10~300 범위의 정수로 정규화함. 유효하지 않으면 기본값을 반환함.
 *
 * @param {*} value - 검증할 값.
 * @returns {number} 정규화된 타임아웃(초, 10~300).
 */
function normalizeTimeoutSec(value) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return DEFAULT_TIMEOUT_SEC;
  }
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_SEC;
  return Math.min(300, Math.max(10, n));
}

/**
 * 게이트웨이 주소를 API 기본 주소로 정규화함. 경로가 없으면 /v1 을 붙이고,
 * 전체 엔드포인트를 입력한 경우 /chat/completions 또는 /models 를 제거함.
 *
 * @param {*} value - 사용자가 입력한 주소.
 * @returns {string} 정규화된 주소. http(s) 주소가 아니거나 계정 정보가 포함되면 빈 문자열.
 */
function normalizeGatewayUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    return "";
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
  const path = url.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|models)$/, "");
  return `${url.origin}${path || "/v1"}`;
}

/**
 * 번역 요청에 필요한 설정 중 누락된 항목의 안내 문구를 반환함.
 *
 * @param {{provider: string, apiKey?: string, model?: string, baseUrl?: string}} cfg - 검사할 설정.
 * @returns {string} 안내 문구. 누락이 없으면 빈 문자열.
 */
function missingSettingMessage({ provider, apiKey, model, baseUrl }) {
  if (provider === "gateway") {
    if (!normalizeGatewayUrl(baseUrl)) return t("needGatewayUrl");
  } else if (!apiKey) {
    return t("needApiKey");
  }
  return model ? "" : t("needModel");
}

/**
 * 게이트웨이 호스트의 접근 권한을 요청함. 이미 허용된 경우 즉시 완료됨.
 * 권한 창이 열리면 팝업이 닫힐 수 있으므로 설정을 저장한 뒤 호출해야 함.
 *
 * @param {string} baseUrl - 정규화된 게이트웨이 주소.
 * @throws {Error} 사용자가 권한을 거부했을 때.
 */
async function requestGatewayPermission(baseUrl) {
  const { protocol, hostname } = new URL(baseUrl);
  const granted = await chrome.permissions.request({ origins: [`${protocol}//${hostname}/*`] });
  if (!granted) throw new Error(t("gatewayDenied"));
}

/**
 * 알림 메시지를 표시함.
 *
 * @param {HTMLElement} target - 메시지를 표시할 요소.
 * @param {string} text - 표시할 문구.
 * @param {"info"|"error"|"success"} [kind] - 메시지 종류(색상 구분).
 */
function notify(target, text, kind = "info") {
  target.textContent = text;
  target.dataset.kind = kind;
}

/** 번역 상태에 맞춰 버튼 문구/스타일을 갱신함. */
function renderButton() {
  if (translating) {
    els.translate.textContent = t("stopTranslation");
    els.translate.dataset.mode = "stop";
  } else {
    els.translate.textContent = t("translatePage");
    els.translate.dataset.mode = "start";
  }
}

/**
 * 현재 선택된 AI 서비스와 모델을 번역 버튼 아래 요약 영역에 표시함.
 * 서비스 이름은 선택 목록의 표기를 그대로 쓰되, 좁은 팝업 폭을 고려해
 * 괄호 설명(예: "(자체 프록시)")은 떼어 냄.
 */
function renderCurrentSelection() {
  const label = els.provider.selectedOptions[0]?.textContent.trim() || els.provider.value;
  const model = els.model.value.trim();

  els.currentProvider.textContent = label.replace(/\s*\([^()]*\)\s*$/, "");
  els.currentModel.textContent = model || t("modelNotSet");
  els.currentSelection.dataset.state = model ? "ok" : "empty";
}

/**
 * 현재 활성 탭을 반환함.
 *
 * @returns {Promise<chrome.tabs.Tab|undefined>} 활성 탭 또는 undefined.
 */
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

/**
 * 선택된 프로바이더의 저장 값을 API 키/모델 입력란과 힌트에 반영함.
 *
 * @param {string} provider - 표시할 프로바이더 키.
 */
function fillCredentialFields(provider) {
  const cred = credentials[provider] || {};
  els.apiKey.value = cred.apiKey || "";
  els.model.value = cred.model || "";
  els.gatewayUrl.value = provider === "gateway" ? cred.baseUrl || "" : "";
  els.gatewayUrlField.hidden = provider !== "gateway";
  els.reasoningField.hidden = provider === "gateway";
  syncRoutingSelection();
  els.openrouterProvider.value = provider === "openrouter" ? cred.providerSlug || "" : "";
  els.openrouterProviderField.hidden = provider !== "openrouter";
  providerSelection = selectedModelKey();
  providerRequest = null;
  clearProviderOptions();

  const meta = PROVIDER_META[provider] || PROVIDER_META[DEFAULT_PROVIDER];
  els.apiKey.placeholder = meta.apiKeyHint;
  els.model.placeholder = meta.modelHint;

  renderCurrentSelection();
}

/** 조회된 모델 후보와 조회 상태를 초기화함. */
function clearModelOptions() {
  els.modelList.replaceChildren();
  els.modelList.hidden = true;
  notify(els.modelNotice, "");
}

/** 후보를 다시 만들지 않고 표시 이름과 식별자로 검색함. */
function filterOptions(list, query) {
  const filter = query.trim().toLowerCase();
  let count = 0;
  for (const option of list.options) {
    option.hidden = !option.textContent.toLowerCase().includes(filter);
    if (!option.hidden) count++;
  }
  list.selectedIndex = -1;
  list.hidden = !count;
  list.scrollTop = 0;
  return count;
}

function showModelOptions(query = "") {
  const list = els.modelList;
  if (!list.options.length) return;
  const count = filterOptions(list, query);
  notify(els.modelNotice, count
    ? t("modelsShown", list.options.length, count)
    : t("modelsNoMatch"));
}

function closeModelOptions() {
  els.modelList.hidden = true;
  notify(els.modelNotice, "");
}

function chooseModel() {
  if (!els.modelList.value) return;
  els.model.value = els.modelList.value;
  els.model.focus();
  closeModelOptions();
  return handleModelChange({ type: "change" });
}

/** 라우팅 접미사만 제거하며 :free 등 카탈로그 변형은 보존함. */
function catalogModelId(model) {
  const [base, ...suffixes] = model.trim().split(":");
  return [base, ...suffixes.filter((suffix) => !OPENROUTER_ROUTING_VARIANTS.has(suffix))].join(":");
}

/** 메타데이터와 실행 제공자 목록은 카탈로그 ID를 기준으로 구분함. */
function selectedModelKey() {
  const provider = els.provider.value;
  const model = els.model.value.trim();
  return `${provider}:${provider === "openrouter" ? catalogModelId(model) : model}`;
}

/** 기존 수동 입력과 저장 모델의 마지막 정렬 접미사를 선택란에 반영함. */
function syncRoutingSelection() {
  const enabled = els.provider.value === "openrouter";
  if (els.openrouterRoutingField.hidden !== !enabled) els.openrouterRoutingField.hidden = !enabled;
  const model = els.model.value.trim();
  if (els.openrouterRouting.disabled !== !model) els.openrouterRouting.disabled = !model;
  const variant = enabled
    ? model.split(":").slice(1).filter((suffix) => OPENROUTER_SORTING_VARIANTS.includes(suffix)).at(-1) || ""
    : "";
  if (els.openrouterRouting.value !== variant) els.openrouterRouting.value = variant;
}

/** UI에서 선택한 정렬 접미사만 교체하고 다른 접미사는 유지함. */
function handleRoutingChange() {
  if (els.provider.value !== "openrouter") return;
  const model = els.model.value.trim();
  const variant = els.openrouterRouting.value;
  if (!model || (variant && !OPENROUTER_SORTING_VARIANTS.includes(variant))) return;
  const [base, ...suffixes] = model.split(":");
  const retained = suffixes.filter((suffix) => !OPENROUTER_SORTING_VARIANTS.includes(suffix));
  els.model.value = [base, ...retained, ...(variant ? [variant] : [])].join(":");
  return handleModelChange({ type: "change" });
}

function updateModelReasoning(reset = false, previous = els.reasoningEffort.value) {
  const model = els.provider.value === "openrouter" ? catalogModelId(els.model.value) : els.model.value.trim();
  const selection = selectedModelKey();
  const isOpenRouter = els.provider.value === "openrouter";
  const known = Object.hasOwn(openrouterModelReasoning, model);
  const reasoning = isOpenRouter && known ? openrouterModelReasoning[model] : null;
  const supported = reasoning?.supported_efforts;
  const efforts = ["minimal", "low", "medium", "high", "xhigh", "max"];
  let automatic = "none";
  if (!known || (reasoning && reasoning.mandatory !== false)) {
    automatic = reasoning?.mandatory === true
      ? supported === null
        ? "minimal"
        : efforts.find((effort) => Array.isArray(supported) && supported.includes(effort)) || "default"
      : "default";
  }

  for (const option of [...els.reasoningEffort.options]) {
    if (option.dataset.modelReasoning) option.remove();
  }
  if (isOpenRouter && Array.isArray(supported)) {
    const labels = {
      medium: t("reasoningMedium"), high: t("reasoningHigh"), xhigh: t("reasoningXhigh"), max: t("reasoningMax"),
    };
    for (const [effort, label] of Object.entries(labels)) {
      if (!supported.includes(effort)) continue;
      const option = document.createElement("option");
      option.value = effort;
      option.textContent = label;
      option.dataset.modelReasoning = "true";
      els.reasoningEffort.append(option);
    }
  }
  for (const option of els.reasoningEffort.options) {
    option.disabled = isOpenRouter && (option.value === "none"
      ? reasoning?.mandatory === true
      : option.value !== "default" && Array.isArray(supported) && !supported.includes(option.value));
  }
  const previousAllowed = [...els.reasoningEffort.options]
    .some((option) => option.value === previous && !option.disabled);
  els.reasoningEffort.value = isOpenRouter && (reset || selection !== lastReasoningSelection || !previousAllowed)
    ? automatic
    : previousAllowed ? previous : "default";
  lastReasoningSelection = selection;
}

function clearProviderOptions() {
  els.openrouterProviderList.replaceChildren();
  els.openrouterProviderList.hidden = true;
  els.openrouterProvider.disabled = false;
  notify(els.openrouterProviderNotice, "");
}

function showProviderOptions(query = "") {
  const list = els.openrouterProviderList;
  if (list.options.length < 2) return;
  const count = filterOptions(list, query);
  list.size = Math.min(5, Math.max(2, count));
  notify(els.openrouterProviderNotice, count
    ? t("providersShown", list.options.length, count)
    : t("providersNoMatch"));
}

function closeProviderOptions() {
  els.openrouterProviderList.hidden = true;
  notify(els.openrouterProviderNotice, "");
}

function chooseProvider() {
  const slug = els.openrouterProviderList.value;
  if (!slug) return;
  els.openrouterProvider.value = slug;
  els.openrouterProvider.focus();
  closeProviderOptions();
  scheduleAutoSave();
}

function updateProviderOptions(fetchOptions = true, force = false) {
  const provider = els.provider.value;
  const model = provider === "openrouter" ? catalogModelId(els.model.value) : els.model.value.trim();
  const apiKey = els.apiKey.value.trim();
  const selection = `${provider}:${model}`;
  if (selection !== providerSelection || force || (providerRequest && providerRequest.apiKey !== apiKey)) {
    if (selection !== providerSelection) els.openrouterProvider.value = "";
    providerSelection = selection;
    providerRequest = null;
    clearProviderOptions();
  }
  if (!fetchOptions || provider !== "openrouter" || !apiKey || !model.includes("/")) return;
  if (providerRequest) return providerRequest.promise;

  const request = { apiKey, promise: null };
  providerRequest = request;
  const isCurrent = () => providerRequest === request && els.provider.value === provider &&
    catalogModelId(els.model.value) === model && els.apiKey.value.trim() === apiKey;
  notify(els.openrouterProviderNotice, t("providersFetching"));
  request.promise = (async () => {
    try {
      const modelPath = model.split("/").map(encodeURIComponent).join("/");
      const response = await fetch(`https://openrouter.ai/api/v1/models/${modelPath}/endpoints`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data?.data?.endpoints)) throw new Error(t("providersBadResponse"));
      const providers = new Map();
      for (const endpoint of data.data.endpoints) {
        if (endpoint?.status !== 0 || typeof endpoint.tag !== "string" || !endpoint.tag.trim()) continue;
        const slug = endpoint.tag.trim().toLowerCase();
        providers.set(slug, typeof endpoint.provider_name === "string" ? endpoint.provider_name : slug);
      }
      if (!isCurrent()) return;
      const slugs = [...providers.keys()].sort((left, right) => left.localeCompare(right));
      els.openrouterProviderList.replaceChildren(...slugs.map((slug) => {
        const option = document.createElement("option");
        option.value = slug;
        const name = providers.get(slug);
        option.textContent = name && name !== slug ? `${name} (${slug})` : slug;
        option.title = option.textContent;
        return option;
      }));
      const previous = els.openrouterProvider.value.trim().toLowerCase();
      const validPrevious = slugs.some((slug) => slug === previous || slug.startsWith(`${previous}/`));
      els.openrouterProvider.value = slugs.length === 1 ? slugs[0] : validPrevious ? previous : "";
      els.openrouterProvider.disabled = slugs.length === 1;
      if (slugs.length > 1) {
        showProviderOptions();
      } else {
        notify(els.openrouterProviderNotice,
          slugs.length ? t("providersSingle", providers.get(slugs[0])) : t("providersNone"),
          slugs.length ? "success" : "info");
      }
      scheduleAutoSave();
    } catch (error) {
      if (!isCurrent()) return;
      providerRequest = null;
      els.openrouterProvider.disabled = false;
      notify(els.openrouterProviderNotice, t("providersFailed", error.message), "error");
    }
  })();
  return request.promise;
}

function handleModelChange(event) {
  if (event.type === "input") showModelOptions(els.model.value);
  // 부분 검색 중에는 라우팅 설정을 유지함.
  if (event.type === "change") syncRoutingSelection();
  renderCurrentSelection();
  const model = els.provider.value === "openrouter" ? catalogModelId(els.model.value) : els.model.value.trim();
  const selection = selectedModelKey();
  if (selection !== lastReasoningSelection &&
      (event.type === "change" ||
       (els.provider.value === "openrouter" && Object.hasOwn(openrouterModelReasoning, model)))) {
    updateModelReasoning();
  }
  scheduleAutoSave();
  return updateProviderOptions(event.type === "change" || Object.hasOwn(openrouterModelReasoning, model));
}

/**
 * 모델 항목에서 모델 ID 문자열을 추출함. 프로바이더마다 필드명이 달라 순서대로 탐색함.
 *
 * @param {*} item - 모델 목록 배열의 원소.
 * @returns {string} 모델 ID. 추출 실패 시 빈 문자열.
 */
function toModelId(item) {
  if (typeof item === "string") return item;
  const id = item?.id || item?.model_id || item?.model || item?.name;
  return typeof id === "string" ? id.replace(/^models\//, "") : "";
}

/**
 * 응답 본문에서 모델 목록 배열을 찾아 반환함.
 *
 * 프로바이더마다 목록의 위치가 달라(`data`, `models`, `data.data`, 배열 루트 등)
 * 얕은 깊이까지 재귀 탐색하며, 원소에서 모델 ID를 뽑을 수 있는 배열만 인정함.
 *
 * @param {*} value - 탐색 대상 값(응답 본문 또는 그 하위 값).
 * @param {number} [depth] - 현재 탐색 깊이.
 * @returns {Array|null} 모델 목록 배열. 찾지 못하면 null.
 */
function findModelArray(value, depth = 0) {
  if (Array.isArray(value)) {
    return value.length === 0 || toModelId(value[0]) ? value : null;
  }
  if (!value || typeof value !== "object" || depth >= 3) return null;
  for (const child of Object.values(value)) {
    const found = findModelArray(child, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * 모델 목록 API를 한 번 호출해 정렬된 모델 ID 배열과 원문 응답을 반환함.
 *
 * @param {string} endpoint - 모델 목록 엔드포인트 URL.
 * @param {Record<string, string>} headers - 요청 헤더.
 * @returns {Promise<{raw: string, models: string[], reasoningByModel: object}>} 원문 응답과 모델 정보.
 */
async function fetchModelList(endpoint, headers) {
  const response = await fetch(endpoint, { headers });
  if (!response.ok) {
    const error = new Error(t("modelsHttpError", response.status));
    error.status = response.status;
    throw error;
  }

  const raw = await response.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(t("modelsNotJson", raw.slice(0, 120)));
  }

  const items = findModelArray(data) ?? [];
  const models = [...new Set(
    items.map(toModelId).filter((modelId) => modelId.length > 0),
  )].sort((left, right) => left.localeCompare(right));
  const reasoningByModel = Object.fromEntries(items
    .filter((item) => toModelId(item))
    .map((item) => [toModelId(item), item?.reasoning ?? null]));
  return { raw, models, reasoningByModel };
}

/**
 * 선택 프로바이더의 모델 목록 API를 호출해 모델 ID 배열을 반환함.
 *
 * @param {string} provider - 조회할 프로바이더 키.
 * @param {string} apiKey - 모델 목록 조회에 사용할 API 키.
 * @param {string} [baseUrl] - 정규화된 게이트웨이 주소(gateway 전용).
 * @returns {Promise<{raw: string, models: string[], reasoningByModel: object}>} 정렬된 모델 목록과 메타데이터.
 */
async function requestModels(provider, apiKey, baseUrl) {
  if (provider === "gateway") {
    return fetchModelList(`${baseUrl}/models`, apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
  }
  const meta = PROVIDER_META[provider];
  if (!meta?.modelsEndpoint) throw new Error(t("modelsUnsupported"));

  if (provider === "claude") {
    const headers = {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    };
    let endpoint = meta.modelsEndpoint;
    const models = new Set();
    const cursors = new Set();
    let page;
    do {
      page = await fetchModelList(endpoint, headers);
      for (const model of page.models) models.add(model);
      const data = JSON.parse(page.raw);
      if (!data.has_more) break;
      if (!data.last_id || cursors.has(data.last_id)) {
        throw new Error(t("modelsNextPageError"));
      }
      cursors.add(data.last_id);
      endpoint = `${meta.modelsEndpoint}&after_id=${encodeURIComponent(data.last_id)}`;
    } while (true);
    return { ...page, models: [...models].sort((left, right) => left.localeCompare(right)) };
  }

  const headers = provider === "gemini"
    ? { "x-goog-api-key": apiKey }
    : { Authorization: `Bearer ${apiKey}` };
  return fetchModelList(meta.modelsEndpoint, headers);
}

/** 모델 목록을 조회해 직접 입력란에 연결된 후보 목록으로 표시함. */
async function fetchModelOptions() {
  const provider = els.provider.value;
  const apiKey = els.apiKey.value.trim();
  const isGateway = provider === "gateway";
  const baseUrl = isGateway ? normalizeGatewayUrl(els.gatewayUrl.value) : "";
  // 모델은 조회 후 선택하므로 주소와 API 키만 확인함.
  const missing = missingSettingMessage({ provider, apiKey, baseUrl, model: "pending" });
  if (missing) {
    notify(els.modelNotice, missing, "error");
    (isGateway ? els.gatewayUrl : els.apiKey).focus();
    return;
  }

  els.fetchModels.disabled = true;
  els.fetchModels.textContent = t("fetchingModels");
  notify(els.modelNotice, t("fetchingModelsNotice"));

  try {
    if (isGateway) {
      await saveSettings();
      await requestGatewayPermission(baseUrl);
    }
    const { models, reasoningByModel } = await requestModels(provider, apiKey, baseUrl);
    if (provider === "openrouter") {
      await chrome.storage.local.set({ openrouterModelReasoning: reasoningByModel });
      openrouterModelReasoning = reasoningByModel;
    }
    if (els.provider.value !== provider || els.apiKey.value.trim() !== apiKey) return;
    if (isGateway && normalizeGatewayUrl(els.gatewayUrl.value) !== baseUrl) return;
    updateModelReasoning(true);
    scheduleAutoSave();
    els.modelList.replaceChildren(
      ...models.map((modelId) => {
        const option = document.createElement("option");
        option.value = modelId;
        option.textContent = modelId;
        option.title = modelId;
        return option;
      }),
    );
    if (models.length) {
      els.model.focus();
      showModelOptions();
    } else {
      els.modelList.hidden = true;
      notify(els.modelNotice, t("modelsNone"), "error");
    }
    await updateProviderOptions(true, true);
  } catch (error) {
    // 게이트웨이는 API 키 없이 요청할 수 있으므로 서버가 인증을 요구할 때 입력을 안내함.
    if (isGateway && !apiKey && error.status === 401) {
      notify(els.modelNotice, t("gatewayNeedsKeyRetry"), "error");
      els.apiKey.focus();
      return;
    }
    notify(els.modelNotice, error.message || t("modelsFailed"), "error");
  } finally {
    els.fetchModels.disabled = false;
    els.fetchModels.textContent = t("fetchModels");
  }
}

/** 현재 폼의 API 키/모델 입력값을 표시 중인 프로바이더 자격증명 캐시에 반영함. */
function captureShownCredentials() {
  credentials[shownProvider] = {
    ...(credentials[shownProvider] || {}),
    apiKey: els.apiKey.value.trim(),
    model: els.model.value.trim(),
    ...(shownProvider === "openrouter"
      ? { providerSlug: els.openrouterProvider.value.trim() }
      : {}),
    ...(shownProvider === "gateway"
      ? { baseUrl: normalizeGatewayUrl(els.gatewayUrl.value) || els.gatewayUrl.value.trim() }
      : {}),
  };
}

/** 현재 폼의 용어집 입력값을 표시 중인 대상 언어의 캐시에 반영함. 한국어는 비우면 기본값을 사용함. */
function captureShownGlossary() {
  glossaries[shownTargetLang] =
    els.glossary.value.trim() || (shownTargetLang === "ko" ? DEFAULT_GLOSSARY : "");
}

/** 대상 언어의 용어집을 표시하고, 한국어에만 적용되는 말투 선택란의 표시 여부를 갱신함. */
function fillTargetLangFields() {
  shownTargetLang = els.targetLang.value;
  const isKorean = shownTargetLang === "ko";
  els.toneField.hidden = !isKorean;
  els.glossaryLabel.textContent = t("glossary", els.targetLang.selectedOptions[0]?.textContent ?? shownTargetLang);
  els.glossary.placeholder = isKorean ? DEFAULT_GLOSSARY : t("glossaryPlaceholder");
  els.glossary.value = glossaries[shownTargetLang] || (isKorean ? DEFAULT_GLOSSARY : "");
}

/** 플로팅 버튼을 표시할 사이트 목록을 현재 탭의 사이트부터 이름순으로 표시함. */
async function renderTranslatedSites() {
  const [{ translatedSites }, tab] = await Promise.all([
    chrome.storage.local.get({ translatedSites: [] }), getActiveTab(),
  ]);
  const sites = Array.isArray(translatedSites) ? [...translatedSites] : [];
  const current = tab?.url ? new URL(tab.url).hostname : "";
  sites.sort((a, b) => (b === current) - (a === current) || a.localeCompare(b));

  els.translatedSites.hidden = sites.length === 0;
  els.translatedSitesSummary.textContent = t("translatedSites", sites.length);
  els.translatedSiteList.replaceChildren(...sites.map((site) => {
    const name = document.createElement("span");
    name.textContent = site;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary-button";
    remove.textContent = t("removeSite");
    remove.ariaLabel = `${site} ${t("removeSite")}`;
    remove.addEventListener("click", () => removeTranslatedSite(site));
    const row = document.createElement("li");
    row.replaceChildren(name, remove);
    return row;
  }));
}

/** 사이트를 목록에서 제거함. 열려 있는 탭의 플로팅 버튼은 저장소 변경 이벤트로 바로 숨겨짐. */
async function removeTranslatedSite(site) {
  const { translatedSites } = await chrome.storage.local.get({ translatedSites: [] });
  await chrome.storage.local.set({ translatedSites: translatedSites.filter((value) => value !== site) });
  await renderTranslatedSites();
}

/** 저장소의 설정값을 입력 폼에 반영함. */
async function loadSettings() {
  const cfg = await chrome.storage.local.get({
    ...STORAGE_DEFAULTS, openrouterModelReasoning: {}, speedProfiles: {},
  });
  const provider = AVAILABLE_PROVIDERS.has(cfg.provider) ? cfg.provider : DEFAULT_PROVIDER;

  credentials =
    cfg.credentials && typeof cfg.credentials === "object" ? { ...cfg.credentials } : {};
  openrouterModelReasoning = cfg.openrouterModelReasoning && typeof cfg.openrouterModelReasoning === "object"
    ? cfg.openrouterModelReasoning : {};
  speedProfiles = cfg.speedProfiles && typeof cfg.speedProfiles === "object" ? cfg.speedProfiles : {};

  // 레거시(단일 apiKey/model) 저장 형식을 openai 자격증명으로 이관함.
  if (!credentials.openai && (cfg.apiKey || cfg.model)) {
    credentials.openai = { apiKey: cfg.apiKey, model: cfg.model };
  }

  els.provider.value = provider;
  els.tone.value = cfg.tone;
  els.reasoningEffort.value = cfg.reasoningEffort;
  glossaries = cfg.glossaries && typeof cfg.glossaries === "object" ? { ...cfg.glossaries } : {};
  // 과거 단일 용어집을 한국어 용어집으로 이관함.
  glossaries.ko ||= cfg.glossary?.trim() || DEFAULT_GLOSSARY;
  els.targetLang.value = cfg.targetLang;
  // 선택지에 없는 값이 저장되어 있으면 기본 언어를 사용함.
  if (!els.targetLang.value) els.targetLang.value = DEFAULT_TARGET_LANG;
  fillTargetLangFields();
  els.batchSize.value = normalizeBatchSize(cfg.batchSize);
  els.maxChars.value = normalizeMaxChars(cfg.maxChars);
  els.concurrency.value = normalizeConcurrency(cfg.concurrency);
  els.timeoutSec.value = normalizeTimeoutSec(cfg.timeoutSec);
  els.debug.checked = Boolean(cfg.debug);
  els.showProgressToast.checked = cfg.showProgressToast !== false;
  els.showFloatingButton.checked = cfg.showFloatingButton !== false;

  shownProvider = provider;
  fillCredentialFields(provider);
  lastReasoningSelection = selectedModelKey();
  updateModelReasoning(false, cfg.reasoningEffort);
  if (els.reasoningEffort.value !== cfg.reasoningEffort) scheduleAutoSave();
  // 측정 결과는 모델별로 저장하므로 모델과 추론 강도를 채운 뒤 최적화 기준을 복원함.
  syncBatchPreset();

  // 선택 프로바이더의 키/모델이 비어 있으면 설정 영역을 펼쳐 입력을 유도함.
  const cred = credentials[provider] || {};
  if (missingSettingMessage({ ...cred, provider })) {
    els.settings.open = true;
  }
  await updateProviderOptions();
}

/**
 * 활성 탭의 콘텐츠 스크립트에 번역 상태를 조회하여 버튼을 갱신함.
 * 콘텐츠 스크립트가 없는 페이지(chrome:// 등)에서는 비활성으로 간주함.
 */
async function refreshStatus() {
  const tab = await getActiveTab();
  if (!tab?.id) {
    translating = false;
    renderButton();
    return;
  }
  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { type: "get-status" });
    translating = Boolean(resp?.active);
  } catch {
    translating = false;
  }
  renderButton();
}

/**
 * 현재 폼 값을 저장소에 저장함. API 키/모델은 선택된 프로바이더별로 저장함.
 *
 * @param {boolean} [updateForm] - 정규화한 값을 입력 폼에도 반영할지 여부.
 * @returns {Promise<{provider: string, apiKey: string, model: string, baseUrl: string}>}
 *   선택된 프로바이더의 검증용 설정값(번역 시작 전 필수값 확인에 사용).
 */
async function saveSettings(updateForm = true) {
  if (updateForm) syncRoutingSelection();
  if (updateForm && selectedModelKey() !== lastReasoningSelection) {
    updateModelReasoning();
  }
  if (updateForm) await updateProviderOptions();
  captureShownCredentials();
  captureShownGlossary();
  const provider = els.provider.value;

  // 수동 저장과 번역 시작 시에는 보정된 값을 폼에도 표시하되,
  // 자동 저장 중에는 사용자가 작성 중인 입력값을 덮어쓰지 않음.
  const batchSize = normalizeBatchSize(els.batchSize.value);
  const maxChars = normalizeMaxChars(els.maxChars.value);
  const concurrency = normalizeConcurrency(els.concurrency.value);
  const timeoutSec = normalizeTimeoutSec(els.timeoutSec.value);
  if (updateForm) {
    els.batchSize.value = batchSize;
    els.maxChars.value = maxChars;
    els.concurrency.value = concurrency;
    syncBatchPreset();
    els.timeoutSec.value = timeoutSec;
    els.glossary.value = glossaries[shownTargetLang];
    if (provider === "gateway") els.gatewayUrl.value = credentials.gateway.baseUrl;
  }

  await chrome.storage.local.set({
    provider,
    credentials,
    targetLang: shownTargetLang,
    tone: els.tone.value,
    reasoningEffort: els.reasoningEffort.value,
    glossaries,
    batchSize,
    maxChars,
    concurrency,
    timeoutSec,
    debug: els.debug.checked,
    showProgressToast: els.showProgressToast.checked,
    showFloatingButton: els.showFloatingButton.checked,
  });

  const cred = credentials[provider] || {};
  return {
    provider,
    apiKey: cred.apiKey || "",
    model: cred.model || "",
    baseUrl: cred.baseUrl || "",
  };
}

/** 변경된 설정을 짧게 모아 저장함. 연속 입력 시 불필요한 저장 요청을 줄임. */
function scheduleAutoSave() {
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(async () => {
    autoSaveTimer = null;
    try {
      await saveSettings(false);
      notify(els.saveNotice, t("autoSaved"), "success");
    } catch {
      notify(els.saveNotice, t("autoSaveFailed"), "error");
    }
  }, AUTO_SAVE_DELAY_MS);
}

/** 팝업이 닫히기 전에 대기 중인 변경사항을 즉시 저장함. */
function flushAutoSave() {
  if (!autoSaveTimer) return;
  clearTimeout(autoSaveTimer);
  autoSaveTimer = null;
  void saveSettings(false).catch(() => {});
}

/**
 * 콘텐츠 스크립트에 메시지를 보냄. 응답할 스크립트가 없으면 다시 주입한 뒤 한 번 더 보냄.
 *
 * 확장 설치/업데이트 전에 열려 있던 탭은 스크립트가 없거나 연결이 끊긴 상태이고,
 * 로딩이 끝나지 않은 탭은 아직 스크립트가 실행되지 않은 상태임. 페이지를 새로 고치면
 * 입력 내용과 스크롤 위치를 잃으므로 새로 고침 대신 스크립트를 주입함.
 * 연결이 끊긴 이전 스크립트의 중복 주입 방지 플래그는 주입 전에 해제함.
 *
 * @param {number} tabId - 대상 탭 ID.
 * @param {object} message - 보낼 메시지.
 * @returns {Promise<*>} 콘텐츠 스크립트의 응답.
 * @throws {Error} 스크립트를 주입할 수 없는 페이지(chrome://, 웹스토어 등)일 때.
 */
async function sendToContentScript(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => { window.__aiTranslatorLoaded = false; },
    });
    await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content.js"] });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

/**
 * 번역을 시작함. 설정 검증 통과 시 콘텐츠 스크립트에 시작 신호를 보내고 팝업을 닫음.
 */
async function startTranslation() {
  const cfg = await saveSettings();
  const missing = missingSettingMessage(cfg);
  if (missing) {
    els.settings.open = true;
    notify(els.notice, missing, "error");
    return;
  }
  if (cfg.provider === "gateway") {
    try {
      await requestGatewayPermission(cfg.baseUrl);
    } catch (error) {
      notify(els.notice, error.message, "error");
      return;
    }
  }

  const tab = await getActiveTab();
  if (!tab?.id) {
    notify(els.notice, t("noActiveTab"), "error");
    return;
  }

  try {
    await sendToContentScript(tab.id, { type: "start-translation" });
    window.close(); // 시작 후 팝업을 닫음
  } catch {
    // 콘텐츠 스크립트를 주입할 수 없는 페이지(예: chrome:// 페이지, 확장 스토어)
    notify(
      els.notice,
      t("pageNotSupported"),
      "error",
    );
  }
}

/** 번역을 중지함. 콘텐츠 스크립트에 중지 신호를 보내고 버튼을 시작 상태로 되돌림. */
async function stopTranslation() {
  const tab = await getActiveTab();
  if (!tab?.id) return;

  try {
    await chrome.tabs.sendMessage(tab.id, { type: "stop-translation" });
  } catch {
    // 콘텐츠 스크립트가 없으면 무시함.
  }
  translating = false;
  renderButton();
  notify(els.notice, t("translationStoppedPopup"), "success");
}

/**
 * 속도 측정 결과와 적용한 설정을 사람이 읽을 수 있는 문구로 변환함.
 *
 * tok/s 는 프로바이더가 usage 로 알려준 긴 요청의 실측 출력 토큰 수에서만 계산함.
 * usage 를 주지 않는 프로바이더에서는 추정치를 만들지 않음.
 *
 * @param {{elapsedMs: number, requestCount: number, inputChars: number, outputChars: number, model: string, overheadMs: number, msPerChar: number, parallelism: number, parallelProbes: number, longProbe: {chars: number, ms: number, outputTokens: number|null}, usage: {inputTokens: number|null, outputTokens: number|null, totalTokens: number|null}|null}} result
 *   백그라운드가 반환한 측정 결과.
 * @param {{preset: string, batchSize: number, maxChars: number, concurrency: number, timeoutSec: number, latencySec: number, timeoutShort: boolean}|null} applied
 *   측정 결과로 적용한 설정. 직접 설정 상태라 적용하지 않았으면 null.
 * @returns {string} 표시할 결과 문구(줄바꿈 포함).
 */
function formatSpeedResult(result, applied) {
  const seconds = Math.max(result.elapsedMs, 1) / 1000;
  const lines = [];
  const usage = result.usage;
  const long = result.longProbe;

  lines.push(
    t("speedLatency", (result.overheadMs / 1000).toFixed(2), Math.round(1000 / result.msPerChar).toLocaleString()),
  );
  if (long?.outputTokens > 0) {
    lines.push(t("speedTokens", (long.outputTokens / (Math.max(long.ms, 1) / 1000)).toFixed(1)));
  } else {
    lines.push(t("speedNoTokens"));
  }
  lines.push(result.parallelism >= result.parallelProbes * PARALLEL_READY_RATIO
    ? t("speedParallel", result.parallelProbes, result.parallelism.toFixed(1))
    : t("speedSerial", result.parallelProbes, result.parallelism.toFixed(1)));
  lines.push(t("speedTotal", result.requestCount, seconds.toFixed(2), result.model));
  lines.push(t("speedChars", result.inputChars.toLocaleString(), result.outputChars.toLocaleString()));
  if (usage) {
    lines.push(
      t("speedUsage", usage.inputTokens ?? "?", usage.outputTokens ?? "?", usage.totalTokens ?? "?"),
    );
  }

  if (!applied) {
    lines.push(t("speedCustom"));
    return lines.join("\n");
  }
  lines.push(
    t("speedApplied", PRESET_LABELS[applied.preset], applied.batchSize, applied.maxChars,
      applied.concurrency, applied.timeoutSec),
  );
  lines.push(t("speedExpected", applied.latencySec.toFixed(1)));
  if (applied.latencySec > PRESET_TARGET_SEC[applied.preset]) {
    lines.push(t("speedSlow", PRESET_TARGET_SEC[applied.preset]));
  }
  if (applied.timeoutShort) {
    lines.push(t("speedTimeoutShort"));
  }
  return lines.join("\n");
}

/**
 * 동봉된 예문으로 처리 속도를 측정하고 결과를 표시함. 측정 결과는 현재 모델 기준으로
 * 저장하고, 선택된 최적화 기준이 있으면 그 기준으로 계산한 설정을 바로 적용함.
 * 측정 중 팝업을 닫으면 응답을 받지 못하므로 안내 문구로 알림.
 */
async function runSpeedTest() {
  const cfg = await saveSettings();
  const missing = missingSettingMessage(cfg);
  if (missing) {
    notify(els.speedNotice, missing, "error");
    return;
  }

  els.speedTest.disabled = true;
  els.speedTest.textContent = t("speedTesting");
  notify(els.speedNotice, t("speedTestingNotice"));

  try {
    if (cfg.provider === "gateway") await requestGatewayPermission(cfg.baseUrl);
    // 측정 중 폼이 바뀌어도 측정한 설정 기준으로 저장하도록 요청 전에 키와 기준을 고정함.
    const key = speedProfileKey();
    const preset = els.batchPreset.value;
    const result = await chrome.runtime.sendMessage({ type: "speed-test" });
    if (!result) throw new Error(t("speedNoResponse"));
    if (result.error) {
      notify(els.speedNotice, result.error, "error");
      return;
    }
    const { overheadMs, msPerChar, parallelism, parallelProbes } = result;
    speedProfiles = {
      ...speedProfiles,
      [key]: { overheadMs, msPerChar, parallelism, parallelProbes, measuredAt: new Date().toISOString() },
    };
    await chrome.storage.local.set({ speedProfiles });
    let applied = null;
    if (key === speedProfileKey()) {
      applied = applyBatchPreset(preset);
      if (applied) await saveSettings();
      else syncBatchPreset();
    }
    notify(els.speedNotice, formatSpeedResult(result, applied && { preset, ...applied }), "success");
  } catch (error) {
    notify(els.speedNotice, error.message || t("speedFailed"), "error");
  } finally {
    els.speedTest.disabled = false;
    els.speedTest.textContent = t("speedTest");
  }
}

// 버튼은 현재 모드에 따라 시작 또는 중지로 동작함.
els.translate.addEventListener("click", () => {
  if (translating) {
    stopTranslation();
  } else {
    startTranslation();
  }
});

// 대상 언어 전환: 현재 용어집을 이전 언어에 보존하고, 새 언어의 용어집을 표시함.
els.targetLang.addEventListener("change", () => {
  captureShownGlossary();
  fillTargetLangFields();
  notify(els.targetLangNotice, t("targetLangNotice"));
  scheduleAutoSave();
});

// 프로바이더 전환: 현재 입력값을 이전 프로바이더에 보존하고, 새 프로바이더의
// 저장 값을 폼에 표시함.
els.provider.addEventListener("change", () => {
  captureShownCredentials();
  shownProvider = els.provider.value;
  fillCredentialFields(shownProvider);
  clearModelOptions();
  updateModelReasoning(true);
  syncBatchPreset();
  scheduleAutoSave();
  return updateProviderOptions();
});

// 두 목록 모두 방향키로 이동하고 Enter로 선택하거나 Escape로 닫음.
function bindSearchList(input, list, show, close, choose) {
  input.addEventListener("focus", () => show());
  input.addEventListener("click", () => {
    if (list.hidden) show();
  });
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || list.hidden) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      list.focus();
      list.selectedIndex = Array.from(list.options).findIndex((option) => !option.hidden);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  list.addEventListener("click", choose);
  list.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      choose();
    } else if (event.key === "Escape") {
      event.preventDefault();
      input.focus();
      close();
    }
  });
}

bindSearchList(els.model, els.modelList, showModelOptions, closeModelOptions, chooseModel);
bindSearchList(els.openrouterProvider, els.openrouterProviderList,
  showProviderOptions, closeProviderOptions, chooseProvider);
els.model.addEventListener("input", handleModelChange);
els.model.addEventListener("change", handleModelChange);
els.openrouterRouting.addEventListener("change", handleRoutingChange);

els.fetchModels.addEventListener("click", fetchModelOptions);

els.openrouterProvider.addEventListener("input", () => {
  const normalized = els.openrouterProvider.value.toLowerCase();
  if (els.openrouterProvider.value !== normalized) els.openrouterProvider.value = normalized;
  showProviderOptions(normalized);
});
els.openrouterProvider.addEventListener("change", scheduleAutoSave);
els.apiKey.addEventListener("change", () => updateProviderOptions(true, true));
els.gatewayUrl.addEventListener("change", clearModelOptions);

els.batchPreset.addEventListener("change", () => {
  if (!applyBatchPreset(els.batchPreset.value)) return;
  scheduleAutoSave();
});

for (const field of [els.batchSize, els.maxChars, els.concurrency]) {
  field.addEventListener("input", syncBatchPreset);
}

// 측정 결과를 구분하는 값이 바뀌면 해당 모델의 측정 결과 기준으로 최적화 기준을 다시 표시함.
for (const [field, type] of [
  [els.model, "input"], [els.model, "change"], [els.reasoningEffort, "change"],
  [els.gatewayUrl, "change"], [els.openrouterProvider, "change"],
]) {
  field.addEventListener(type, syncBatchPreset);
}

for (const el of [
  els.gatewayUrl,
  els.apiKey,
  els.model,
  els.openrouterProvider,
  els.glossary,
  els.tone,
  els.reasoningEffort,
  els.batchSize,
  els.maxChars,
  els.concurrency,
  els.timeoutSec,
  els.debug,
  els.showProgressToast,
  els.showFloatingButton,
]) {
  el.addEventListener("input", scheduleAutoSave);
}

els.save.addEventListener("click", async () => {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  await saveSettings();
  notify(els.saveNotice, t("settingsSaved"), "success");
});

els.speedTest.addEventListener("click", runSpeedTest);

window.addEventListener("pagehide", flushAutoSave);

// 초기화: 설정 로드 후 현재 탭의 번역 상태를 반영함.
els.appVersion.textContent = `v${chrome.runtime.getManifest().version}`;
loadSettings();
renderTranslatedSites();
refreshStatus();
