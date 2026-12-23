// LLM Gateway 프로바이더
// LiteLLM 등 OpenAI 호환 Chat Completions API 를 제공하는 게이트웨이를 호출함.
// 게이트웨이 주소는 사용자가 입력하며, 공통 팩토리에 요청 시점의 엔드포인트를 전달함.

import { createTranslator } from "./openai-compatible.js";
import { t } from "../i18n.js";

/**
 * 사용자가 지정한 게이트웨이로 세그먼트 배열을 대상 언어로 번역함.
 * 추론 강도는 저장된 설정과 무관하게 가장 낮은 값부터 시도함.
 *
 * @param {object} params - 공통 번역 요청 파라미터(openai-compatible.js 참고).
 * @param {string} params.baseUrl - 정규화된 API 기본 주소(예: "https://litellm.example.com/v1").
 * @returns {Promise<string[]>} 입력과 동일한 길이/순서의 번역 배열.
 */
export async function translateSegments({ baseUrl, ...params }) {
  const translate = createTranslator({
    endpoint: `${baseUrl}/chat/completions`,
    label: "LLM Gateway",
    reasoningParam: (effort) => ({ reasoning_effort: effort }),
    reasoningFallbacks: ["minimal", "low"],
  });
  try {
    return await translate({ ...params, reasoningEffort: "none" });
  } catch (err) {
    // API 키는 선택 입력이므로 서버가 인증을 요구할 때 입력을 안내함.
    if (!params.apiKey && err.message.startsWith("LLM Gateway API error (401)")) {
      err.message = t("errorGatewayNeedsKey");
    }
    throw err;
  }
}
