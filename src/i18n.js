// 서비스 워커와 프로바이더 모듈이 사용하는 UI 문구 조회 함수
// 문구는 _locales/<언어>/messages.json 에 있으며 브라우저 언어에 맞춰 선택됨.

/**
 * 브라우저 언어에 맞는 UI 문구를 반환함.
 *
 * @param {string} key - messages.json 의 문구 키.
 * @param {...*} subs - 문구의 $1, $2 자리에 넣을 값.
 * @returns {string} 표시할 문구.
 */
export function t(key, ...subs) {
  return chrome.i18n.getMessage(key, subs.map(String));
}
