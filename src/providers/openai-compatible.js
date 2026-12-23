// OpenAI 호환 Chat Completions 공통 번역 로직
// OpenAI 와 OpenRouter 는 요청/응답 스키마가 사실상 동일하므로(엔드포인트 URL 과
// 일부 헤더만 다름), 이 모듈이 실제 번역 로직을 담당하고 각 프로바이더 파일은
// 엔드포인트/추가 헤더만 지정하는 얇은 래퍼로 구성함.

// 지원하는 번역 대상 언어. 키는 저장소에 저장하는 코드, 값은 프롬프트에 넣는 영어 이름.
// 언어를 추가하면 popup.html 의 target-lang 선택지에도 등록해야 함.
export const TARGET_LANGUAGES = {
  ko: "Korean",
  en: "English",
  ja: "Japanese",
  "zh-CN": "Simplified Chinese",
  "zh-TW": "Traditional Chinese",
  es: "Spanish",
  fr: "French",
  de: "German",
  vi: "Vietnamese",
};
export const DEFAULT_TARGET_LANG = "ko";

// 인라인 태그 위치 규칙. 한국어는 어순 차이가 커서 예시를 함께 제공함.
const KOREAN_WORD_ORDER_RULE =
  "Korean word order differs from English, so you MUST move each inline tag to wrap the Korean words that correspond to the " +
  "SAME content it originally wrapped. Example: `Meta has <a href=\"x\">deactivated</a> the tool` -> " +
  "`메타는 그 도구를 <a href=\"x\">비활성화</a>했다`. Keep the tag balanced (matching open/close) and around the translated equivalent.";
const wordOrderRule = (language) =>
  `Word order may differ between the source language and ${language}, so you MUST move each inline tag to wrap the ${language} words ` +
  "that correspond to the SAME content it originally wrapped. Keep the tag balanced (matching open/close) and around the translated equivalent.";

// 번역 지시용 시스템 프롬프트의 공통 기본 규칙.
// 각 세그먼트는 블록 요소(p, li, h1~h6 등)의 innerHTML 조각이며, 문장 중간에
// <a>/<em>/<strong> 등 인라인 태그가 섞여 있을 수 있음. 텍스트만 대상 언어로
// 번역하고 태그/속성은 그대로 보존하되, 대상 언어 어순에 맞게 태그 위치를 옮기도록
// 지시함. 이렇게 해야 인라인 태그로 쪼개진 한 문장이 조각나지 않고 자연스럽게 번역됨.
// 세그먼트를 배열이 아닌 "인덱스 키" 객체로 주고받아, 모델이 세그먼트를 병합/분할/
// 누락해도 키 기준으로 원문과 정렬을 유지할 수 있게 함(개수 어긋남으로 인한 배치
// 전체 폐기 방지).
const baseRules = (language) => [
  "You are a professional translator specializing in web page content.",
  "Each segment is an HTML fragment (the inner HTML of a single block element). " +
    "It may be plain text, or it may contain inline tags such as <a>, <em>, <strong>, <span>, <code>, <sup>, <br>.",
  `Translate the human-readable text into natural, fluent ${language}, treating the WHOLE fragment as one continuous sentence/paragraph. ` +
    "Do NOT translate each tag's text in isolation — read across the tags so the result reads naturally.",
  "Translate EVERY human-readable sentence, heading, title, question, caption, label, and UI phrase regardless of " +
    "its length or word count. Do not leave text unchanged merely because it is short, fragmentary, a heading, " +
    "a question, or lacks terminal punctuation. Only preserve code, URLs, numbers, and genuinely untranslatable proper nouns.",
  "Preserve every HTML tag and ALL of its attributes (href, class, id, data-*, etc.) EXACTLY as given. " +
    "Never translate, rename, reorder, or drop attributes or their values (especially URLs).",
  "NEVER delete an <a> element or unwrap it into plain text. Every <a> in a segment MUST appear in that segment's " +
    "translation with its href value byte-for-byte identical. If the link text is a bare URL, keep the URL as-is and " +
    "keep it inside the same <a> element.",
  language === TARGET_LANGUAGES.ko ? KOREAN_WORD_ORDER_RULE : wordOrderRule(language),
  "Do NOT translate or alter the text inside <code> elements, and leave numbers, URLs, and untranslatable proper nouns unchanged.",
  "An empty <span data-ai-translator-protected=\"TOKEN\"></span> is an opaque placeholder for protected page content. " +
    "Preserve each such element and its attribute value EXACTLY, keep it empty, and never duplicate or remove it.",
  "Do NOT add any tags, wrappers, code fences, or attributes that were not in the input.",
  'The input is a JSON object of the form {"segments": {"0": "...", "1": "...", ...}} whose keys are string indices.',
  'Return ONLY a JSON object of the form {"translations": {"0": "...", "1": "...", ...}}.',
  "The translations object MUST use EXACTLY the same set of keys as the input segments — one translated HTML fragment per key.",
  "NEVER merge multiple segments into one, split one segment into several, drop a key, add new keys, or leave a value empty.",
  `If a segment is already ${language} or should not be translated (e.g. only code or a bare number), return it unchanged under its key.`,
  "Do not add any explanation or extra keys.",
];

// 말투(문체) 지침. 대상 언어가 한국어일 때만 사용함. 고정 말투 모드는 페이지 전체에 같은 문체를 적용하고,
// 캐주얼 모드는 게시물·댓글 화자별 격식과 태도의 차이를 유지함.
const TONE_INSTRUCTIONS = {
  // 반말(해라체): 친구에게 말하는 구어체가 아니라, 한국 신문·통신사 기사에서 쓰는
  // 객관적 문어체 평서형(해라체). 구어체 종결어미(~야, ~해)와 속어를 금지하고,
  // 2인칭 'you'는 반말 호칭(너/네) 대신 '당신' 또는 무주어로 처리하도록 지시함.
  banmal:
    "Write ALL translations in the style of a Korean NEWS ARTICLE — the objective, formal written " +
    "declarative style (문어체 해라체) used by newspapers and news agencies. This is NOT casual speech. " +
    "Use written declarative endings such as ~다, ~이다, ~였다, ~했다, ~한다, ~라고 밝혔다, ~것으로 알려졌다. " +
    "NEVER use colloquial/conversational endings or particles such as ~야, ~해, ~거야, ~네, ~지, ~잖아, " +
    "and NEVER use slang or a chatty, talking-to-a-friend tone. " +
    "Never use polite/formal-speech endings (존댓말) such as ~습니다, ~합니다, ~에요, ~예요, ~이에요, ~세요. " +
    "First-person pronouns MUST match this non-honorific style: translate I/me/my as 나/나를/내 and " +
    "we/us/our as 우리/우리를/우리의, or omit the pronoun when natural. NEVER use the humble or polite " +
    "forms 저, 저는, 제가, 저를, 제, 저희, 저희는, 저희가, 저희의. For example, `I bought it` MUST be " +
    "`나는 그것을 구매했다` or naturally `그것을 구매했다`, NEVER `저는 그것을 구매하였다`. " +
    "For the English second person ('you', 'your', 'yourself'), do NOT use 너/네/니; render it as '당신'/'당신의', " +
    "or omit the subject/possessive entirely when that reads more naturally, as Korean news writing commonly does. " +
    "Keep the tone objective and consistent across every segment.",
  // 존댓말(합쇼체): 정중한 격식체.
  jondaenmal:
    "Write ALL translations in polite, formal Korean (존댓말), " +
    "using endings such as ~습니다, ~합니다, ~입니다. " +
    "Keep the tone consistent across every segment.",
  // 캐주얼체: Reddit 같은 일반 게시판에서 화자별 친밀도·격식·태도를 보존함.
  // 일괄 반말/존댓말로 평탄화하거나 과격한 커뮤니티 고유 말투를 새로 만들지 않음.
  casual:
    "Write in natural Korean online-community speech suitable for a broad, civil discussion forum such as Reddit. " +
    "Do NOT force one speech level across the batch or page, and do NOT assume all segments share one speaker. " +
    "Infer each apparent speaker's register from the source wording, attitude, relationship cues, quotations, and context. " +
    "Preserve meaningful differences in formality: use casual 반말 endings such as ~해, ~했어, ~거야 when the source is relaxed or intimate; " +
    "conversational polite 해요체 such as ~해요, ~했어요, ~네요 when it is friendly or respectfully conversational; " +
    "and formal 합니다체 or stronger honorific language when the source is notably formal or deferential. " +
    "Keep a single apparent speaker's register coherent, but never normalize different speakers to one uniform tone. " +
    "Do not switch speech levels randomly merely to create variety; every difference must be supported by the source or context. " +
    "Choose first-person forms such as 나/내 or 저/제 and honorifics consistently with that speaker's inferred register. " +
    "When the source does not provide enough evidence, default to friendly, moderately courteous mainstream Korean rather than an extreme style. " +
    "Examples by register: `Yeah, I tried that too` may become `응, 나도 그거 해봤어`; " +
    "`Thanks for sharing. I tried it too` may become `공유해 주셔서 감사해요. 저도 해봤어요`; " +
    "and `We sincerely appreciate your assistance` may become `도움을 주셔서 진심으로 감사드립니다`. " +
    "Keep the result conversational and readable, but do not introduce profanity, insults, demeaning language, aggressive slang, mock honorifics, " +
    "or community-specific speech patterns associated with hostile or extreme forums such as Ilbe or DC Inside. " +
    "If the source itself is rude or profane, preserve its intent without making it harsher. Use mainstream internet expressions sparingly and only when natural.",
};

// 한국어 외의 언어에는 말투를 지정하지 않고 원문의 격식을 따르게 함.
const SOURCE_REGISTER_INSTRUCTION =
  "Match the register of the source text (formality, tone, and attitude), and keep it consistent for each apparent speaker or author.";

const DEFAULT_TONE = "banmal";
// 한국어 용어집이 비어 있을 때 적용하는 기본 용어집.
const DEFAULT_GLOSSARY = [
  "Sam Altman=샘 올트먼",
  "Elon Musk=일론 머스크",
  "Gemini=제미나이",
  "Palantir=팔란티어"
].join("\n");

/**
 * 용어집 원문(줄 단위 매핑 문자열)을 [원어, 번역어] 쌍 배열로 파싱함.
 *
 * 각 줄은 `원어=번역어` 형식을 사용하며, 구분자로 `=>`, `->`, `→`, `=`, 탭을
 * 지원함. 빈 줄과 `#`로 시작하는 주석 줄은 무시함. 원어/번역어의 앞뒤 공백은
 * 제거함.
 *
 * @param {string} glossary - 사용자가 입력한 용어집 원문. 예: "Sam Altman=샘 올트먼".
 * @returns {Array<[string, string]>} [원어, 번역어] 쌍의 배열. 유효 항목이 없으면 빈 배열.
 */
function parseGlossary(glossary) {
  if (!glossary || typeof glossary !== "string") return [];

  const pairs = [];
  for (const rawLine of glossary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    // 가장 먼저 등장하는 구분자 위치를 찾아 좌/우로 분리함.
    const match = line.match(/\s*(=>|->|→|=|\t)\s*/);
    if (!match) continue;

    const source = line.slice(0, match.index).trim();
    const target = line.slice(match.index + match[0].length).trim();
    if (source && target) pairs.push([source, target]);
  }
  return pairs;
}

/**
 * 대상 언어/말투/용어집 설정을 반영한 시스템 프롬프트 문자열을 생성함.
 *
 * @param {object} params - 프롬프트 구성 옵션.
 * @param {string} [params.targetLang] - 대상 언어 코드(TARGET_LANGUAGES 의 키). 미지정 또는 미지원 시 한국어.
 * @param {string} [params.tone] - 말투 키("banmal", "jondaenmal", "casual"). 미지정 시 기본 반말. 한국어에만 적용함.
 * @param {string} [params.glossary] - 대상 언어의 용어집 원문(줄 단위 매핑 문자열).
 * @returns {string} 번역 요청에 사용할 시스템 프롬프트.
 */
export function buildSystemPrompt({ targetLang, tone, glossary }) {
  const lang = Object.hasOwn(TARGET_LANGUAGES, targetLang) ? targetLang : DEFAULT_TARGET_LANG;
  const language = TARGET_LANGUAGES[lang];
  const isKorean = lang === "ko";
  const parts = [baseRules(language).join(" ")];

  parts.push(isKorean
    ? TONE_INSTRUCTIONS[tone] ?? TONE_INSTRUCTIONS[DEFAULT_TONE]
    : SOURCE_REGISTER_INSTRUCTION);

  const effectiveGlossary = glossary?.trim() || (isKorean ? DEFAULT_GLOSSARY : "");
  const pairs = parseGlossary(effectiveGlossary);
  if (pairs.length > 0) {
    const lines = [
      "Apply the following fixed terminology mapping. " +
        "Whenever a source term (left) appears in a segment, you MUST render it " +
        `exactly as the given ${language} term (right), matching surrounding grammar:`,
    ];
    for (const [source, target] of pairs) {
      lines.push(`- "${source}" => "${target}"`);
    }
    parts.push(lines.join("\n"));
  }

  return parts.join("\n\n");
}

/**
 * 프로바이더별 usage 응답을 공통 형태로 정규화함.
 *
 * OpenAI 호환(`prompt_tokens`/`completion_tokens`)과 Gemini Interactions
 * (`total_input_tokens`/`total_output_tokens`) 등 필드명이 달라 흡수함.
 * 유효한 수치가 하나도 없으면 null 을 반환함(추정값을 만들지 않음).
 *
 * @param {*} usage - 응답 본문의 usage 객체.
 * @returns {{inputTokens: number|null, outputTokens: number|null, totalTokens: number|null}|null}
 *   정규화된 토큰 사용량 또는 null.
 */
function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;

  const pick = (...values) => {
    for (const value of values) {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return null;
  };

  const inputTokens = pick(usage.prompt_tokens, usage.input_tokens, usage.total_input_tokens);
  const outputTokens = pick(
    usage.completion_tokens,
    usage.output_tokens,
    usage.total_output_tokens,
  );
  const totalTokens =
    pick(usage.total_tokens) ??
    (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);

  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  return { inputTokens, outputTokens, totalTokens };
}

/**
 * 번역 결과 배열에 정규화한 토큰 사용량을 부가 속성으로 붙임(속도 측정용).
 * 열거 불가 속성으로 두어 배열 자체를 다루는 기존 로직(순회/비교/직렬화)에는
 * 영향을 주지 않게 함.
 *
 * @param {string[]} translations - 번역 결과 배열.
 * @param {*} usage - 응답 본문의 usage 객체.
 * @returns {string[]} 입력받은 배열(usage 속성 부착).
 */
export function attachUsage(translations, usage) {
  Object.defineProperty(translations, "usage", {
    value: normalizeUsage(usage),
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return translations;
}

/**
 * 오류 응답 본문을 안전하게 읽음. 본문 파싱 실패 시 빈 문자열을 반환함.
 *
 * @param {Response} res - fetch 응답 객체.
 * @returns {Promise<string>} 응답 본문 텍스트 또는 빈 문자열.
 */
async function safeReadText(res) {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

/**
 * 디버그 로그를 출력함. debug 플래그가 켜져 있을 때만 콘솔에 남김.
 * 형식: `[ai_translator <ISO타임스탬프>] [<위치>] <메시지>`.
 *
 * @param {boolean} debug - 디버그 로그 활성 여부.
 * @param {string} location - 로그 발생 위치(파일/함수).
 * @param {string} message - 로그 메시지(영문).
 * @param {*} [data] - 함께 출력할 부가 데이터(선택).
 */
function logDebug(debug, location, message, data) {
  if (!debug) return;
  const line = `[ai_translator ${new Date().toISOString()}] [${location}] ${message}`;
  if (data !== undefined) console.debug(line, data);
  else console.debug(line);
}

// 배치당 요청 타임아웃 기본값(ms). 설정에서 조정 가능하며(초 단위), 미지정 시 이 값을 씀.
// 느린 모델(예: OpenRouter 가 느린 공급자로 라우팅)이 keep-alive 패딩만 흘리며 오래
// 걸릴 때, 무한정 매달리지 않도록 상한을 둠.
const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
// 최초 시도 외 추가 재시도 횟수. 일시적 오류(타임아웃/429/5xx/빈 응답)에만 적용함.
const MAX_RETRIES = 2;
// 지수 백오프 기본 지연(ms). 실제 지연 = BASE * 2^(재시도-1) + 지터.
const RETRY_BASE_DELAY_MS = 1000;

// max_completion_tokens 자동 산정 파라미터.
// 이 값에는 (GPT-5 계열의) 추론 토큰까지 포함되므로, 잘림을 막기 위해 넉넉히 잡음.
// 목적은 상한을 "충분히 높게" 보장하는 것(일부 프로바이더의 낮은 기본 상한으로 인한
// 잘림 방지)이지, 출력을 조이는 것이 아님.
const OUTPUT_TOKENS_PER_CHAR = 1.3; // 입력 문자당 예상 출력 토큰(보수적)
const MAX_TOKENS_BUFFER = 3000; // 추론/안전 여유분
const MAX_TOKENS_FLOOR = 2000; // 하한(작은 배치도 추론 여유 확보)
// 상한. 모델의 최대 출력 토큰을 넘는 값은 요청 자체가 400으로 거부됨(예: 128000).
const MAX_TOKENS_CEILING = 64000;

/**
 * 배치의 총 입력 문자 수로부터 max_completion_tokens 값을 산정함.
 * 추론 토큰까지 포함하는 상한이므로 여유분을 더해 잘림을 방지함.
 *
 * @param {number} totalChars - 배치 내 모든 세그먼트의 문자 수 합.
 * @returns {number} 산정된 max_completion_tokens 값(정수, FLOOR 이상 CEILING 이하).
 */
export function computeMaxTokens(totalChars) {
  const estimated = Math.ceil(totalChars * OUTPUT_TOKENS_PER_CHAR) + MAX_TOKENS_BUFFER;
  return Math.min(MAX_TOKENS_CEILING, Math.max(MAX_TOKENS_FLOOR, estimated));
}

// response_format=json_object 를 미지원(400)하는 것으로 확인된 모델 키(`endpoint|model`)
// 캐시. 한 번 확인되면 이후 배치는 처음부터 해당 필드를 생략해 불필요한 400 을 피함.
// 서비스 워커가 재시작되면 비워지고 다시 학습함.
const NO_JSON_OBJECT_MODELS = new Set();

// content 배열을 거부한 모델·실행 제공자 조합은 문자열 시스템 메시지를 사용함.
const STRING_CONTENT_MODELS = new Set();

/**
 * 지정 시간만큼 대기함.
 *
 * @param {number} ms - 대기 시간(ms).
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 모델이 거부한 추론 값을 대체할, 확인된 추론 강도(effort|null) 캐시. key=`endpoint|model`.
// null 은 "추론 파라미터를 아예 보내지 않음"을 의미함. 서비스 워커 재시작 시 초기화됨.
const REASONING_EFFORT_OVERRIDE = new Map();

// 추론 강도 우선순위(추론이 적은 순). 폴백 시 이 순서로 지원되는 값을 고름.
const REASONING_PREFERENCE = ["none", "minimal", "low", "medium", "high", "xhigh"];

/**
 * HTTP 400 응답 본문이 response_format(json_object) 미지원 오류인지 판별함.
 * 프로바이더마다 문구가 달라 핵심 키워드로 느슨하게 매칭함. 일부 제공자처럼
 * json_object 를 받고도 스키마를 요구하는(`Missing required parameter: 'jsonSchema'`)
 * 경우도 같은 폴백(필드 제거 후 재시도) 대상으로 처리함.
 *
 * @param {number} status - HTTP 상태 코드.
 * @param {string} detail - 응답 본문 텍스트.
 * @returns {boolean} response_format 미지원 오류로 보이면 true.
 */
function isUnsupportedResponseFormat(status, detail) {
  if (status !== 400 || !detail) return false;
  return /response.?format|json[_\s-]?object|json[_\s-]?schema/i.test(detail);
}

/**
 * HTTP 400 응답 본문이 reasoning(추론 강도) 값 미지원 오류인지 판별함.
 *
 * @param {number} status - HTTP 상태 코드.
 * @param {string} detail - 응답 본문 텍스트.
 * @returns {boolean} 추론 값 미지원 오류로 보이면 true.
 */
function isUnsupportedReasoning(status, detail) {
  if (status !== 400 || !detail) return false;
  return /reasoning/i.test(detail) && /unsupported|not support|invalid/i.test(detail);
}

/**
 * 오류 메시지의 "Supported values are: 'none', 'low', ..." 문구에서 지원 값 목록을 파싱함.
 *
 * @param {string} detail - 응답 본문 텍스트.
 * @returns {string[]} 지원되는 추론 값 소문자 배열(파싱 불가 시 빈 배열).
 */
function parseSupportedReasoning(detail) {
  if (!detail) return [];
  const m = detail.match(/supported values? are[:\s]*([^.]*)/i);
  const scope = m ? m[1] : "";
  const quoted = scope.match(/'([a-z]+)'/gi) || [];
  return quoted.map((v) => v.replace(/'/g, "").toLowerCase());
}

/**
 * 거부된 추론 값을 대체할 폴백 값을 고름. 지원 목록이 있으면 그 안에서 추론이 가장
 * 적은 값을, 없으면 null(추론 파라미터 생략)을 반환함.
 *
 * @param {string[]} supported - 지원되는 추론 값 목록.
 * @param {string|null} rejected - 방금 거부된 값.
 * @returns {string|null} 폴백 추론 값 또는 null(파라미터 생략).
 */
function pickFallbackEffort(supported, rejected) {
  if (supported && supported.length > 0) {
    for (const v of REASONING_PREFERENCE) {
      if (v !== rejected && supported.includes(v)) return v;
    }
  }
  return null;
}

/**
 * 재시도 가능 여부 플래그를 담은 Error 를 생성함.
 *
 * @param {string} message - 오류 메시지.
 * @param {object} [opts] - 옵션.
 * @param {boolean} [opts.retryable] - 일시적 오류로 재시도 가능하면 true.
 * @param {number|null} [opts.retryAfterMs] - 서버가 지정한 재시도 대기(ms), 없으면 null.
 * @param {string|null} [opts.code] - 호출자가 분기할 수 있는 오류 코드.
 * @returns {Error} 부가 속성이 설정된 Error.
 */
function makeError(message, { retryable = false, retryAfterMs = null, code = null } = {}) {
  const err = new Error(message);
  err.retryable = retryable;
  err.retryAfterMs = retryAfterMs;
  err.code = code;
  return err;
}

/**
 * HTTP `Retry-After` 헤더를 ms 로 파싱함. 초 단위 정수 또는 HTTP 날짜를 지원함.
 *
 * @param {string|null} value - Retry-After 헤더 값.
 * @returns {number|null} 대기 시간(ms) 또는 파싱 불가 시 null.
 */
function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

/**
 * 재시도 대기 시간을 계산함. 서버가 Retry-After 를 준 경우 이를 우선 사용하고,
 * 아니면 지수 백오프에 지터를 더함.
 *
 * @param {number} attempt - 재시도 회차(1부터 시작).
 * @param {number|null} retryAfterMs - 서버 지정 대기(ms) 또는 null.
 * @returns {number} 대기 시간(ms).
 */
function retryDelayMs(attempt, retryAfterMs) {
  if (retryAfterMs && retryAfterMs > 0) return retryAfterMs;
  const base = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  const jitter = Math.floor(Math.random() * 250);
  return base + jitter;
}

/**
 * 파싱된 응답에서 인덱스→번역 맵을 유연하게 추출함. 소형 모델이 지시한 래퍼
 * 스키마를 매번 지키지 않으므로(래퍼 생략·배열 반환 등) 여러 변형을 허용함.
 *
 * 허용 형태:
 *   {"translations": {"0": "..."}}   (표준: 래퍼 + 인덱스 객체)
 *   {"translations": ["...", ...]}    (래퍼 + 배열)
 *   {"0": "...", "1": "..."}           (래퍼 없는 인덱스 객체)
 *   ["...", ...]                        (래퍼 없는 배열)
 *
 * @param {*} parsed - JSON.parse 결과.
 * @returns {object|Array|null} 인덱스(`map[i]`)로 접근 가능한 맵, 없으면 null.
 */
function resolveTranslationMap(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== "object") return null;

  const t = parsed.translations;
  if (Array.isArray(t)) return t;
  if (t && typeof t === "object") return t;

  // 래퍼 없이 인덱스 키 객체를 직접 반환한 경우(모든 키가 숫자 문자열).
  const keys = Object.keys(parsed);
  if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) return parsed;

  return null;
}

/**
 * 응답 맨 앞의 완전한 JSON 객체 문자열을 추출함.
 *
 * 엄격한 JSON 파싱이 실패했을 때만 사용하는 제한적 폴백이다. 선행 공백 뒤 첫 문자가
 * `{`인 경우에만 탐색하며, 문자열 내부의 중괄호와 이스케이프된 따옴표는 구조로
 * 계산하지 않는다. 객체가 닫히기 전에 응답이 잘렸거나 완성된 객체를 찾지 못하면
 * `null`을 반환한다.
 *
 * @param {string} content - 모델이 반환한 원본 메시지 내용.
 * @returns {string|null} 첫 번째 완전한 최상위 JSON 객체 문자열 또는 null.
 */
function extractLeadingJsonObject(content) {
  const text = content.trimStart();
  if (!text.startsWith("{")) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index++) {
    const char = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) return text.slice(0, index + 1);
    }
  }

  return null;
}

/**
 * 지정 위치에서 시작하는 JSON 문자열 토큰 하나를 파싱함.
 *
 * 닫는 따옴표를 찾을 때 이스케이프 상태를 추적하고, 찾은 토큰은 `JSON.parse`로 다시
 * 검증하여 잘못된 이스케이프나 제어 문자가 든 문자열을 허용하지 않는다.
 *
 * @param {string} text - JSON 응답 원문.
 * @param {number} start - 여는 따옴표가 있어야 하는 시작 인덱스.
 * @returns {{value: string, end: number}|null} 디코딩된 값과 토큰 다음 인덱스 또는 null.
 */
function parseJsonStringAt(text, start) {
  if (text[start] !== '"') return null;

  let escaped = false;
  for (let index = start + 1; index < text.length; index++) {
    const char = text[index];
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === '"') {
      try {
        return { value: JSON.parse(text.slice(start, index + 1)), end: index + 1 };
      } catch {
        return null;
      }
    }
  }

  return null;
}

/**
 * JSON 문법에서 허용되는 공백을 건너뛴 다음 인덱스를 반환함.
 *
 * @param {string} text - JSON 응답 원문.
 * @param {number} start - 탐색 시작 인덱스.
 * @returns {number} 첫 비공백 문자의 인덱스 또는 문자열 길이.
 */
function skipJsonWhitespace(text, start) {
  let index = start;
  while (index < text.length && /[\t\n\r ]/.test(text[index])) index++;
  return index;
}

/**
 * 손상된 표준 응답에서 앞부분의 연속된 정상 번역 항목만 추출함.
 *
 * `{"translations":{"0":"...","1":"..."}}` 형태와 0부터 증가하는 키만
 * 허용한다. 각 키·값 문자열과 뒤따르는 쉼표를 모두 검증한 뒤에만 결과에 추가하므로,
 * 모델이 JSON 경계 따옴표를 값 안으로 잘못 이스케이프한 현재 항목은 절대 적용하지
 * 않는다. 전체 translations 객체가 정상적으로 닫힌 경우에는 다른 폴백이 판단하도록
 * `null`을 반환한다.
 *
 * @param {string} content - 모델이 반환한 원본 메시지 내용.
 * @returns {Record<string, string>|null} 하나 이상의 정상 선행 항목 또는 null.
 */
function extractValidTranslationPrefix(content) {
  const text = content.trimStart();
  const wrapper = text.match(/^\{\s*"translations"\s*:\s*\{/);
  if (!wrapper) return null;

  const translations = {};
  let expectedKey = 0;
  let index = wrapper[0].length;
  const partialResult = () => (expectedKey > 0 ? translations : null);

  while (index < text.length) {
    index = skipJsonWhitespace(text, index);
    if (text[index] === "}") return null;

    const key = parseJsonStringAt(text, index);
    if (!key || key.value !== String(expectedKey)) return partialResult();

    index = skipJsonWhitespace(text, key.end);
    if (text[index] !== ":") return partialResult();

    index = skipJsonWhitespace(text, index + 1);
    const value = parseJsonStringAt(text, index);
    if (!value) return partialResult();

    index = skipJsonWhitespace(text, value.end);
    const delimiter = text[index];
    if (delimiter !== "," && delimiter !== "}") return partialResult();

    translations[expectedKey] = value.value;
    expectedKey++;
    if (delimiter === "}") return null;
    index++;
  }

  return partialResult();
}

/**
 * 모델의 텍스트 출력을 번역 배열로 파싱함.
 *
 * 엄격한 JSON 파싱을 우선하고, 실패하면 완전한 선행 객체 또는 연속된 정상 번역
 * 항목만 제한적으로 복구한다. 누락되거나 빈 항목은 같은 인덱스의 원문으로 대체한다.
 *
 * @param {string} content - 모델이 반환한 텍스트 출력.
 * @param {string[]} segments - 입력 원문 세그먼트 배열.
 * @param {object} [options] - 진단 옵션.
 * @param {boolean} [options.debug] - 디버그 로그 활성 여부.
 * @param {string} [options.where] - 로그 위치 문자열.
 * @returns {string[]} 입력과 동일한 길이·순서의 번역 배열. 누락·빈 응답 인덱스는
 *   비열거 `missingIndices` 속성에 담김.
 * @throws {Error} 사용 가능한 번역 JSON을 찾지 못했을 때.
 */
export function parseTranslationResponse(content, segments, { debug = false, where = "translation" } = {}) {
  if (typeof content !== "string") {
    throw makeError("model response is not text", { code: "invalid_translation_json" });
  }
  // 응답 전체를 감싼 코드 블록만 제거한다. 번역 문자열 안의 백틱은 보존한다.
  const fenced = content.trim().match(/^```(?:json)?[\t ]*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenced) {
    content = fenced[1];
    logDebug(debug, where, "removed outer JSON code fence");
  }
  const segmentsLen = segments.length;
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (parseError) {
    // 일부 모델은 유효한 JSON 객체를 만든 뒤 닫는 중괄호나 설명을 덧붙이기도 함.
    // 문자열 내부 중괄호를 구분하는 스캐너로 선행 객체만 추출해 한 번 복구함.
    const candidate = extractLeadingJsonObject(content);
    let recovered = false;
    if (candidate) {
      try {
        parsed = JSON.parse(candidate);
        recovered = true;
        const ignoredChars = content.trimStart().length - candidate.length;
        logDebug(
          debug,
          where,
          `recovered leading JSON object; ignored ${ignoredChars} trailing characters`,
        );
      } catch {
        // 객체 내부까지 손상된 경우 아래의 항목 단위 폴백을 시도함.
      }
    }

    if (!recovered) {
      const translationPrefix = extractValidTranslationPrefix(content);
      if (translationPrefix) {
        parsed = { translations: translationPrefix };
        recovered = true;
        logDebug(
          debug,
          where,
          `recovered ${Object.keys(translationPrefix).length}/${segmentsLen} valid translation entries before malformed JSON`,
        );
      }
    }

    if (!recovered) {
      const snippet = content ? content.slice(0, 200) : "(empty content)";
      throw makeError(`failed to parse model response as JSON: ${snippet} (length=${content.length}; ${parseError.message})`, {
        retryable: !content,
        code: !content ? "no_usable_translations" : "invalid_translation_json",
      });
    }
  }

  const map = resolveTranslationMap(parsed);
  if (!map) {
    throw makeError(
      `response has no usable translations (top-level keys: ${Object.keys(parsed || {}).join(", ") || "none"})`,
      { retryable: true, code: "no_usable_translations" },
    );
  }

  const missingIndices = [];
  const result = new Array(segmentsLen);
  for (let i = 0; i < segmentsLen; i++) {
    const translation = map[i];
    if (typeof translation === "string" && translation.trim() !== "") {
      result[i] = translation;
    } else {
      result[i] = segments[i];
      missingIndices.push(i);
    }
  }

  Object.defineProperty(result, "missingIndices", {
    value: missingIndices,
    enumerable: false,
  });

  if (missingIndices.length > 0) {
    logDebug(
      debug,
      where,
      `filled ${missingIndices.length}/${segmentsLen} segments with original text (missing/empty translation)`,
    );
  }

  return result;
}

/**
 * 단일 시도로 번역 요청을 수행함(타임아웃 포함). 실패 시 makeError 로 재시도
 * 가능 여부를 표시하여 던짐.
 *
 * @param {object} ctx - 시도 컨텍스트.
 * @param {string} ctx.endpoint - 엔드포인트 URL.
 * @param {Record<string,string>} ctx.headers - 요청 헤더.
 * @param {string} ctx.bodyStr - 직렬화된 요청 본문.
 * @param {string} ctx.label - 프로바이더 이름.
 * @param {boolean} ctx.debug - 디버그 로그 여부.
 * @param {string} ctx.where - 로그 위치 문자열.
 * @param {string[]} ctx.segments - 입력 세그먼트 배열(누락분 원문 대체 및 정렬에 사용).
 * @param {number} ctx.timeoutMs - 요청 타임아웃(ms).
 * @returns {Promise<string[]>} 입력과 동일한 길이/순서의 번역 배열(누락분은 원문 유지).
 * @throws {Error} makeError 로 생성된, retryable 플래그가 부착된 오류.
 */
async function attemptTranslate({ endpoint, headers, bodyStr, label, debug, where, segments, timeoutMs }) {
  const segmentsLen = segments.length;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: bodyStr,
      signal: controller.signal,
    });
  } catch (err) {
    // AbortError = 타임아웃, 그 외 = 네트워크 오류.
    // 타임아웃(설정 시간 내 무응답)은 그 모델이 이 작업을 감당 못 하는 것으로 보고 재시도
    // 없이 즉시 실패시킴. 네트워크 오류는 일시적일 수 있어 재시도함.
    const timedOut = err.name === "AbortError";
    const message = timedOut
      ? `request timed out after ${timeoutMs}ms`
      : `network error: ${err.message}`;
    logDebug(debug, where, `${message} (elapsed ${Date.now() - startedAt}ms)`);
    throw makeError(message, { retryable: !timedOut, code: timedOut ? "timeout" : null });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const detail = await safeReadText(res);
    const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
    // 레이트리밋 진단을 위해 관련 헤더를 함께 로깅함(OpenRouter/OpenAI 공통).
    logDebug(debug, where, `HTTP ${res.status} in ${Date.now() - startedAt}ms`, {
      retryAfter: res.headers.get("retry-after"),
      rateLimitRemaining: res.headers.get("x-ratelimit-remaining"),
      body: detail.slice(0, 500),
    });

    // response_format(json_object) 미지원 400 은 상위 루프에서 필드를 빼고 재시도하도록
    // 별도 플래그로 표시함.
    if (res.status === 400 && /Unexpected item type in content/i.test(detail)) {
      const err = makeError(`${label} API error (${res.status}): ${detail.slice(0, 300)}`);
      err.contentArrayUnsupported = true;
      throw err;
    }

    if (isUnsupportedResponseFormat(res.status, detail)) {
      const err = makeError(`${label} API error (${res.status}): ${detail.slice(0, 300)}`, {
        retryable: false,
      });
      err.responseFormatUnsupported = true;
      throw err;
    }

    // 추론 값 미지원 400 은 상위 루프에서 지원되는 값으로 낮춰 재시도하도록 표시함.
    if (isUnsupportedReasoning(res.status, detail)) {
      const err = makeError(`${label} API error (${res.status}): ${detail.slice(0, 300)}`, {
        retryable: false,
      });
      err.reasoningUnsupported = true;
      err.supportedReasoning = parseSupportedReasoning(detail);
      throw err;
    }

    // 429(레이트리밋)와 5xx(서버 오류)만 일시적 오류로 재시도함.
    // 400/401/403 등은 영구 오류이므로 즉시 실패시킴.
    const retryable = res.status === 429 || res.status >= 500;
    throw makeError(`${label} API error (${res.status}): ${detail.slice(0, 300)}`, {
      retryable,
      retryAfterMs,
    });
  }

  const responseBody = await safeReadText(res);
  let data;
  try {
    data = JSON.parse(responseBody);
  } catch (err) {
    const contentType = res.headers.get("content-type") || "unknown";
    const isHtml = /^\s*(?:<!doctype\s+html|<html|<!--)/i.test(responseBody);
    const responseKind = isHtml ? "HTML instead of JSON" : "invalid JSON";
    const preview = responseBody.replace(/\s+/g, " ").trim().slice(0, 300) || "(empty body)";
    logDebug(debug, where, `HTTP ${res.status} returned ${responseKind}`, {
      contentType,
      parseError: err.message,
      body: responseBody.slice(0, 500),
    });
    throw makeError(
      `${label} API returned ${responseKind} (HTTP ${res.status}, content-type=${contentType}): ${preview}`,
      { retryable: false },
    );
  }
  const choice = data?.choices?.[0];
  const providerError = data?.error ?? choice?.error;
  if (providerError || choice?.finish_reason === "error") {
    throw makeError(`${label} API error (${providerError?.code ?? "unknown"}): ${providerError?.message ?? "generation failed"}`);
  }
  const content = choice?.message?.content ?? "";
  // OpenRouter 는 라우팅한 상위 모델/공급자를 응답에 담을 수 있어 진단에 유용함.
  // cachedTokens 는 프롬프트 캐싱이 실제로 히트했는지 확인용(입력 토큰 중 캐시에서 읽은 수).
  // 값이 0/undefined 면 미히트(시스템 프롬프트가 최소 캐시 토큰 미만이거나 첫 요청 등).
  logDebug(debug, where, `HTTP 200 in ${Date.now() - startedAt}ms, content length=${content.length}`, {
    routedModel: data?.model,
    provider: data?.provider,
    finishReason: choice?.finish_reason,
    nativeFinishReason: choice?.native_finish_reason,
    completionTokens: data?.usage?.completion_tokens,
    promptTokens: data?.usage?.prompt_tokens,
    cachedTokens: data?.usage?.prompt_tokens_details?.cached_tokens,
  });

  return attachUsage(parseTranslationResponse(content, segments, { debug, where }), data?.usage);
}

/**
 * OpenAI 호환 Chat Completions 엔드포인트에 대한 translateSegments 함수를 생성함.
 *
 * @param {object} config - 프로바이더별 설정.
 * @param {string} config.endpoint - Chat Completions 엔드포인트 전체 URL.
 * @param {string} config.label - 오류 메시지에 표기할 프로바이더 이름(예: "OpenAI").
 * @param {Record<string, string>} [config.extraHeaders] - 프로바이더 고유 추가 헤더.
 * @param {string} [config.tokenParam] - 출력 토큰 상한 파라미터 이름. 기본값은
 *   `max_completion_tokens`(OpenAI GPT-5 계열 및 OpenRouter 모두 지원하는 현행 이름).
 *   구형 `max_tokens`만 받는 프로바이더를 추가할 때만 재정의함.
 * @param {((effort: string) => object)|null} [config.reasoningParam] - 추론 강도를
 *   요청 본문 필드로 변환하는 함수. 프로바이더마다 형식이 달라 주입식으로 받음
 *   (OpenAI: `{reasoning_effort}`, OpenRouter: `{reasoning:{effort,exclude}}`).
 *   null 이면 추론 제어 파라미터를 보내지 않음.
 * @param {string[]} [config.reasoningFallbacks] - 추론 값이 거부되고 오류에 지원 목록이 없을 때
 *   순서대로 시도할 값. 모두 거부되거나 미지정이면 추론 파라미터를 생략함.
 * @param {Record<string, *>|((context: {useResponseFormat: boolean, effort: string|null, providerSlug: string}) => Record<string, *>)} [config.extraBody]
 *   프로바이더별 요청 본문 추가 필드 또는 생성 함수. 공통 필드는 덮어쓸 수 없음.
 * @param {boolean} [config.cacheSystemPrompt] - 시스템 프롬프트에 명시적 프롬프트 캐싱
 *   브레이크포인트(`cache_control`)를 붙일지 여부. OpenRouter 처럼 블록 단위 캐시 마커를
 *   프로바이더별 형식으로 자동 변환하고 미지원 모델에서는 무시하는 경우에만 켬. OpenAI
 *   직접 호출은 자동(암묵적) 캐싱이라 켤 필요가 없음. 기본값 false.
 * @param {boolean} [config.supportsResponseFormat] - `response_format={type:"json_object"}`
 *   전송 여부. false 면 처음부터 생략함(json_object 를 거부하거나 별도 스키마를 요구하는
 *   프로바이더 대비). 기본값 true.
 * @returns {(params: {apiKey: string, model: string, segments: string[], targetLang?: string, tone?: string, glossary?: string, reasoningEffort?: string, debug?: boolean}) => Promise<string[]>}
 *   입력과 동일한 길이/순서의 번역 배열을 반환하는 translateSegments 함수.
 */
export function createTranslator({
  endpoint,
  label,
  extraHeaders = {},
  tokenParam = "max_completion_tokens",
  reasoningParam = null,
  reasoningFallbacks = [],
  extraBody = null,
  cacheSystemPrompt = false,
  supportsResponseFormat = true,
}) {
  /**
   * 텍스트 세그먼트 배열을 대상 언어로 번역함.
   *
   * @param {object} params - 번역 요청 파라미터.
   * @param {string} params.apiKey - API 키 (Bearer 토큰). 비어 있으면 인증 헤더를 생략함.
   * @param {string} params.model - 사용할 모델 이름.
   * @param {string[]} params.segments - 번역할 원문 문자열 배열.
   * @param {string} [params.targetLang] - 대상 언어 코드. 미지정 시 한국어.
   * @param {string} [params.tone] - 번역 말투 키("banmal"|"jondaenmal"|"casual"). 미지정 시 기본 반말.
   * @param {string} [params.glossary] - 고정 용어집 원문(줄 단위 `원어=번역어` 매핑).
   * @param {boolean} [params.debug] - 디버그 로그 출력 여부.
   * @returns {Promise<string[]>} 입력과 동일한 길이/순서의 번역 배열.
   * @throws {Error} API 응답이 실패하거나(HTTP 오류) 응답 형식이 올바르지 않을 때.
   *   오류 메시지에는 진단을 위해 상태 코드/응답 원문 일부를 포함함.
   */
  return async function translateSegments({
    apiKey,
    model,
    providerSlug,
    segments,
    targetLang,
    tone,
    glossary,
    reasoningEffort,
    timeoutMs,
    debug,
  }) {
    const where = `${label}/translateSegments`;
    const totalChars = segments.reduce((n, s) => n + s.length, 0);
    const requestTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;

    // 프롬프트/헤더/본문은 재시도 간 동일하므로 루프 밖에서 한 번만 구성함.
    const headers = {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...extraHeaders,
    };
    // 배치 크기에 비례해 출력 토큰 상한을 산정함(추론 토큰 포함 함정 대비 여유분 포함).
    // GPT-5 계열은 max_tokens 를 거부하고 max_completion_tokens 를 요구하며,
    // OpenRouter 도 이 이름을 지원하므로 프로바이더 공통으로 tokenParam 을 사용함.
    const maxTokens = computeMaxTokens(totalChars);
    // 세그먼트를 인덱스 키 객체로 전송(배열 대신). 응답도 같은 키로 받아 정렬을 보존함.
    const segmentsObj = {};
    segments.forEach((seg, i) => {
      segmentsObj[i] = seg;
    });
    // 시스템 프롬프트는 재시도 간 동일하므로 한 번만 구성함.
    const systemPrompt = buildSystemPrompt({ targetLang, tone, glossary });
    // 명시적 프롬프트 캐싱을 지원하는 프로바이더(OpenRouter 경유 Anthropic/Gemini/Qwen 등)는
    // 시스템 프롬프트를 content 배열의 cache_control 브레이크포인트로 표시해 캐싱을 활성화함.
    // 배열 형식을 거부한 모델·실행 제공자는 캐시 마커 없이 문자열로 전송함.
    // OpenAI 직접 호출은 자동(암묵적) 캐싱이라 문자열로 전송함.
    const contentKey = `${endpoint}|${model}|${providerSlug?.trim().toLowerCase() || ""}`;
    let systemContent = cacheSystemPrompt && !STRING_CONTENT_MODELS.has(contentKey)
      ? [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }]
      : systemPrompt;
    // 요청 본문을 구성함.
    // - useResponseFormat=false 이면 response_format 을 생략함(json_object 미지원 모델 대비).
    //   프롬프트가 이미 JSON 을 강하게 지시하므로 강제 필드가 없어도 대개 유효한 JSON 을 반환함.
    // - effort=null 이면 추론 제어 파라미터를 보내지 않음(모델 기본값). 번역은 추론이
    //   거의 불필요하므로 보통 none/minimal 을 씀.
    const buildBody = (useResponseFormat, effort) => {
      const reasoningExtra =
        effort && typeof reasoningParam === "function" ? reasoningParam(effort) : null;
      const providerExtra =
        typeof extraBody === "function"
          ? extraBody({ useResponseFormat, effort, providerSlug })
          : extraBody;
      return JSON.stringify({
        ...(providerExtra || {}),
        model,
        messages: [
          { role: "system", content: systemContent },
          { role: "user", content: JSON.stringify({ segments: segmentsObj }) },
        ],
        ...(useResponseFormat ? { response_format: { type: "json_object" } } : {}),
        [tokenParam]: maxTokens,
        ...(reasoningExtra || {}),
      });
    };

    const modelKey = `${endpoint}|${model}`;
    // 프로바이더가 json_object 를 지원하지 않거나, 이미 미지원으로 확인된 모델이면
    // 처음부터 필드를 생략함.
    let useResponseFormat = supportsResponseFormat && !NO_JSON_OBJECT_MODELS.has(modelKey);
    // 요청 추론 값. "default"/미지정이면 null. 이미 폴백이 확인된 모델이면 그 값을 씀.
    let currentEffort =
      reasoningEffort && reasoningEffort !== "default" ? reasoningEffort : null;
    if (REASONING_EFFORT_OVERRIDE.has(modelKey)) {
      currentEffort = REASONING_EFFORT_OVERRIDE.get(modelKey);
    }
    let reasoningFallbackDone = false;

    let lastError = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) {
        const delay = retryDelayMs(attempt, lastError?.retryAfterMs);
        logDebug(
          debug,
          where,
          `retry ${attempt}/${MAX_RETRIES} in ${delay}ms (previous: ${lastError?.message})`,
        );
        if (debug && lastError?.code === "no_usable_translations") {
          console.warn(
            `[ai_translator ${new Date().toISOString()}] [${where}] ` +
            `no usable translations; retrying batch once in ${delay}ms`,
          );
        }
        await sleep(delay);
      }

      logDebug(
        debug,
        where,
        `request -> model=${model}, segments=${segments.length}, chars=${totalChars}, ${tokenParam}=${maxTokens}, reasoning=${currentEffort || "none-sent"}, response_format=${useResponseFormat ? "json_object" : "none"}, timeout=${requestTimeoutMs}ms, attempt=${attempt + 1}/${MAX_RETRIES + 1}`,
      );

      try {
        return await attemptTranslate({
          endpoint,
          headers,
          bodyStr: buildBody(useResponseFormat, currentEffort),
          label,
          debug,
          where,
          segments,
          timeoutMs: requestTimeoutMs,
        });
      } catch (err) {
        lastError = err;

        // content 배열 미지원 400은 문자열로 한 번 재시도하고 해당 조합을 기억함.
        if (err.contentArrayUnsupported && Array.isArray(systemContent)) {
          systemContent = systemPrompt;
          STRING_CONTENT_MODELS.add(contentKey);
          logDebug(debug, where, "provider rejected content array; retrying with plain text");
          attempt--;
          continue;
        }

        // response_format=json_object 미지원(400) → 해당 필드를 빼고 재시도함.
        // 이 폴백은 정상 재시도 횟수를 소진하지 않으며, 모델을 캐시해 이후 배치는
        // 처음부터 필드를 생략하도록 함.
        if (err.responseFormatUnsupported && useResponseFormat) {
          useResponseFormat = false;
          NO_JSON_OBJECT_MODELS.add(modelKey);
          logDebug(
            debug,
            where,
            "provider rejected response_format=json_object; retrying without it",
          );
          attempt--; // 폴백은 재시도 횟수에서 제외
          continue;
        }

        // 추론 값 미지원(400) → 지원 목록에서 가장 낮은 값으로 낮춰(또는 생략) 재시도함.
        // 마찬가지로 재시도 횟수를 소진하지 않고, 확인된 값을 모델별로 캐시함.
        if (err.reasoningUnsupported && !reasoningFallbackDone) {
          const useFallbacks = !err.supportedReasoning.length && reasoningFallbacks.length > 0;
          const next = useFallbacks
            ? reasoningFallbacks[reasoningFallbacks.indexOf(currentEffort) + 1] ?? null
            : pickFallbackEffort(err.supportedReasoning, currentEffort);
          reasoningFallbackDone = !useFallbacks || next === null;
          logDebug(
            debug,
            where,
            `provider rejected reasoning='${currentEffort}'; falling back to '${next || "none-sent"}'`,
          );
          currentEffort = next;
          REASONING_EFFORT_OVERRIDE.set(modelKey, next);
          attempt--; // 폴백은 재시도 횟수에서 제외
          continue;
        }

        // 재시도 소진 시 오류 코드를 보존해 호출자가 배치 실패와 세션 중단을 구분함.
        const retryLimit = err.code === "no_usable_translations" ? 1 : MAX_RETRIES;
        if (!err.retryable || attempt >= retryLimit) {
          throw makeError(err.message, { code: err.code });
        }
      }
    }

    // 루프 구조상 도달하지 않지만, 방어적으로 마지막 오류를 던짐.
    throw new Error(lastError?.message || "translation failed");
  };
}
