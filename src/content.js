// 콘텐츠 스크립트
// 팝업의 "번역 시작" 신호를 받아 현재 페이지의 텍스트를 설정한 언어로 치환함.
// - 번역 단위는 "leaf 블록 요소"(p, li, h1~h6 등 블록 자식이 없는 블록)이며,
//   해당 요소의 innerHTML 을 번역함. SVG/수식/코드 블록 같은 제외 하위 트리는
//   플레이스홀더로 축약했다가 응답 적용 시 원본 DOM 으로 복원함. 문장 중간에
//   <a>/<em> 같은 인라인 태그가 섞여도 블록 단위 문맥으로 번역함.
// - 뷰포트에 들어오는 블록을 배치 단위로 병렬 번역함(IntersectionObserver).
// - 스크롤로 새 영역이 나타나거나 DOM 이 동적으로 추가되면 자동으로 이어서 번역함.
// 동일 페이지에 스크립트가 중복 주입되어도 한 번만 초기화되도록 IIFE + 전역 플래그로 보호함.

(() => {
  if (window.__aiTranslatorLoaded) return;
  window.__aiTranslatorLoaded = true;

  // UI 문구. 확장이 업데이트되어 연결이 끊기면 chrome.i18n 을 호출할 수 없으므로
  // 시작할 때 모두 읽어 두고, 치환 위치는 {1} 형태로 남겨 표시할 때 값을 넣음.
  const MESSAGES = Object.fromEntries([
    "toastStart", "toastProgress", "toastPartial", "toastSkipped", "toastNothing", "toastDone",
    "toastError", "toastUnknownError", "toastNoText", "toastAlreadyTranslated", "toastStopped",
    "toastDisconnected", "toastClose", "translatePage", "stopTranslation",
    "buttonTranslate", "buttonStop", "buttonError", "buttonErrorHint", "buttonDragHint",
  ].map((key) => [key, chrome.i18n.getMessage(key, ["{1}", "{2}", "{3}"])]));

  function t(key, ...subs) {
    return MESSAGES[key].replace(/\{(\d)\}/g, (_, index) => subs[index - 1]);
  }

  // 번역 대상에서 제외할 태그. 이 태그 자체 또는 그 내부 텍스트는 번역하지 않음.
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "CODE", "PRE",
    "KBD", "SAMP", "SVG", "MATH", "INPUT", "SELECT", "OPTION",
    "FACEPLATE-SCREEN-READER-CONTENT",
  ]);
  const PROTECTED_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "PRE", "SVG", "MATH",
    "INPUT", "SELECT", "OPTION",
  ]);
  const PROTECTED_SELECTOR = [...PROTECTED_TAGS].map((tag) => tag.toLowerCase()).join(",");
  const IS_REDDIT = /(^|\.)reddit\.com$/i.test(location.hostname);
  const IS_YOUTUBE = /(^|\.)youtube\.com$/i.test(location.hostname);
  const IS_BLURAY_FORUM = location.hostname === "forum.blu-ray.com";
  const replyFragments = new WeakSet();
  const REDDIT_AD_SELECTOR = 'advertise-button, [data-part="advertise"]';
  const PROTECTED_ATTR = "data-ai-translator-protected";
  const OVERLAY_ATTR = "data-ai-translator-overlay";
  const OVERLAY_STYLE_ATTR = "data-ai-translator-overlay-style";
  const OVERLAY_SHADOW_ATTR = "data-ai-translator-overlay-shadow";
  // 번역기가 직접 붙인 closed shadow root. closed 이므로 페이지 스크립트와
  // 블록 스캐너(el.shadowRoot) 양쪽 모두에 노출되지 않음.
  const shadowOverlays = new WeakMap();
  const SEMANTIC_BLOCK_TAGS = new Set([
    "P", "LI", "H1", "H2", "H3", "H4", "H5", "H6",
    "BLOCKQUOTE", "DT", "DD", "FIGCAPTION",
  ]);
  let protectedBlockSequence = 0;

  /**
   * 실제 CSS 배치를 보고 인라인 요소인지 판별함.
   * Reddit 등의 커스텀 요소도 display:inline이면 문장 일부로 취급하고,
   * span 등 기본 인라인 태그도 display:block/flex/grid이면 독립 블록으로 취급함.
   *
   * @param {Element} el - 검사할 요소.
   * @returns {boolean} 문장 안에서 부모 블록과 함께 번역할 인라인 요소이면 true.
   */
  function isInlineElement(el) {
    // 제목의 커스텀 요소를 유지하고 댓글 본문을 숨겨진 배지와 분리함.
    if (IS_YOUTUBE && el.matches(
      "h1 > yt-formatted-string, yt-attributed-string#content-text, yt-formatted-string#content-text",
    )) return false;
    // Reddit처럼 레이아웃 목적으로 p를 display:inline으로 바꾸는 페이지에서도
    // 의미상 독립된 문단은 상위 컨테이너에 합쳐지지 않도록 블록 경계를 유지함.
    if (SEMANTIC_BLOCK_TAGS.has(el.tagName) || replyFragments.has(el)) return false;
    const display = getComputedStyle(el).display;
    return (
      display === "contents" ||
      display.startsWith("inline") ||
      display.startsWith("ruby")
    );
  }

  // 모델 응답 HTML 을 삽입하기 전에 제거할 위험 태그. 프롬프트가 새 태그 추가를
  // 금지하지만, 방어적으로 스크립트성/외부 로드성 요소를 걷어냄(XSS 방지).
  const DANGEROUS_TAGS = "script,style,iframe,object,embed,link,meta,base,form";

  // 한 번의 API 호출에 담을 최대 세그먼트(블록) 수 / 최대 문자 수(둘 다 설정으로 조정 가능).
  // 배치는 두 상한 중 먼저 도달하는 쪽에서 끊김. 문자 수는 블록 innerHTML 길이 기준.
  // 느린 모델은 배치를 작게 하면 배치당 응답이 빨라져 타임아웃 위험이 줄어듦.
  const DEFAULT_BATCH_SIZE = 10;
  const DEFAULT_MAX_CHARS = 1000;
  let maxSegmentsPerBatch = DEFAULT_BATCH_SIZE;
  let maxCharsPerBatch = DEFAULT_MAX_CHARS;
  // 단일 블록의 최대 문자 수(문자 수 캡 설정의 최댓값과 동일). 블록은 분할할 수 없어
  // 초과 시 원문을 유지함. 인라인 래퍼 안쪽의 하위 블록은 별도로 수집되어 번역됨.
  const MAX_BLOCK_CHARS = 20000;

  // 세션에서 동시에 진행할 배치(=API 왕복) 수 상한.
  // 배치 간에는 데이터 의존성이 없으므로(블록별 독립 치환), 상한만큼 요청을 동시에
  // 띄워 총 소요 시간을 "왕복 지연의 누적"이 아닌 "가장 느린 왕복"에 가깝게 줄임.
  // 너무 크게 잡으면 레이트리밋(429)을 유발하므로 프로바이더 백오프와 함께 상한을 둠.
  const DEFAULT_CONCURRENCY = 5;
  let maxConcurrentBatches = DEFAULT_CONCURRENCY;

  const FLUSH_DELAY_MS = 50;

  // 변경 영역 검사 및 재적용 대기 시간(ms).
  const DEBOUNCE_MS = 250;

  // 번역 시작 후 "대상 0건" 안내를 띄우기 전 늦은 렌더를 기다리는 시간(ms).
  const EMPTY_CHECK_DELAY_MS = 2000;

  const translatedBlocks = new WeakSet(); // 번역 완료된 블록 요소
  const appliedBlockStates = new WeakMap(); // 적용 HTML과 재렌더 복구 상태
  const overlayTranslationCache = new Map(); // Reddit 소유 DOM 재생성 시 재사용할 {text, html}
  const failedBlocks = new Set(); // 다음 완료 안내에 반영할 미적용 블록
  let skippedSources = new WeakMap();
  let skippedCount = 0;
  let queuedBlocks = new WeakSet(); // 큐에 이미 담긴 블록 요소(중복 방지)
  let observedEls = new WeakSet(); // IntersectionObserver 로 관찰 중인 블록(세션 중지 시 교체)
  let mutationRoots = new WeakSet(); // MutationObserver 로 감시 중인 문서/ShadowRoot

  const pendingBlocks = new Set(); // 뷰포트 진입 후 번역 대기 중인 블록 요소

  let active = false; // 번역 세션 활성 여부
  let session = 0;
  const jobs = [];
  const sharedBlocks = new Map();
  const translationCache = new Map();
  const CACHE_LIMIT = 500;
  let startedAtMs = 0;
  let firstAppliedMs = null;
  // 병렬 배치의 진행 상황 집계용 상태. 여러 배치가 동시에 진행되므로 개별 배치가
  // 각자 토스트를 덮어쓰지 않고, "진행 중 요청 수 / 완료 블록 수"를 하나로 갱신함.
  let inFlightBatches = 0; // 현재 진행 중인 번역 요청(배치) 수
  let pendingReapplies = 0; // 페이지 재렌더 후 번역문 재적용 대기 수
  let translatedBlockCount = 0; // 현재 세션에서 완료된 블록 수(표시용)
  let translatedOnPage = false; // 이전 세션에서 이 페이지에 번역을 적용했는지 여부
  let foundBlockCount = 0; // 현재 세션에서 번역 대상으로 판정한 블록 수(0건 안내용)
  let emptyCheckTimer = null; // 번역 대상 0건 안내 확인 타이머
  let io = null; // IntersectionObserver
  let mo = null; // MutationObserver
  let scanTimer = null;
  const dirtyRoots = new Set();
  const dirtyBlocks = new Set();
  let flushTimer = null;

  /**
   * 배치 크기 후보값을 검증해 유효하면 적용함(1~100 범위의 정수).
   *
   * @param {*} value - 저장소에서 읽은 batchSize 값.
   */
  function applyBatchSize(value) {
    const n = Number(value);
    if (Number.isInteger(n) && n >= 1 && n <= 100) maxSegmentsPerBatch = n;
  }

  /**
   * 문자 수 캡 후보값을 검증해 유효하면 적용함(500~20000 범위의 정수).
   *
   * @param {*} value - 저장소에서 읽은 maxChars 값.
   */
  function applyMaxChars(value) {
    const n = Number(value);
    if (Number.isInteger(n) && n >= 500 && n <= 20000) maxCharsPerBatch = n;
  }

  /**
   * 동시 실행 배치 수 후보값을 검증해 유효하면 적용함(1~10 범위의 정수).
   *
   * @param {*} value - 저장소에서 읽은 concurrency 값.
   */
  function applyConcurrency(value) {
    const n = Number(value);
    if (Number.isInteger(n) && n >= 1 && n <= 10) maxConcurrentBatches = n;
  }

  // 디버그 로그 / 진행 토스트 / 플로팅 버튼 / 배치 크기 / 문자 수 캡. 저장소에서 읽고,
  // 팝업에서 변경되면 실시간 반영함.
  let debug = false;
  let showProgressToast = true;
  let floatingButtonEnabled = false;
  let siteTranslated = false; // 이 사이트에서 번역을 실행한 적이 있는지 여부
  chrome.storage.local.get(
    [
      "debug", "showProgressToast", "showFloatingButton", "floatingButtonPosition", "translatedSites",
      "batchSize", "maxChars", "concurrency",
    ],
  ).then(
    ({
      debug: d, showProgressToast: showToast, showFloatingButton, floatingButtonPosition: position,
      translatedSites, batchSize, maxChars, concurrency,
    }) => {
      debug = Boolean(d);
      showProgressToast = showToast !== false;
      applyBatchSize(batchSize);
      applyMaxChars(maxChars);
      applyConcurrency(concurrency);
      applyFloatingButtonPosition(position);
      floatingButtonEnabled = showFloatingButton !== false;
      applyTranslatedSites(translatedSites);
    },
  );
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.debug) debug = Boolean(changes.debug.newValue);
    if (changes.showProgressToast) {
      showProgressToast = changes.showProgressToast.newValue !== false;
      if (!showProgressToast && toastEl) {
        toastEl.style.opacity = "0";
        if (toastTimer) clearTimeout(toastTimer);
      }
    }
    if (changes.floatingButtonPosition) {
      applyFloatingButtonPosition(changes.floatingButtonPosition.newValue);
    }
    if (changes.showFloatingButton) {
      floatingButtonEnabled = changes.showFloatingButton.newValue !== false;
      updateFloatingButtonVisibility();
    }
    if (changes.translatedSites) {
      applyTranslatedSites(changes.translatedSites.newValue, changes.translatedSites.oldValue);
    }
    if (changes.batchSize) applyBatchSize(changes.batchSize.newValue);
    if (changes.maxChars) applyMaxChars(changes.maxChars.newValue);
    if (changes.concurrency) {
      applyConcurrency(changes.concurrency.newValue);
      drainJobs();
    }
    if (["provider", "credentials", "targetLang", "tone", "glossaries", "glossary", "reasoningEffort", "apiKey", "model"]
      .some((key) => changes[key])) clearCaches();
  });

  /**
   * 디버그 로그를 출력함(debug 가 켜져 있을 때만).
   *
   * @param {string} location - 로그 위치.
   * @param {string} message - 로그 메시지(영문).
   * @param {*} [data] - 부가 데이터(선택).
   */
  function log(location, message, data) {
    if (!debug) return;
    const line = `[ai_translator ${new Date().toISOString()}] [${location}] ${message}`;
    if (data !== undefined) console.debug(line, data);
    else console.debug(line);
  }

  /**
   * 오류 로그를 출력함(debug 가 켜져 있을 때만). debug 가 꺼져 있으면 무시함.
   *
   * @param {string} location - 로그 위치.
   * @param {string} message - 오류 메시지(영문).
   * @param {*} [data] - 진단용 부가 데이터(원문/응답 등, 선택).
   */
  function logError(location, message, data) {
    if (!debug) return;
    const line = `[ai_translator ${new Date().toISOString()}] [${location}] ${message}`;
    if (data !== undefined) console.error(line, data);
    else console.error(line);
  }

  /**
   * 텍스트 노드에서 조상을 거슬러 올라가 첫 "블록 조상" 요소를 찾음.
   * 인라인 태그(INLINE_TAGS)는 통과하므로, 인라인 요소로 쪼개진 텍스트 노드들이
   * 같은 블록 요소로 수렴함.
   *
   * @param {Element} el - 텍스트를 포함한 요소.
   * @returns {Element|null} 블록 조상 요소. 없으면 null.
   */
  function blockContainer(el) {
    if (!el) return null;
    while (el.parentElement && el !== document.body && isInlineElement(el)) {
      el = el.parentElement;
    }
    return el;
  }

  /**
   * 요소가 "leaf 블록"인지 판별함. 즉, 자식 요소 중 블록 레벨 요소가 없고
   * 인라인 요소만 포함하는 블록. leaf 블록만 innerHTML 을 통째로 번역함.
   * (블록 자식을 가진 컨테이너는 그 자식 블록들이 각자 번역 단위가 되도록 건너뜀.)
   *
   * @param {Element} el - 검사할 요소.
   * @returns {boolean} leaf 블록이면 true.
   */
  function isLeafBlock(el) {
    for (const child of el.children) {
      if (!isInlineElement(child)) return false;
    }
    return true;
  }

  // closest가 Shadow DOM 경계를 넘지 않으므로 호스트의 상위 요소도 확인함.
  function insideRedditAd(el) {
    if (!IS_REDDIT) return false;
    for (let node = el; node; node = node.getRootNode().host) {
      if (node.closest(REDDIT_AD_SELECTOR)) return true;
    }
    return false;
  }

  // 인라인 광고 버튼을 통째로 감싸는 블록도 전송 대상에서 제외함.
  function isRedditAdBlock(el) {
    return IS_REDDIT &&
      (insideRedditAd(el) || Boolean(el.querySelector(REDDIT_AD_SELECTOR)));
  }

  /** Reddit이 실시간으로 갱신하는 좋아요·댓글 카운터 블록인지 판별함. */
  function isRedditLiveCounterBlock(el) {
    if (!IS_REDDIT) return false;
    return el.matches("faceplate-number") || Boolean(el.querySelector("faceplate-number"));
  }

  /**
   * 사이트가 지정한 번역 거부(`translate="no"`) 영역에 속하는지 판별함.
   *
   * 문서 루트(`<html>`/`<body>`)에 걸린 전역 거부는 자동 번역기를 막으려는 표시이므로,
   * 사용자가 명시적으로 번역을 실행한 이 확장에서는 무시함(예: hedra.com 은 `<html
   * translate="no">` 라 전역 거부를 존중하면 페이지 전체가 번역 대상에서 빠짐).
   * 문서 안쪽 특정 영역에 붙은 거부는 그대로 존중함.
   *
   * @param {Element} el - 검사할 요소.
   * @returns {boolean} 존중해야 할 번역 거부 영역이면 true.
   */
  function isTranslateOptOut(el) {
    const marked = el.closest("[translate=no]");
    if (!marked) return false;
    return marked !== document.documentElement && marked !== document.body;
  }

  /**
   * 블록 요소가 번역 대상인지 판별함.
   *
   * @param {Element} el - 검사할 블록 요소.
   * @returns {boolean} 번역 대상이면 true.
   */
  function isTranslatableBlock(el) {
    if (!el || translatedBlocks.has(el) || queuedBlocks.has(el)) return false;
    if (SKIP_TAGS.has(el.tagName)) return false;
    if (el.isContentEditable) return false;
    if (isTranslateOptOut(el)) return false;
    if (isRedditLiveCounterBlock(el) || isRedditAdBlock(el)) return false;
    if (!isLeafBlock(el)) return false; // 블록 자식을 가진 컨테이너는 제외
    const text = el.textContent;
    if (!text || !/\p{L}/u.test(text)) return false; // 문자가 없는 블록 제외
    return true;
  }

  /**
   * 문서 또는 open Shadow DOM을 MutationObserver 감시 대상으로 등록함.
   *
   * @param {Document|ShadowRoot} root - 동적 변경을 감시할 루트.
   */
  function observeMutationRoot(root) {
    if (!mo || mutationRoots.has(root)) return;
    mutationRoots.add(root);
    mo.observe(root, {
      childList: true, characterData: true, subtree: true,
      attributes: true, attributeFilter: ["href", "target", "rel"],
    });
  }

  /**
   * 지정 루트의 텍스트 블록을 수집하고, 내부 open Shadow DOM도 재귀적으로 처리함.
   *
   * @param {Document|ShadowRoot|Element} root - 스캔할 DOM 루트.
   * @param {Set<Element>} blocks - 발견한 번역 블록 집합.
   */
  function collectBlocks(root, blocks) {
    if (root instanceof ShadowRoot && insideRedditAd(root.host)) return;
    if (root instanceof Element && insideRedditAd(root)) return;
    if (root instanceof Document || root instanceof ShadowRoot) {
      observeMutationRoot(root);
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return node.nodeValue && /\p{L}/u.test(node.nodeValue)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT;
      },
    });

    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || SKIP_TAGS.has(parent.tagName)) continue;
      const block = blockContainer(parent);
      if (block) blocks.add(block);
    }

    const elements = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const el of elements) {
      if (el.shadowRoot) collectBlocks(el.shadowRoot, blocks);
    }
  }

  /**
   * 문서 전체를 순회하여 번역 대상 leaf 블록을 관찰 등록함.
   * 관찰 중인 블록이 뷰포트에 진입하면 해당 블록이 번역 큐에 추가됨.
   */
  function scanAndObserve() {
    if (!active || !document.body) return;

    // 텍스트 노드를 블록 조상 단위로 집계함(중복 블록은 Set 으로 한 번만).
    const blocks = new Set();
    collectBlocks(document.body, blocks);
    observeBlocks(blocks);
  }

  // 인용 박스 사이에 문단 태그 없이 작성된 답글을 링크와 서식까지 묶어 분리함.
  function collectReplyFragments(el, blocks) {
    if (!el.matches('div[id^="post_message_"]') || el.isContentEditable ||
        isTranslateOptOut(el) || isLeafBlock(el)) return;

    let run = [];
    function flushRun() {
      const nodes = run;
      run = [];
      if (!nodes.some((node) => /\p{L}/u.test(node.textContent))) return;
      const span = document.createElement("span");
      replyFragments.add(span);
      el.insertBefore(span, nodes[0]);
      span.append(...nodes);
      blocks.add(span);
    }

    for (const node of [...el.childNodes]) {
      if (node.nodeType === Node.TEXT_NODE ||
          (node instanceof Element && !SKIP_TAGS.has(node.tagName) && !node.isContentEditable &&
           !isTranslateOptOut(node) && isInlineElement(node))) {
        run.push(node);
      } else {
        flushRun();
      }
    }
    flushRun();
  }

  function observeBlocks(blocks) {
    if (IS_BLURAY_FORUM) {
      for (const el of blocks) collectReplyFragments(el, blocks);
    }

    let hasEagerBlocks = false;
    const before = translatedBlockCount;
    for (const el of blocks) {
      if (!isTranslatableBlock(el)) continue;
      foundBlockCount++;
      if (isStableOverlayTarget(el)) {
        const sourceText = normalizeBlockText(el.textContent);
        const cached = overlayTranslationCache.get(getBlockSourceKey(el));
        if (cached && applyTranslationOverlay(el, cached.text, cached.html)) {
          translatedBlocks.add(el);
          appliedBlockStates.set(
            el,
            createAppliedState(el, sourceText, cached.text, cached.html, true),
          );
          translatedBlockCount++;
          continue;
        }
        if (el.matches("#description.i18n-subreddit-description")) {
          queuedBlocks.add(el);
          pendingBlocks.add(el);
          hasEagerBlocks = true;
          continue;
        }
      }
      if (isNearViewport(el)) {
        queuedBlocks.add(el);
        pendingBlocks.add(el);
        hasEagerBlocks = true;
        continue;
      }
      if (!observedEls.has(el)) {
        observedEls.add(el);
        io.observe(el);
      }
    }
    if (hasEagerBlocks) scheduleFlush();
    if (before !== translatedBlockCount) renderProgress();
  }

  /**
   * 현재 뷰포트 또는 observer 여유 영역 안에 있는 요소인지 판별함.
   * 초기 화면 블록은 IntersectionObserver 비동기 콜백 전에 페이지가 교체할 수 있으므로
   * 스캔 시 바로 큐에 넣어 첫 포스트 누락을 방지함.
   *
   * @param {Element} el - 확인할 블록.
   * @returns {boolean} 즉시 번역할 화면 인접 블록이면 true.
   */
  function isNearViewport(el) {
    const rect = el.getBoundingClientRect();
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    return rect.width > 1 && rect.height > 1 && rect.bottom > -200 && rect.top < viewportHeight + 200;
  }

  /**
   * IntersectionObserver 콜백. 뷰포트에 들어온 블록을 큐에 넣음.
   *
   * @param {IntersectionObserverEntry[]} entries - 교차 상태 변경 항목.
   */
  function onIntersect(entries) {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target;
      if (!translatedBlocks.has(el) && !queuedBlocks.has(el)) {
        queuedBlocks.add(el);
        pendingBlocks.add(el);
      }
      io.unobserve(el); // 한 번 처리한 블록은 관찰 해제
      observedEls.delete(el);
    }
    scheduleFlush();
  }

  /** 첫 블록 진입 시점부터 일정 시간 동안 들어온 블록을 묶음. */
  function scheduleFlush() {
    if (flushTimer || !pendingBlocks.size) return;
    flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
  }

  // 추가된 하위 트리와 텍스트가 변경된 블록만 한 번씩 검사함.
  function scheduleScan(root) {
    if (root) dirtyRoots.add(root);
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      const blocks = new Set();
      for (const el of dirtyBlocks) {
        if (el.isConnected) blocks.add(blockContainer(el));
      }
      for (const el of dirtyRoots) {
        if (!el.isConnected) continue;
        let parent = el.parentElement;
        while (parent && !dirtyRoots.has(parent)) parent = parent.parentElement;
        if (parent) continue;
        collectBlocks(el, blocks);
        if (el.shadowRoot) collectBlocks(el.shadowRoot, blocks);
      }
      dirtyBlocks.clear();
      dirtyRoots.clear();
      if (active) observeBlocks(blocks);
    }, DEBOUNCE_MS);
  }

  /**
   * 페이지 프레임워크가 번역된 블록을 다시 렌더링했으면 완료 상태를 해제함.
   * 번역기 자신의 replaceChildren 변경은 기록한 HTML과 일치하므로 무시됨.
   *
   * @param {MutationRecord[]} mutations - DOM 변경 목록.
   */
  function handleMutations(mutations) {
    for (const mutation of mutations) {
      let el = mutation.target instanceof Element
        ? mutation.target
        : mutation.target.parentElement;
      if (IS_REDDIT && (insideRedditAd(el) || el?.closest("faceplate-number"))) {
        continue;
      }
      if (el === toastEl && toastEl) continue;
      if (el && !translatedBlocks.has(el) && !SKIP_TAGS.has(el.tagName)
        && el !== document.documentElement && el !== document.head) {
        dirtyBlocks.add(el);
      }
      if (!translatedBlocks.has(el) || appliedBlockStates.get(el)?.overlay) {
        for (const node of mutation.addedNodes || []) {
          if (node instanceof Element && node !== toastEl && node !== floatingHost) dirtyRoots.add(node);
        }
      }

      while (el) {
        const state = appliedBlockStates.get(el);
        if (state) {
          if (state.overlay) {
            const currentSourceText = normalizeBlockText(el.textContent);
            if (getBlockSourceKey(el) !== state.sourceKey) {
              clearTranslationOverlay(el);
              appliedBlockStates.delete(el);
              translatedBlocks.delete(el);
              queuedBlocks.delete(el);
              dirtyBlocks.add(el);
              if (state.counted) translatedBlockCount--;
              log("content/handleMutations", "overlay target source changed; scheduling retranslation", {
                tagName: el.tagName,
                id: el.id,
                previousSourceText: state.sourceText,
                currentSourceText,
              });
              renderProgress();
              break;
            }
            state.html = el.innerHTML;
            break;
          }
          if (el.innerHTML !== state.html && !state.timer) {
            state.reapplyCount++;
            if (state.reapplyCount > 3) {
              if (state.counted) {
                translatedBlockCount--;
                state.counted = false;
              }
              const overlayTarget = resolveAppliedBlock(el, state);
              if (!overlayTarget) {
                appliedBlockStates.delete(el);
                markBlockApplied(el);
                log("content/handleMutations", "replaced dynamic block disappeared; ignoring", {
                  tagName: el.tagName,
                  id: el.id,
                  sourceText: state.sourceText,
                });
                renderProgress();
                break;
              }
              const translatedText = state.translatedText;
              state.html = overlayTarget.innerHTML;
              if (applyTranslationOverlay(overlayTarget, translatedText, state.translatedHtml)) {
                state.overlay = true;
                state.counted = true;
                translatedBlockCount++;
                translatedBlocks.add(overlayTarget);
                markBlockApplied(overlayTarget);
                log("content/handleMutations", "translated block repeatedly replaced; using overlay", {
                  tagName: overlayTarget.tagName,
                  id: overlayTarget.id,
                });
                renderProgress();
              } else {
                markBlockFailed(overlayTarget);
                renderProgress();
                logError("content/handleMutations", "translated block was repeatedly replaced; overlay failed", {
                  tagName: overlayTarget.tagName,
                  id: overlayTarget.id,
                  connected: overlayTarget.isConnected,
                  hasTranslatedText: Boolean(translatedText.trim()),
                  rootType: overlayTarget.getRootNode().constructor.name,
                });
              }
              break;
            }

            if (state.counted) {
              translatedBlockCount--;
              state.counted = false;
            }
            pendingReapplies++;
            const delay = DEBOUNCE_MS * state.reapplyCount;
            const reapplySession = session;
            state.timer = setTimeout(() => {
              state.timer = null;
              if (session !== reapplySession) return;
              pendingReapplies--;
              const currentEl = resolveAppliedBlock(el, state);
              if (currentEl && currentEl.innerHTML !== state.html) {
                const template = document.createElement("template");
                template.innerHTML = state.html;
                currentEl.replaceChildren(template.content);
                state.html = currentEl.innerHTML;
              }
              if (currentEl && !state.counted) {
                translatedBlockCount++;
                state.counted = true;
              }
              log("content/handleMutations", "reapplied cached translation after page render", {
                tagName: currentEl?.tagName || el.tagName,
                id: currentEl?.id || el.id,
                reapplyCount: state.reapplyCount,
                targetFound: Boolean(currentEl),
              });
              renderProgress();
            }, delay);
            log("content/handleMutations", "translated block was replaced; scheduling cached reapply", {
              tagName: el.tagName,
              id: el.id,
              reapplyCount: state.reapplyCount,
              delay,
            });
            renderProgress();
          }
          break;
        }

        if (el.parentElement) {
          el = el.parentElement;
        } else {
          const root = el.getRootNode();
          el = root instanceof ShadowRoot ? root.host : null;
        }
      }
    }
    if (dirtyRoots.size || dirtyBlocks.size) scheduleScan();
  }

  /** @param {Element} el - 화면 적용에 실패한 블록. */
  function markBlockFailed(el) {
    failedBlocks.add(el);
  }

  /** @param {Element} el - 화면 적용에 성공한 블록. */
  function markBlockApplied(el) {
    failedBlocks.delete(el);
  }

  /**
   * Reddit이 직접 다시 그리는 본문 계열 요소인지 판별함.
   *
   * @param {Element} el - 판별할 번역 블록.
   * @returns {boolean} DOM 치환 대신 오버레이를 바로 사용해야 하면 true.
   */
  function isStableOverlayTarget(el) {
    if (!IS_REDDIT) return false;
    return (
      el.matches("#description.i18n-subreddit-description") ||
      el.matches('[id^="post-title-"]') ||
      Boolean(el.closest('[id$="-post-rtjson-content"], [property="schema:articleBody"]'))
    );
  }

  /**
   * 적용 후 재렌더 감시에 사용할 상태를 생성함.
   *
   * @param {Element} el - 적용 대상.
   * @param {string} sourceText - 정규화한 원문.
   * @param {string} translatedText - 정규화한 번역문.
   * @param {string} translatedHtml - 정화된 번역 HTML(링크 등 인라인 태그 포함).
   * @param {boolean} overlay - 오버레이 적용 여부.
   * @param {string} [sourceKey] - 번역 적용 전 원본 HTML 식별자.
   * @returns {object} 적용 상태.
   */
  function createAppliedState(el, sourceText, translatedText, translatedHtml, overlay, sourceKey = getBlockSourceKey(el)) {
    return {
      html: el.innerHTML,
      translatedText,
      translatedHtml,
      sourceText,
      sourceKey,
      root: el.getRootNode(),
      href: el.tagName === "A" ? el.getAttribute("href") : null,
      reapplyCount: 0,
      timer: null,
      counted: true,
      overlay,
    };
  }

  /** 작업이 끝날 때 화면에 남은 미적용 블록만 한 번 집계함. */
  function takeVisibleFailureCount() {
    let count = 0;
    for (const el of failedBlocks) {
      if (!el.isConnected || !normalizeBlockText(el.textContent) || isRedditAdBlock(el)) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight &&
          rect.right > 0 && rect.left < window.innerWidth) count++;
    }
    failedBlocks.clear();
    return count;
  }

  /**
   * 번역 적용 후 요소 자체가 교체되면 현재 대응 요소로 상태를 이전함.
   *
   * @param {Element} el - 기존 적용 대상.
   * @param {{sourceText: string, root: Document|ShadowRoot, href: string|null}} state - 적용 상태.
   * @returns {Element|null} 현재 연결된 요소 또는 이미 사라졌으면 null.
   */
  function resolveAppliedBlock(el, state) {
    if (el.isConnected) return el;
    const block = {
      el,
      sourceText: state.sourceText,
      sourceKey: state.sourceKey,
      root: state.root,
      href: state.href,
    };
    const target = resolveCurrentBlock(block);
    if (!target) return null;

    appliedBlockStates.delete(el);
    appliedBlockStates.set(target, state);
    state.root = target.getRootNode();
    return target;
  }

  /**
   * 문서 조각을 HTML 문자열로 직렬화함(원본 조각은 소비하지 않음).
   *
   * @param {DocumentFragment} fragment - 직렬화할 조각.
   * @returns {string} HTML 문자열.
   */
  function fragmentToHtml(fragment) {
    const tpl = document.createElement("template");
    tpl.content.append(fragment.cloneNode(true));
    return tpl.innerHTML;
  }

  /**
   * 번역기가 붙인 shadow overlay 를 해제해 원본 라이트 DOM 이 다시 렌더링되게 함.
   * shadow root 는 분리할 수 없으므로 <slot> 만 남겨 원본 자식을 그대로 투과시킴.
   *
   * @param {Element} el - 해제할 블록.
   */
  function resetShadowOverlay(el) {
    const shadow = shadowOverlays.get(el);
    if (!shadow) return;
    shadow.replaceChildren(document.createElement("slot"));
    el.removeAttribute(OVERLAY_SHADOW_ATTR);
  }

  /**
   * 번역문에 링크가 포함된 경우 CSS 생성 콘텐츠 대신 실제 DOM 을 shadow root 에 그림.
   * ::after 오버레이는 텍스트만 표시할 수 있어 <a href> 가 클릭 불가능해지므로,
   * closed shadow root 에 번역 DOM 을 넣어 링크를 살림. 원본 라이트 DOM 은 그대로
   * 남아(렌더링만 되지 않음) 프레임워크의 재렌더와 충돌하지 않음.
   *
   * @param {Element} el - 번역을 표시할 원본 블록.
   * @param {string} translatedHtml - 이미 정화된 번역 HTML.
   * @returns {boolean} shadow 오버레이를 적용했으면 true.
   */
  function applyShadowOverlay(el, translatedHtml) {
    if (!translatedHtml) return false;
    const tpl = document.createElement("template");
    tpl.innerHTML = translatedHtml;
    if (!tpl.content.querySelector("a[href]")) return false;
    if (!/\p{L}/u.test(tpl.content.textContent || "")) return false;

    let shadow = shadowOverlays.get(el);
    if (!shadow) {
      // 페이지가 소유한 shadow root 는 건드리지 않음.
      if (el.shadowRoot) return false;
      try {
        shadow = el.attachShadow({ mode: "closed" });
      } catch {
        // p/div/span 등 shadow host 로 허용되지 않는 태그(li 등)는 텍스트 오버레이로 대체함.
        return false;
      }
      shadowOverlays.set(el, shadow);
    }

    const style = document.createElement("style");
    style.textContent = `
      a { color: inherit; text-decoration: underline; cursor: pointer; }
      a:hover { text-decoration: underline; }
    `;
    shadow.replaceChildren(style, tpl.content);
    clearOverlayTextStyles(el);
    el.setAttribute(OVERLAY_SHADOW_ATTR, "");
    return true;
  }

  /**
   * 프레임워크가 자식 DOM을 계속 복원하는 블록에 번역문을 CSS 생성 콘텐츠로 표시함.
   * 원본 자식은 그대로 유지하여 React/Lit 등의 렌더러와 DOM 소유권이 충돌하지 않음.
   *
   * @param {Element} el - 번역을 표시할 원본 블록.
  * @param {string} translatedText - 표시할 번역문.
  * @param {string} [translatedHtml] - 링크 등 인라인 태그를 포함한 정화된 번역 HTML.
   * @returns {boolean} 오버레이를 적용했으면 true.
   */
  function applyTranslationOverlay(el, translatedText, translatedHtml) {
    if (applyShadowOverlay(el, translatedHtml)) return true;
    resetShadowOverlay(el);

    translatedText = translatedText.trim();
    if (!translatedText) return false;

    const root = el.getRootNode();
    if (!(root instanceof Document || root instanceof ShadowRoot)) return false;
    if (!root.querySelector(`[${OVERLAY_STYLE_ATTR}]`)) {
      const style = document.createElement("style");
      style.setAttribute(OVERLAY_STYLE_ATTR, "");
      style.textContent = `
        [${OVERLAY_ATTR}] {
          font-size: 0 !important;
          line-height: 0 !important;
        }
        [${OVERLAY_ATTR}] > * {
          display: none !important;
        }
        [${OVERLAY_ATTR}]::after {
          content: attr(${OVERLAY_ATTR});
          color: var(--ai-translator-overlay-color) !important;
          display: inline;
          font-family: var(--ai-translator-overlay-font-family) !important;
          font-size: var(--ai-translator-overlay-font-size) !important;
          font-style: var(--ai-translator-overlay-font-style) !important;
          font-weight: var(--ai-translator-overlay-font-weight) !important;
          letter-spacing: var(--ai-translator-overlay-letter-spacing) !important;
          line-height: var(--ai-translator-overlay-line-height) !important;
          white-space: pre-wrap;
        }
      `;
      if (root instanceof Document) root.head.appendChild(style);
      else root.appendChild(style);
    }

    const computed = getComputedStyle(el);
    el.style.setProperty("--ai-translator-overlay-color", computed.color);
    el.style.setProperty("--ai-translator-overlay-font-family", computed.fontFamily);
    el.style.setProperty("--ai-translator-overlay-font-size", computed.fontSize);
    el.style.setProperty("--ai-translator-overlay-font-style", computed.fontStyle);
    el.style.setProperty("--ai-translator-overlay-font-weight", computed.fontWeight);
    el.style.setProperty("--ai-translator-overlay-letter-spacing", computed.letterSpacing);
    el.style.setProperty("--ai-translator-overlay-line-height", computed.lineHeight);
    el.setAttribute(OVERLAY_ATTR, translatedText);
    return true;
  }

  /** 같은 DOM 요소가 새 원문에 재사용될 때 기존 번역 오버레이를 제거함. */
  function clearTranslationOverlay(el) {
    resetShadowOverlay(el);
    clearOverlayTextStyles(el);
  }

  /** CSS 생성 콘텐츠 오버레이용 속성과 커스텀 프로퍼티를 제거함. */
  function clearOverlayTextStyles(el) {
    el.removeAttribute(OVERLAY_ATTR);
    for (const property of [
      "--ai-translator-overlay-color",
      "--ai-translator-overlay-font-family",
      "--ai-translator-overlay-font-size",
      "--ai-translator-overlay-font-style",
      "--ai-translator-overlay-font-weight",
      "--ai-translator-overlay-letter-spacing",
      "--ai-translator-overlay-line-height",
    ]) {
      el.style.removeProperty(property);
    }
  }

  function clearCaches() {
    sharedBlocks.clear();
    translationCache.clear();
    overlayTranslationCache.clear();
  }

  function remember(cache, key, value) {
    cache.set(key, value);
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  }

  // 일반 요청과 누락 재시도가 동일한 동시 요청 한도를 공유함.
  function drainJobs() {
    while (active && jobs.length && inFlightBatches < maxConcurrentBatches) {
      const job = jobs.shift();
      void translateBatch(job.blocks, job.canRetry);
    }
  }

  // 설정 변경 전에 보낸 응답은 해당 블록에만 적용하고 새 캐시에 넣지 않음.
  function finishGroup(block, apply) {
    const current = sharedBlocks.get(block.sourceKey) === block;
    if (current) sharedBlocks.delete(block.sourceKey);
    for (const item of block.copies || [block]) apply(item, current);
  }

  // 같은 세션에서 동일한 DOM 원문이 재탐색되어도 반복 과금되지 않도록 함.
  function skipGroup(block) {
    finishGroup(block, (item) => {
      queuedBlocks.delete(item.el);
      skippedSources.set(item.el, item.sourceKey);
      skippedCount++;
    });
  }

  function retryMalformedBatch(blocks, canRetry) {
    if (!canRetry) {
      blocks.forEach(skipGroup);
      return;
    }
    // 여러 블록은 두 배치로 나누고 단일 HTML은 구조를 보존한 채 한 번만 재요청함.
    const mid = Math.ceil(blocks.length / 2);
    if (!mid) return;
    jobs.push({ blocks: blocks.slice(0, mid), canRetry: false });
    if (mid < blocks.length) jobs.push({ blocks: blocks.slice(mid), canRetry: false });
  }

  /**
   * 블록 배열을 화면 표시 우선순위로 제자리 정렬함.
   *
   * 지금 뷰포트 안에 실제로 보이는 블록을 앞쪽에, 각 그룹 내에서는 화면 위→아래
   * (top 오름차순)로 배치하여, 사용자가 보고 있는 영역이 가장 먼저 번역되도록 함.
   * 대기열 앞쪽부터 배치를 전송하므로, 이 정렬만으로 동시 실행 상한만큼
   * 화면 상단 영역이 우선 처리됨. getBoundingClientRect 는 리플로우를 유발하므로
   * 블록당 한 번만 읽어 캐시함(정렬 비교 중 재측정 방지).
   *
   * @param {Element[]} blocks - 정렬할 블록 요소 배열(제자리 변경됨).
   */
  function sortByViewportPriority(blocks) {
    const viewportHeight =
      window.innerHeight || document.documentElement.clientHeight || 0;
    const metrics = new Map();
    for (const el of blocks) {
      const rect = el.getBoundingClientRect();
      metrics.set(el, {
        visible: rect.bottom > 0 && rect.top < viewportHeight,
        top: rect.top,
      });
    }
    blocks.sort((a, b) => {
      const ma = metrics.get(a);
      const mb = metrics.get(b);
      // 보이는 블록을 먼저(그룹 우선), 같은 그룹 안에서는 화면 위→아래 순.
      if (ma.visible !== mb.visible) return ma.visible ? -1 : 1;
      return ma.top - mb.top;
    });
  }

  /**
   * 대기 중인 블록을 배치로 나누어 번역 요청 후 결과로 치환함.
   */
  function flush() {
    flushTimer = null;
    if (!active || !pendingBlocks.size) return;
    const blocks = [...pendingBlocks];
    pendingBlocks.clear();
    sortByViewportPriority(blocks);
    const unique = [];
    for (const el of blocks) {
      if (!el.isConnected || isRedditAdBlock(el)) {
        queuedBlocks.delete(el);
        continue;
      }
      if (skippedSources.has(el) && skippedSources.get(el) === getBlockSourceKey(el)) {
        queuedBlocks.delete(el);
        continue;
      }
      const block = prepareBlock(el);
      if (!block) continue;
      if (block.html.length > MAX_BLOCK_CHARS) {
        log("content/flush", `block too large (${block.html.length} chars); keeping original`, el);
        skipGroup(block);
        continue;
      }
      // 보호 노드는 요소별 고유 식별자를 사용하므로 공유하지 않음.
      if (!block.protectedNodes.length) {
        const cached = translationCache.get(block.sourceKey);
        if (cached) {
          applyResult(block, cached, false);
          continue;
        }
        const pending = sharedBlocks.get(block.sourceKey);
        if (pending) {
          pending.copies.push(block);
          continue;
        }
        block.copies = [block];
        sharedBlocks.set(block.sourceKey, block);
      }
      unique.push(block);
    }
    for (const batch of makeBatches(unique)) jobs.push({ blocks: batch, canRetry: true });
    drainJobs();
    renderProgress();
  }

  /**
   * 블록 목록을 세그먼트 수/문자 수 한도에 맞춰 배치로 분할함.
   * 문자 수는 각 블록의 innerHTML 길이(태그 포함)를 기준으로 함.
   *
  * @param {Array<{el: Element, html: string, protectedNodes: Element[], protectedId: string}>} blocks
  *   준비된 번역 블록 배열.
  * @returns {Array<Array<{el: Element, html: string, protectedNodes: Element[], protectedId: string}>>}
  *   배치들의 배열.
   */
  function makeBatches(blocks) {
    const batches = [];
    let current = [];
    let chars = 0;
    for (const block of blocks) {
      const len = block.html.length;
      if (
        current.length >= maxSegmentsPerBatch ||
        (current.length > 0 && chars + len > maxCharsPerBatch)
      ) {
        batches.push(current);
        current = [];
        chars = 0;
      }
      current.push(block);
      chars += len;
    }
    if (current.length) batches.push(current);
    return batches;
  }

  /**
   * 제외 태그 하위 트리를 빈 플레이스홀더로 치환한 번역용 HTML을 생성함.
   * 원본 노드는 응답 적용 시 그대로 이동해 이벤트 리스너와 입력 상태를 보존함.
   *
   * @param {Element} el - 번역할 블록 요소.
  * @returns {{el: Element, html: string, protectedNodes: Element[], protectedId: string}|null}
   *   번역 요청 정보. 번역할 일반 텍스트가 없으면 null.
   */
  function prepareBlock(el) {
    const clone = el.cloneNode(true);
    const protectedNodes = [...el.querySelectorAll(PROTECTED_SELECTOR)].filter(
      (node) => !node.parentElement?.closest(PROTECTED_SELECTOR),
    );
    const clonedProtectedNodes = [...clone.querySelectorAll(PROTECTED_SELECTOR)].filter(
      (node) => !node.parentElement?.closest(PROTECTED_SELECTOR),
    );
    const protectedId = `${Date.now().toString(36)}-${++protectedBlockSequence}`;

    clonedProtectedNodes.forEach((node, index) => {
      const placeholder = document.createElement("span");
      placeholder.setAttribute(PROTECTED_ATTR, `${protectedId}-${index}`);
      node.replaceWith(placeholder);
    });

    if (!/\p{L}/u.test(clone.textContent || "")) {
      translatedBlocks.add(el);
      return null;
    }
    return {
      el,
      html: clone.innerHTML,
      sourceText: normalizeBlockText(el.textContent),
      sourceKey: getBlockSourceKey(el),
      root: el.getRootNode(),
      href: el.tagName === "A" ? el.getAttribute("href") : null,
      protectedNodes,
      protectedId,
    };
  }

  /** @param {string|null} text - 비교할 블록 텍스트. */
  function normalizeBlockText(text) {
    return (text || "").replace(/\s+/g, " ").trim();
  }

  /** 목록 요약과 상세 본문의 텍스트가 같아도 링크·서식이 다르면 별도 원문으로 취급함. */
  function getBlockSourceKey(el) {
    return JSON.stringify([el.tagName, el.getAttribute("href"), el.innerHTML]);
  }

  /** 요청 당시 원문과 현재 요소의 내용 및 링크가 같은지 판별함. */
  function matchesPreparedBlock(el, block) {
    return (
      el.isConnected &&
      getBlockSourceKey(el) === block.sourceKey &&
      normalizeBlockText(el.textContent) === block.sourceText &&
      (!block.href || el.getAttribute("href") === block.href)
    );
  }

  /**
   * 요청 중 페이지가 원래 요소를 교체한 경우 같은 루트에서 현재 블록을 다시 찾음.
   *
   * @param {{el: Element, sourceText: string, root: Document|ShadowRoot}} block - 준비된 블록.
   * @returns {Element|null} 현재 문서에 연결된 대응 요소.
   */
  function resolveCurrentBlock(block) {
    if (matchesPreparedBlock(block.el, block)) return block.el;
    const roots = [];
    if (block.root instanceof Document || block.root instanceof ShadowRoot) roots.push(block.root);
    if (block.root !== document) roots.push(document);

    const visitedRoots = new Set();
    while (roots.length > 0) {
      const root = roots.shift();
      if (visitedRoots.has(root)) continue;
      visitedRoots.add(root);

      const candidates = root.querySelectorAll(block.el.tagName.toLowerCase());
      for (const candidate of candidates) {
        if (
          matchesPreparedBlock(candidate, block) &&
          isLeafBlock(candidate)
        ) {
          block.el = candidate;
          block.root = candidate.getRootNode();
          log("content/resolveCurrentBlock", "reconnected replaced translation target", {
            tagName: candidate.tagName,
            id: candidate.id,
            sourceText: block.sourceText,
          });
          return candidate;
        }
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    }
    return null;
  }

  /**
   * 모델이 반환한 HTML 을 삽입 전에 정화함. 위험 태그(script/iframe 등)와
   * 이벤트 핸들러 속성(on*), javascript: URL 을 제거함. 인라인 서식 태그와
   * href 등 정상 속성은 유지함.
   *
   * @param {string} html - 모델이 반환한 HTML 문자열.
   * @returns {string} 정화된 HTML 문자열.
   */
  function sanitizeHtml(html) {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const frag = tpl.content;

    frag.querySelectorAll(DANGEROUS_TAGS).forEach((n) => n.remove());
    frag.querySelectorAll("*").forEach((n) => {
      for (const attr of [...n.attributes]) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim().toLowerCase();
        if (name.startsWith("on")) {
          n.removeAttribute(attr.name);
        } else if (
          (name === "href" || name === "src" || name === "xlink:href") &&
          value.startsWith("javascript:")
        ) {
          n.removeAttribute(attr.name);
        }
      }
    });
    // 새 창으로 여는 링크의 reverse tabnabbing 방지.
    frag.querySelectorAll('a[target="_blank"]').forEach((a) => {
      a.setAttribute("rel", "noopener noreferrer");
    });

    return tpl.innerHTML;
  }

  /**
   * 정화된 번역 HTML의 플레이스홀더를 요청 전 보관한 원본 DOM 노드로 복원함.
   * 플레이스홀더가 누락·중복·변조되면 원본 손상을 막기 위해 적용하지 않음.
   *
   * @param {string} html - 모델이 반환한 번역 HTML.
   * @param {Element[]} protectedNodes - 요청에서 플레이스홀더로 치환한 원본 노드.
   * @param {string} protectedId - 이 블록의 플레이스홀더 식별자.
   * @returns {DocumentFragment|null} 적용할 문서 조각 또는 검증 실패 시 null.
   */
  function restoreProtectedHtml(html, protectedNodes, protectedId) {
    const tpl = document.createElement("template");
    tpl.innerHTML = sanitizeHtml(html);
    const prefix = `${protectedId}-`;
    const placeholders = [...tpl.content.querySelectorAll(`[${PROTECTED_ATTR}]`)].filter(
      (node) => node.getAttribute(PROTECTED_ATTR).startsWith(prefix),
    );

    if (placeholders.length !== protectedNodes.length) return null;
    const seen = new Set();
    for (const placeholder of placeholders) {
      const index = Number(placeholder.getAttribute(PROTECTED_ATTR).slice(prefix.length));
      if (!Number.isInteger(index) || index < 0 || index >= protectedNodes.length || seen.has(index)) {
        return null;
      }
      seen.add(index);
      placeholder.replaceWith(protectedNodes[index]);
    }
    return tpl.content;
  }

  /**
   * 병렬 배치의 진행 상황을 하나의 집계 토스트로 표시함.
   * 여러 배치가 동시에 진행되므로 개별 배치가 각자 토스트를 덮어쓰지 않고,
   * 진행 중 요청 수와 누적 완료 블록 수를 함께 갱신함. 오류 토스트가 떠 있으면
   * (lastToastKind === "error") 진단을 놓치지 않도록 덮어쓰지 않음.
   */
  function renderProgress() {
    if (lastToastKind === "error" && !active) return;
    if (translatedBlockCount > 0 && firstAppliedMs === null) firstAppliedMs = performance.now() - startedAtMs;
    if (inFlightBatches > 0 || pendingReapplies > 0 || jobs.length || pendingBlocks.size) {
      showToast(
        t("toastProgress", inFlightBatches, pendingReapplies, translatedBlockCount.toLocaleString()),
        "progress",
      );
    } else if (translatedBlockCount > 0 || failedBlocks.size > 0 || skippedCount > 0) {
      const failedBlockCount = takeVisibleFailureCount();
      if (failedBlockCount > 0) {
        showToast(
          t("toastPartial", translatedBlockCount.toLocaleString(), failedBlockCount.toLocaleString()),
          "info",
        );
      } else if (skippedCount) {
        showToast(t("toastSkipped", translatedBlockCount, skippedCount), "info");
      } else if (!translatedBlockCount) {
        showToast(t("toastNothing"), "info");
      } else {
        const total = (performance.now() - startedAtMs) / 1000;
        showToast(
          t("toastDone", translatedBlockCount.toLocaleString(), (firstAppliedMs / 1000).toFixed(2), total.toFixed(2)),
          "info",
        );
      }
    }
  }

  function applyResult(block, html, cacheable) {
    // 비어 있거나 문자열이 아닌 응답은 원문 유지(병합/누락 아티팩트 방어).
    if (typeof html === "string" && html.trim() !== "") {
      const target = resolveCurrentBlock(block);
      const restored = restoreProtectedHtml(html, block.protectedNodes, block.protectedId);
      if (restored && target) {
        const translatedText = normalizeBlockText(restored.textContent);
        const translatedHtml =
          block.protectedNodes.length === 0 ? fragmentToHtml(restored) : "";
        if (
          block.protectedNodes.length === 0 &&
          translatedText &&
          isStableOverlayTarget(target)
        ) {
          if (!applyTranslationOverlay(target, translatedText, translatedHtml)) {
            queuedBlocks.delete(block.el);
            markBlockFailed(block.el);
            return;
          }
          if (cacheable) remember(overlayTranslationCache, block.sourceKey, {
            text: translatedText,
            html: translatedHtml,
          });
          appliedBlockStates.set(
            target,
            createAppliedState(target, block.sourceText, translatedText, translatedHtml, true, block.sourceKey),
          );
        } else {
          target.replaceChildren(restored);
          if (block.protectedNodes.length === 0 && translatedText) {
            appliedBlockStates.set(
              target,
              createAppliedState(
                target,
                block.sourceText,
                translatedText,
                translatedHtml,
                false,
                block.sourceKey,
              ),
            );
          }
        }
      } else {
        const sourceChanged = block.el.isConnected && !matchesPreparedBlock(block.el, block);
        logError("content/translateBatch", "translation target or placeholders are invalid; keeping original", {
          targetFound: Boolean(target),
          placeholdersValid: Boolean(restored),
          sourceChanged,
          sourceText: block.sourceText,
          segment: block.html,
          translation: html,
        });
        queuedBlocks.delete(block.el);
        if (sourceChanged) {
          markBlockApplied(block.el);
          scheduleScan(block.el);
          return;
        }
        markBlockFailed(block.el);
        return;
      }
    } else {
      queuedBlocks.delete(block.el);
      markBlockFailed(block.el);
      return;
    }
    markBlockApplied(block.el);
    translatedBlocks.add(block.el);
    translatedBlockCount++;
    if (cacheable) remember(translationCache, block.sourceKey, html);
  }

  /**
   * 단일 배치를 백그라운드로 보내 번역하고, 응답을 블록 innerHTML 로 반영함.
   *
   * @param {Array<{el: Element, html: string, protectedNodes: Element[], protectedId: string}>} blocks
   *   이 배치에 속한 준비된 번역 블록 배열.
   * @param {boolean} [canRetry] - 응답 형식 오류 또는 누락 시 한 번 재요청할지 여부.
   */
  async function translateBatch(blocks, canRetry = true) {
    const requestSession = session;
    // 제외 태그 하위 트리가 플레이스홀더로 축약된 HTML을 전송함.
    const segments = blocks.map((block) => block.html);
    const startedAt = performance.now();
    log("content/translateBatch", `sending ${segments.length} segments`, segments);

    inFlightBatches++;
    renderProgress();

    try {
      let resp;
      try {
        resp = await chrome.runtime.sendMessage({ type: "translate-batch", segments });
        if (session !== requestSession) return;
      } catch (err) {
        if (session !== requestSession) return;
        // 서비스 워커 미응답 등
        const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(1);
        logError("content/translateBatch", `sendMessage failed: ${err.message}`);
        showToast(t("toastError", elapsedSec, err.message), "error");
        return;
      }

      const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(1);
      if (!resp || resp.error) {
        const reason = resp?.error ?? t("toastUnknownError");
        if (resp?.errorCode === "timeout") {
          log("content/translateBatch", `batch timed out after ${elapsedSec}s; keeping original`, resp.requestStats);
          blocks.forEach(skipGroup);
          return;
        }
        logError("content/translateBatch", `provider error: ${reason}`, { segments });
        if (resp?.errorCode === "invalid_translation_json" || resp?.errorCode === "output_truncated") {
          retryMalformedBatch(blocks, canRetry);
          return;
        }
        if (resp?.errorCode === "no_usable_translations") {
          // 제공자 모듈에서 이미 재시도한 응답임.
          blocks.forEach(skipGroup);
          return;
        }
        showToast(t("toastError", elapsedSec, reason), "error");
        // 오류가 발생하면 세션을 멈춰 반복 실패/과금을 방지함.
        stopTranslation();
        return;
      }

      const { translations } = resp;
      if (!Array.isArray(translations) || translations.length !== blocks.length) {
        logError(
          "content/translateBatch",
          `bad response shape: expected ${blocks.length}, got ${
            Array.isArray(translations) ? translations.length : typeof translations
          }`,
          { segments, translations },
        );
        retryMalformedBatch(blocks, canRetry);
        return;
      }

      const missingIndexSet = new Set(resp.missingIndices || []);
      const missingBlocks = [];
      blocks.forEach((block, i) => {
        const html = translations[i];
        if (missingIndexSet.has(i) || typeof html !== "string" || !html.trim()) {
          if (canRetry) missingBlocks.push(block);
          else skipGroup(block);
          return;
        }
        finishGroup(block, (item, current) => applyResult(item, html, current));
      });

      log("content/translateBatch", `applied ${translations.length} translations`);
      if (missingBlocks.length > 0 && active) {
        log(
          "content/translateBatch",
          `retrying ${missingBlocks.length} missing translation segments individually`,
        );
        for (const block of missingBlocks) jobs.push({ blocks: [block], canRetry: false });
      }
    } finally {
      if (session === requestSession) {
        inFlightBatches--;
        drainJobs();
        renderProgress();
      }
    }
  }

  /** 번역 세션을 시작함. 관찰자/스캔을 초기화하고 첫 스캔을 수행함. */
  function startTranslation() {
    if (active) {
      // 이미 활성 상태면 재스캔만 수행(동적으로 추가된 영역 흡수).
      scanAndObserve();
      return;
    }
    active = true;
    startedAtMs = performance.now();
    firstAppliedMs = null;
    // 새 세션 시작 시 진행 집계와 토스트 상태를 초기화함.
    if (translatedBlockCount > 0) translatedOnPage = true;
    inFlightBatches = 0;
    pendingReapplies = 0;
    translatedBlockCount = 0;
    foundBlockCount = 0;
    failedBlocks.clear();
    skippedSources = new WeakMap();
    skippedCount = 0;
    lastToastKind = null;

    io = new IntersectionObserver(onIntersect, { rootMargin: "200px 0px" });

    // 동적 콘텐츠(무한 스크롤 등)로 노드가 추가되면 재스캔.
    // 번역 결과 innerHTML 교체도 childList 변경을 유발하지만, 해당 블록은 이미
    // translatedBlocks 에 있어 재수집되지 않으므로 무한 루프가 생기지 않음.
    mo = new MutationObserver(handleMutations);
    mutationRoots = new WeakSet();
    observeMutationRoot(document);

    renderFloatingButton();
    void rememberTranslatedSite();
    showToast(t("toastStart"), "info");
    scanAndObserve();
    // 늦게 렌더되는 페이지를 감안해 재스캔 여유를 둔 뒤, 그래도 대상이 없으면
    // 아무 토스트도 뜨지 않아 멈춘 것처럼 보이므로 원인을 알림.
    emptyCheckTimer = setTimeout(() => {
      emptyCheckTimer = null;
      if (!active) return;
      if (!foundBlockCount) scanAndObserve();
      if (foundBlockCount === 0 && translatedBlockCount === 0) {
        showToast(
          t(translatedOnPage ? "toastAlreadyTranslated" : "toastNoText"),
          "error",
        );
      }
    }, EMPTY_CHECK_DELAY_MS);
  }

  /** 번역 세션을 중지하고 관찰자를 해제함. 이미 치환된 텍스트는 유지됨. */
  function stopTranslation() {
    active = false;
    session++;
    inFlightBatches = 0;
    jobs.length = 0;
    queuedBlocks = new WeakSet();
    clearCaches();
    if (io) { io.disconnect(); io = null; }
    if (mo) { mo.disconnect(); mo = null; }
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (emptyCheckTimer) { clearTimeout(emptyCheckTimer); emptyCheckTimer = null; }
    pendingBlocks.clear();
    failedBlocks.clear();
    dirtyRoots.clear();
    dirtyBlocks.clear();
    // WeakSet 은 clear() 가 없어 참조 교체로 초기화함.
    // 다음 세션에서 io.observe 재등록이 정상 동작하도록 관찰 집합을 비움.
    observedEls = new WeakSet();
    mutationRoots = new WeakSet();
    renderFloatingButton();
  }

  // ── 화면 우하단 상태 토스트 ─────────────────────────────────────────────
  let toastEl = null;
  let toastTimer = null;
  let lastToastKind = null; // 마지막으로 표시한 토스트 종류(진행 토스트가 오류를 덮지 않도록 보존)

  /**
   * 페이지 우하단에 상태 메시지를 표시함.
    * info 메시지는 잠시 후 사라지고, progress 메시지는 작업 중 계속 표시함.
    * error 메시지는 진단을 놓치지 않도록 유지하며 클릭하면 닫힘.
   *
   * @param {string} text - 표시할 메시지.
    * @param {"info"|"progress"|"error"} [kind] - 메시지 종류(표시 시간·색상 구분용).
   */
  function showToast(text, kind = "info") {
    // 토스트를 꺼 두어도 오류 사유를 확인할 수 있도록 플로팅 버튼에는 항상 반영함.
    const error = kind === "error" ? text : "";
    if (floatingError !== error) {
      floatingError = error;
      renderFloatingButton();
    }
    if (!showProgressToast) return;

    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "__ai-translator-toast";
      toastEl.setAttribute("translate", "no"); // 스캐너가 토스트 자체를 번역 대상으로 잡지 않도록 제외
      Object.assign(toastEl.style, {
        position: "fixed",
        right: "16px",
        bottom: "16px",
        zIndex: "2147483647",
        maxWidth: "320px",
        padding: "10px 14px",
        borderRadius: "10px",
        font: "13px/1.4 system-ui, sans-serif",
        color: "#fff",
        boxShadow: "0 4px 16px rgba(0,0,0,.25)",
        pointerEvents: "none",
      });
      // 오류 토스트를 클릭하면 즉시 닫히도록 함.
      toastEl.addEventListener("click", () => {
        toastEl.style.opacity = "0";
      });
      document.documentElement.appendChild(toastEl);
    }

    positionToast();
    lastToastKind = kind;
    const isError = kind === "error";
    const isProgress = kind === "progress";
    toastEl.textContent = isError ? `${text} (${t("toastClose")})` : text;
    toastEl.title = isError ? t("toastClose") : "";
    toastEl.style.background = isError ? "#b91c1c" : "#1f2937";
    toastEl.style.opacity = "1";
    // 오류일 때만 클릭 가능(닫기)하도록 포인터 이벤트를 켬.
    toastEl.style.pointerEvents = isError ? "auto" : "none";
    toastEl.style.cursor = isError ? "pointer" : "default";

    if (toastTimer) clearTimeout(toastTimer);
    // 오류와 진행 상태는 완료 또는 다음 상태 메시지가 표시될 때까지 유지함.
    if (isError || isProgress) return;
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.style.opacity = "0";
    }, 1500);
  }

  // ── 번역 시작/중지 플로팅 버튼 ──────────────────────────────────────────
  const FLOATING_BUTTON_ID = "__ai-translator-button";
  const FLOATING_BUTTON_SIZE = 44;
  const FLOATING_BUTTON_MARGIN = 16;
  // 이 거리(px) 이하의 이동은 클릭 중 손떨림으로 간주함.
  const DRAG_THRESHOLD = 4;
  // 토스트가 표시될 수 있는 우하단 영역 크기(px).
  const TOAST_AREA_WIDTH = 352;
  const TOAST_AREA_HEIGHT = 120;
  const FLOATING_BUTTON_CSS = `
    button {
      all: initial;
      box-sizing: border-box;
      display: block;
      width: 100%;
      height: 100%;
      border: 2px solid #fff;
      border-radius: 50%;
      background: #2563eb;
      color: #fff;
      font: 600 13px/1 system-ui, sans-serif;
      text-align: center;
      cursor: pointer;
      user-select: none;
      touch-action: none;
      pointer-events: auto;
      box-shadow: 0 2px 10px rgba(0, 0, 0, .3);
    }
    button:hover { filter: brightness(1.15); }
    button:focus-visible { outline: 3px solid #93c5fd; }
    button[data-state="active"] { background: #1f2937; }
    button[data-state="error"] { background: #b91c1c; }
    :host-context(:fullscreen) button { display: none; }
    @media print { button { display: none; } }
  `;
  let floatingHost = null;
  let floatingButton = null;
  let floatingError = ""; // 버튼에 표시할 최근 오류 사유
  // 이동 가능한 범위 안에서의 위치 비율(0~1). 창 크기가 바뀌어도 화면 안에 유지됨.
  let floatingPosition = { x: 1, y: 1 };
  let floatingDrag = null;

  function applyFloatingButtonPosition(value) {
    if (floatingDrag) return;
    const valid = [value?.x, value?.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1);
    floatingPosition = valid ? { x: value.x, y: value.y } : { x: 1, y: 1 };
    placeFloatingButton();
  }

  function placeFloatingButton() {
    if (!floatingHost) return;
    const reserved = FLOATING_BUTTON_SIZE + FLOATING_BUTTON_MARGIN * 2;
    const offset = (ratio) => `calc(${FLOATING_BUTTON_MARGIN}px + (100% - ${reserved}px) * ${ratio})`;
    floatingHost.style.setProperty("left", offset(floatingPosition.x), "important");
    floatingHost.style.setProperty("top", offset(floatingPosition.y), "important");
    positionToast();
  }

  /** 토스트가 플로팅 버튼과 겹치면 버튼 위쪽으로 올림. */
  function positionToast() {
    if (!toastEl) return;
    let bottom = 16;
    if (floatingHost) {
      const rect = floatingHost.getBoundingClientRect();
      if (rect.right > window.innerWidth - TOAST_AREA_WIDTH &&
          rect.bottom > window.innerHeight - TOAST_AREA_HEIGHT) {
        bottom = window.innerHeight - rect.top + 8;
      }
    }
    toastEl.style.bottom = `${bottom}px`;
  }

  function renderFloatingButton() {
    if (!floatingButton) return;
    const action = t(active ? "stopTranslation" : "translatePage");
    floatingButton.textContent = t(active ? "buttonStop" : floatingError ? "buttonError" : "buttonTranslate");
    floatingButton.dataset.state = floatingError ? "error" : active ? "active" : "idle";
    floatingButton.title = floatingError
      ? `${floatingError}\n${t("buttonErrorHint", action)}`
      : `${action} ${t("buttonDragHint")}`;
    floatingButton.setAttribute("aria-label", floatingError ? `${action}. ${floatingError}` : action);
  }

  function toggleTranslation() {
    if (active) {
      stopTranslation();
      showToast(t("toastStopped"), "info");
    } else if (!chrome.runtime?.id) {
      // 확장이 업데이트되거나 다시 로드되면 기존 탭의 스크립트는 연결이 끊김.
      showToast(t("toastDisconnected"), "error");
    } else {
      startTranslation();
    }
  }

  function moveFloatingButton(event) {
    if (!floatingDrag || event.pointerId !== floatingDrag.pointerId) return;
    const dx = event.clientX - floatingDrag.startX;
    const dy = event.clientY - floatingDrag.startY;
    if (!floatingDrag.moved && Math.hypot(dx, dy) <= DRAG_THRESHOLD) return;
    floatingDrag.moved = true;
    // 쿼크 모드에서는 body 가 뷰포트 크기를 제공하므로 scrollingElement 를 사용함.
    const viewport = document.scrollingElement || document.documentElement;
    const reserved = FLOATING_BUTTON_SIZE + FLOATING_BUTTON_MARGIN * 2;
    const ratio = (start, delta, length) => Math.min(Math.max(
      (start + delta - FLOATING_BUTTON_MARGIN) / Math.max(length - reserved, 1), 0), 1);
    floatingPosition = {
      x: ratio(floatingDrag.left, dx, viewport.clientWidth),
      y: ratio(floatingDrag.top, dy, viewport.clientHeight),
    };
    placeFloatingButton();
  }

  /** 드래그를 끝내고 위치를 저장함. 실제로 이동했으면 true 를 반환함. */
  function finishFloatingDrag(event) {
    if (!floatingDrag || event.pointerId !== floatingDrag.pointerId) return false;
    const { moved } = floatingDrag;
    floatingDrag = null;
    if (moved && chrome.runtime?.id) {
      chrome.storage.local.set({ floatingButtonPosition: floatingPosition }).catch((err) => {
        logError("content/finishFloatingDrag", `failed to save position: ${err.message}`);
      });
    }
    return moved;
  }

  function updateFloatingButtonVisibility() {
    setFloatingButtonVisible(floatingButtonEnabled && siteTranslated);
  }

  function applyTranslatedSites(sites, previousSites) {
    const included = (list) => Array.isArray(list) && list.includes(location.hostname);
    if (included(sites)) siteTranslated = true;
    // 시크릿 창에서 번역한 사이트는 원래 목록에 없으므로 목록에서 제거된 경우에만 숨김.
    else if (included(previousSites)) siteTranslated = false;
    updateFloatingButtonVisibility();
  }

  /** 번역을 실행한 사이트를 저장해 다음 방문부터 플로팅 버튼을 표시함. */
  async function rememberTranslatedSite() {
    if (siteTranslated) return;
    siteTranslated = true;
    updateFloatingButtonVisibility();
    // 시크릿 창에서 방문한 사이트는 저장소에 남기지 않음.
    if (!location.hostname || chrome.extension?.inIncognitoContext) return;
    try {
      const { translatedSites } = await chrome.storage.local.get("translatedSites");
      const sites = Array.isArray(translatedSites) ? translatedSites : [];
      if (sites.includes(location.hostname)) return;
      await chrome.storage.local.set({ translatedSites: [...sites, location.hostname] });
    } catch (err) {
      logError("content/rememberTranslatedSite", `failed to save site: ${err.message}`);
    }
  }

  /**
   * 플로팅 버튼을 표시하거나 제거함. PDF, 이미지 등 HTML 이 아닌 문서에는 표시하지 않음.
   *
   * @param {boolean} visible - 표시 여부.
   */
  function setFloatingButtonVisible(visible) {
    if (!visible) {
      floatingHost?.remove();
      floatingHost = floatingButton = floatingDrag = null;
      positionToast();
      return;
    }
    if (floatingHost || !["text/html", "application/xhtml+xml"].includes(document.contentType)) return;

    // 연결이 끊긴 이전 스크립트가 남긴 버튼을 제거함.
    document.getElementById(FLOATING_BUTTON_ID)?.remove();
    floatingHost = document.createElement("div");
    floatingHost.id = FLOATING_BUTTON_ID;
    floatingHost.setAttribute("translate", "no");
    // 버튼이 숨겨진 동안 빈 영역이 클릭을 가로채지 않도록 호스트는 포인터 입력을 받지 않음.
    const hostStyles = {
      all: "initial", position: "fixed", display: "block", "z-index": "2147483647",
      "pointer-events": "none",
      width: `${FLOATING_BUTTON_SIZE}px`, height: `${FLOATING_BUTTON_SIZE}px`,
    };
    for (const [name, value] of Object.entries(hostStyles)) {
      floatingHost.style.setProperty(name, value, "important");
    }

    const shadow = floatingHost.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(FLOATING_BUTTON_CSS);
    shadow.adoptedStyleSheets = [sheet];
    floatingButton = document.createElement("button");
    floatingButton.type = "button";
    shadow.append(floatingButton);

    let suppressClick = false;
    floatingButton.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const { left, top } = floatingHost.getBoundingClientRect();
      suppressClick = false;
      floatingDrag = {
        pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, left, top, moved: false,
      };
      floatingButton.setPointerCapture(event.pointerId);
    });
    floatingButton.addEventListener("pointermove", moveFloatingButton);
    floatingButton.addEventListener("pointerup", (event) => { suppressClick = finishFloatingDrag(event); });
    floatingButton.addEventListener("pointercancel", finishFloatingDrag);
    floatingButton.addEventListener("click", (event) => {
      // 페이지 스크립트가 만든 클릭으로 API 비용이 발생하지 않도록 실제 사용자 입력만 허용함.
      if (!event.isTrusted) return;
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      toggleTranslation();
    });

    renderFloatingButton();
    document.documentElement.appendChild(floatingHost);
    placeFloatingButton();
  }

  // ── 팝업 → 콘텐츠 스크립트 메시지 처리 ──────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "start-translation") {
      startTranslation();
      sendResponse({ ok: true });
    } else if (msg?.type === "stop-translation") {
      stopTranslation();
      showToast(t("toastStopped"), "info");
      sendResponse({ ok: true });
    } else if (msg?.type === "get-status") {
      // 팝업이 현재 페이지의 번역 세션 활성 여부를 조회함.
      sendResponse({ ok: true, active });
    } else if (msg?.type === "ping") {
      sendResponse({ ok: true });
    }
    return false;
  });
})();
