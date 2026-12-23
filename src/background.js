// 백그라운드 서비스 워커
// 콘텐츠 스크립트로부터 번역 요청을 받아 LLM 프로바이더를 호출함.
// API 호출을 서비스 워커에서 수행하는 이유:
//  1) 페이지의 CSP(connect-src) 제약을 우회할 수 있음.
//  2) API 키를 페이지 컨텍스트에 노출하지 않고 확장 프로그램 내부에만 유지함.

import { translateSegments as openaiTranslate } from "./providers/openai.js";
import { translateSegments as claudeTranslate } from "./providers/claude.js";
import { translateSegments as openrouterTranslate } from "./providers/openrouter.js";
import { translateSegments as geminiTranslate } from "./providers/gemini.js";
import { translateSegments as gatewayTranslate } from "./providers/gateway.js";
import { DEFAULT_TARGET_LANG, TARGET_LANGUAGES } from "./providers/openai-compatible.js";
import { t } from "./i18n.js";

// 프로바이더 레지스트리. 향후 확장 시 이 객체에 항목을 추가함.
// 각 프로바이더는 translateSegments({ apiKey, model, segments, targetLang, tone, glossary })
// 시그니처를 따름.
const PROVIDERS = {
  openai: openaiTranslate,
  claude: claudeTranslate,
  openrouter: openrouterTranslate,
  gemini: geminiTranslate,
  gateway: gatewayTranslate,
};

const DEFAULT_PROVIDER = "openai";

/**
 * 저장소에서 사용자 설정(프로바이더/자격증명/대상 언어/말투/용어집)을 읽음.
 *
 * API 키와 모델은 프로바이더별로 `credentials[provider] = { apiKey, model }`
 * 형태로 저장함. 과거 단일 형식(최상위 `apiKey`/`model`)으로 저장된 값은
 * openai 자격증명으로 간주하여 하위 호환함.
 * 용어집은 `glossaries[대상 언어]` 에 저장하며, 과거 단일 `glossary` 는 한국어 용어집으로 간주함.
 *
 * @param {string} [fixedTargetLang] - 저장값 대신 사용할 대상 언어 코드.
 * @returns {Promise<{provider: string, apiKey: string, model: string, providerSlug: string, baseUrl: string, targetLang: string, tone: string, glossary: string, reasoningEffort: string, timeoutMs: number, debug: boolean}>}
 *   선택된 프로바이더의 설정값. tone 은 "banmal"(기본), "jondaenmal", "casual",
 *   reasoningEffort 는 추론 강도("none" 기본 / "minimal" / "low" / "default"),
 *   timeoutMs 는 요청 타임아웃(ms, 기본 60000), debug 는 상세 로그 여부.
 */
async function getSettings(fixedTargetLang) {
  const stored = await chrome.storage.local.get([
    "provider",
    "credentials",
    "targetLang",
    "tone",
    "glossaries",
    "glossary", // 레거시 호환용 한국어 용어집
    "reasoningEffort",
    "batchSize", "maxChars", "concurrency",
    "timeoutSec",
    "debug",
    "apiKey", // 레거시 호환용 최상위 키
    "model",
  ]);

  const provider = Object.hasOwn(PROVIDERS, stored.provider) ? stored.provider : DEFAULT_PROVIDER;
  const requestedLang = fixedTargetLang ?? stored.targetLang;
  const targetLang = Object.hasOwn(TARGET_LANGUAGES, requestedLang) ? requestedLang : DEFAULT_TARGET_LANG;
  const credentials = stored.credentials || {};
  const cred = credentials[provider] || {};

  let apiKey = cred.apiKey || "";
  let model = cred.model || "";
  // 레거시(단일 apiKey/model) 저장 형식 호환: 선택 프로바이더가 openai 이고
  // 신규 형식 값이 비어 있으면 과거 최상위 키를 사용함.
  if (provider === "openai") {
    if (!apiKey) apiKey = stored.apiKey || "";
    if (!model) model = stored.model || "";
  }

  function limit(value, min, max, fallback) {
    const n = Number(value);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  }

  return {
    batchSize: limit(stored.batchSize, 1, 100, 10),
    maxChars: limit(stored.maxChars, 500, 20000, 1000),
    concurrency: limit(stored.concurrency, 1, 10, 5),
    provider,
    apiKey,
    model,
    providerSlug: provider === "openrouter" ? String(cred.providerSlug || "").trim() : "",
    baseUrl: provider === "gateway" ? String(cred.baseUrl || "").trim() : "",
    targetLang,
    tone: stored.tone || "banmal",
    glossary: stored.glossaries?.[targetLang] || (targetLang === "ko" && stored.glossary) || "",
    reasoningEffort: stored.reasoningEffort || "none",
    // 저장은 초 단위(timeoutSec). 프로바이더에는 ms 로 전달함. 기본 60초.
    timeoutMs: (Number(stored.timeoutSec) || 60) * 1000,
    debug: Boolean(stored.debug),
  };
}

/**
 * 세그먼트 배열을 번역함. 설정 검증 후 해당 프로바이더로 위임함.
 *
 * @param {string[]} segments - 번역할 원문 배열.
 * @returns {Promise<{translations?: string[], missingIndices?: number[], error?: string, errorCode?: string|null, requestStats?: {segmentCount: number, charCount: number, timeoutMs: number}}>} 번역 결과 또는 오류 정보.
 */
async function handleTranslate(segments) {
  const {
    provider,
    apiKey,
    model,
    providerSlug,
    baseUrl,
    targetLang,
    tone,
    glossary,
    reasoningEffort,
    timeoutMs,
    debug,
  } = await getSettings();

  if (provider === "gateway" && !baseUrl) {
    return { error: t("errorNoGatewayUrl") };
  }
  if (provider !== "gateway" && !apiKey) {
    return { error: t("errorNoApiKey") };
  }
  if (!model) {
    return { error: t("errorNoModel") };
  }

  const translate = PROVIDERS[provider];
  if (!translate) {
    return { error: t("errorUnknownProvider", provider) };
  }

  const startedAt = Date.now();
  if (debug) {
    console.debug(
      `[ai_translator ${new Date().toISOString()}] [background/handleTranslate] ` +
        `dispatch provider=${provider} model=${model} segments=${segments.length}`,
    );
  }

  try {
    const translations = await translate({
      apiKey,
      model,
      providerSlug,
      baseUrl,
      segments,
      targetLang,
      tone,
      glossary,
      reasoningEffort,
      timeoutMs,
      debug,
    });
    if (debug) {
      console.debug(
        `[ai_translator ${new Date().toISOString()}] [background/handleTranslate] ` +
          `done in ${Date.now() - startedAt}ms, translations=${translations.length}`,
      );
    }
    return { translations, missingIndices: translations.missingIndices || [] };
  } catch (err) {
    // [background.js/handleTranslate] 번역 실패 시 콘텐츠 스크립트로 오류 전달.
    // 콘솔 오류 로그는 debug 일 때만 남기며, 프로바이더/모델/소요시간을 함께 남겨
    // 간헐적 실패의 원인 추적을 도움.
    if (debug) {
      console.error(
        `[ai_translator ${new Date().toISOString()}] [background/handleTranslate] ` +
          `translate failed (provider=${provider}, model=${model}, ${Date.now() - startedAt}ms):`,
        err,
      );
    }
    return {
      error: err.message,
      errorCode: err.code || null,
      requestStats: {
        segmentCount: segments.length,
        charCount: segments.reduce((total, segment) => total + segment.length, 0),
        timeoutMs,
      },
    };
  }
}

// 속도 측정용 예문 파일(확장 패키지에 동봉). 팝업의 "속도 측정" 버튼이 사용함.
const SPEED_TEST_FILE = "speed_test.txt";

/**
 * 속도 측정용 예문을 읽어 줄 단위 세그먼트 배열로 변환함.
 *
 * 실제 번역과 동일하게 블록 단위(문단/제목)로 나눠 보내기 위해 빈 줄을 제외한
 * 각 줄을 하나의 세그먼트로 취급함.
 *
 * @returns {Promise<string[]>} 번역할 세그먼트 배열.
 * @throws {Error} 예문 파일을 읽지 못했을 때.
 */
async function loadSpeedTestSegments() {
  const response = await fetch(chrome.runtime.getURL(SPEED_TEST_FILE));
  if (!response.ok) {
    throw new Error(t("errorSampleRead", response.status));
  }
  const text = await response.text();
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// 속도 측정 요청 구성. 짧은 요청과 긴 요청으로 지연 모델(고정 지연 + 문자당 처리 시간)을
// 구하고, 동시 요청으로 서버의 실제 병렬 처리 능력을 확인함.
const SPEED_LONG_PROBE_CHARS = 900;
const SPEED_PARALLEL_PROBE_CHARS = 300;
const SPEED_PARALLEL_PROBES = 3;
// 느린 로컬 LLM 도 측정할 수 있도록 측정 요청에는 허용 최대 타임아웃을 적용함.
const SPEED_TEST_TIMEOUT_MS = 300000;
// 응답이 매우 빨라 차이가 0에 가깝게 측정돼도 계산이 발산하지 않도록 두는 하한(ms/문자).
const MIN_MS_PER_CHAR = 0.05;

/**
 * 예문 세그먼트를 측정 단계별 요청으로 나눔.
 *
 * 첫 줄은 짧은 요청, 이어지는 줄은 긴 요청, 남은 줄은 동시 요청에 사용함.
 * 예문이 부족하면 동시 요청은 앞쪽 줄을 다시 사용함.
 *
 * @param {string[]} segments - 예문 세그먼트 배열(2개 이상).
 * @returns {{short: string[], long: string[], parallel: string[][]}} 단계별 요청 배치.
 */
function buildSpeedProbes(segments) {
  function take(start, minChars) {
    const chunk = [];
    let chars = 0;
    let index = start;
    while (index < segments.length && chars < minChars) {
      chunk.push(segments[index]);
      chars += segments[index++].length;
    }
    return { chunk, next: index };
  }
  const long = take(1, SPEED_LONG_PROBE_CHARS);
  const parallel = [];
  let next = long.next;
  while (parallel.length < SPEED_PARALLEL_PROBES) {
    if (next >= segments.length) next = 1;
    const part = take(next, SPEED_PARALLEL_PROBE_CHARS);
    parallel.push(part.chunk);
    next = part.next;
  }
  return { short: [segments[0]], long: long.chunk, parallel };
}

// 동봉 예문으로 요청 고정 지연, 문자당 처리 시간, 병렬 처리 능력을 측정함.
// 팝업은 이 결과로 최적화 기준별 배치 설정을 계산함.
async function handleSpeedTest() {
  // 예문이 영어이므로 측정 기준이 달라지지 않도록 대상 언어를 한국어로 고정함.
  const settings = await getSettings("ko");
  const { provider, apiKey, model, baseUrl } = settings;

  if (provider === "gateway" && !baseUrl) return { error: t("errorNoGatewayUrl") };
  if (provider !== "gateway" && !apiKey) return { error: t("errorNoApiKey") };
  if (!model) return { error: t("errorNoModel") };

  const translate = PROVIDERS[provider];
  if (!translate) return { error: t("errorUnknownProvider", provider) };

  let segments;
  try {
    segments = await loadSpeedTestSegments();
  } catch (err) {
    return { error: err.message };
  }
  if (segments.length < 2) return { error: t("errorSampleShort") };

  const probes = buildSpeedProbes(segments);
  let outputChars = 0;
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  async function timeRequest(batch) {
    const startedAt = performance.now();
    const result = await translate({ ...settings, timeoutMs: SPEED_TEST_TIMEOUT_MS, segments: batch });
    const ms = performance.now() - startedAt;
    if (result.length !== batch.length || result.missingIndices?.length) {
      throw new Error(t("errorSampleMissing"));
    }
    outputChars += result.reduce((sum, text) => sum + (text?.length || 0), 0);
    for (const key of Object.keys(usage)) {
      const count = result.usage?.[key];
      usage[key] = usage[key] !== null && Number.isFinite(count) ? usage[key] + count : null;
    }
    const outputTokens = result.usage?.outputTokens;
    return {
      chars: batch.reduce((sum, text) => sum + text.length, 0),
      ms,
      outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
    };
  }

  const startedAt = performance.now();
  try {
    const short = await timeRequest(probes.short);
    const long = await timeRequest(probes.long);
    // 두 요청의 차이로 문자당 처리 시간을 구함. 응답 편차로 차이가 작거나 음수가 되면
    // 긴 요청 평균 속도의 일부를 하한으로 사용함.
    const deltaChars = long.chars - short.chars;
    const fitted = deltaChars > 0 ? (long.ms - short.ms) / deltaChars : 0;
    const msPerChar = Math.max(fitted, (long.ms / long.chars) * 0.2, MIN_MS_PER_CHAR);
    const overheadMs = Math.max(short.ms - msPerChar * short.chars, 0);

    // 순서대로 처리했을 때의 예상 시간 대비 실제 경과 시간으로 병렬도를 구함.
    const parallelStartedAt = performance.now();
    const parallel = await Promise.all(probes.parallel.map(timeRequest));
    const wallMs = Math.max(performance.now() - parallelStartedAt, 1);
    const serialMs = parallel.reduce((sum, probe) => sum + overheadMs + msPerChar * probe.chars, 0);
    const parallelism = Math.min(Math.max(serialMs / wallMs, 1), parallel.length);

    const measured = [short, long, ...parallel];
    return {
      provider, model,
      elapsedMs: performance.now() - startedAt,
      requestCount: measured.length,
      inputChars: measured.reduce((sum, probe) => sum + probe.chars, 0),
      outputChars,
      overheadMs, msPerChar, parallelism,
      parallelProbes: parallel.length,
      longProbe: long,
      usage: Object.values(usage).every((count) => count === null) ? null : usage,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// 콘텐츠 스크립트로부터의 메시지 처리.
// sendResponse 를 비동기로 호출하므로 리스너에서 true 를 반환해야 함.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "translate-batch") {
    handleTranslate(message.segments).then(sendResponse);
    return true;
  }
  if (message?.type === "speed-test") {
    handleSpeedTest().then(sendResponse);
    return true;
  }
  return false;
});
