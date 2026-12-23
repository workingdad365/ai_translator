import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { TARGET_LANGUAGES } from "../src/providers/openai-compatible.js";
import { readMessages } from "./i18n-mock.js";

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
const ko = readMessages("ko");
const en = readMessages("en");
const placeholders = ({ message }) => [...new Set(message.match(/\$\d/g))].sort();

test("UI 언어별 문구는 키와 치환 위치가 같고 비어 있지 않다", () => {
  assert.deepEqual(Object.keys(en), Object.keys(ko));
  for (const key of Object.keys(ko)) {
    assert.ok(ko[key].message && en[key].message, key);
    assert.deepEqual(placeholders(en[key]), placeholders(ko[key]), key);
    assert.doesNotMatch(en[key].message, /[가-힣]/, key);
  }
});

test("코드와 화면에서 참조하는 문구 키가 모두 있고 쓰이지 않는 키가 없다", async () => {
  const files = [
    "manifest.json", "popup.html", "popup.js", "src/background.js", "src/content.js",
    "src/providers/claude.js", "src/providers/gateway.js",
  ];
  const sources = await Promise.all(files.map(read));
  const used = new Set();
  for (const source of sources) {
    for (const pattern of [/\bt\("(\w+)"/g, /data-i18n(?:-\w+)?="(\w+)/g, /__MSG_(\w+)__/g]) {
      for (const [, key] of source.matchAll(pattern)) used.add(key);
    }
  }
  for (const key of used) assert.ok(ko[key], `없는 키: ${key}`);
  const all = sources.join("\n");
  for (const key of Object.keys(ko)) {
    assert.ok(used.has(key) || all.includes(`"${key}"`), `쓰이지 않는 키: ${key}`);
  }
  // 콘텐츠 스크립트는 시작할 때 읽어 둔 문구만 표시할 수 있음.
  const content = sources[files.indexOf("src/content.js")];
  const [preloaded] = content.match(/Object\.fromEntries\(\[[\s\S]*?\]\.map/);
  for (const [, key] of content.matchAll(/"((?:toast|button)[A-Z]\w+|translatePage|stopTranslation)"/g)) {
    assert.ok(preloaded.includes(`"${key}"`), `미리 읽지 않은 키: ${key}`);
  }
});

test("확장 이름과 설명은 웹스토어 길이 제한을 지킨다", () => {
  for (const messages of [ko, en]) {
    assert.equal(messages.extName.message, "AI WebPage Translator");
    assert.ok(messages.extDescription.message.length <= 132);
  }
});

test("팝업의 대상 언어 선택지는 프롬프트가 지원하는 언어와 같다", async () => {
  const [select] = (await read("popup.html")).match(/<select id="target-lang">[\s\S]*?<\/select>/);
  const values = [...select.matchAll(/value="([^"]+)"/g)].map(([, value]) => value);
  assert.deepEqual(values, Object.keys(TARGET_LANGUAGES));
});
