// chrome.i18n 모의 객체. 실제 _locales 문구를 읽어 $1 형태의 치환까지 처리함.
import { readFileSync } from "node:fs";

export const readMessages = (locale) =>
  JSON.parse(readFileSync(new URL(`../_locales/${locale}/messages.json`, import.meta.url), "utf8"));

export function createI18n(locale = "ko") {
  const messages = readMessages(locale);
  return {
    getUILanguage: () => locale,
    getMessage: (key, subs = []) =>
      (messages[key]?.message ?? "").replace(/\$(\d)/g, (_, index) => subs[index - 1] ?? ""),
  };
}
