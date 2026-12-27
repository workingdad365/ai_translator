# AI WebPage Translator

**English** | [한국어](README.ko.md)

A Chrome extension (Manifest V3) that translates the web page you are viewing from any language **into the language you choose**.

It supports **OpenAI**, **Claude**, **Gemini**, **OpenRouter**, and **LLM Gateway** (LiteLLM and similar) as LLM providers, and is designed so that more can be added.

OpenRouter and LLM Gateway use the OpenAI-compatible Chat Completions API, Claude uses Anthropic's **Messages API**, and Gemini uses Google's **Interactions API**.

<img src="screenshot01.en.png" style="width: 30%;" />
<img src="screenshot02.en.png" style="width: 30%;" />
<img src="screenshot03.en.png" style="width: 30%;" />

## Features

- **Target language**: Choose Korean (default), English, Japanese, Chinese (Simplified or Traditional), Spanish, French, German, or Vietnamese at the top of the popup. Text that is already translated does not change, so reload the page after switching languages.
- **UI language**: The popup, floating button, and messages appear in Korean if your browser is set to Korean, and in English otherwise. This is separate from the target language.
- **Runs only when you ask**: Translation starts only when you click **Translate this page** in the popup or the **floating button** on the page. Pages are never translated automatically on load.
- **Floating button**: Appears only on sites (matched by hostname) where you have run a translation from the popup at least once. Click the button at the bottom right of the page to start, and click again to stop. Text that is already translated stays translated. You can drag the button, and its position applies to every page. You can hide it in the settings (shown by default). If an error stops translation, the button shows `Error`; hover over it to see the reason.
- **Visible text first**: Text in the viewport is translated first, and **translation continues as you scroll** (`IntersectionObserver`).
- **Dynamic content**: Content added later, such as by infinite scroll, is detected and translated (`MutationObserver`).
- **Your own API key and model**: Enter them yourself (for example OpenAI `gpt-5.4-mini`, OpenRouter `deepseek/deepseek-v4-flash`, or Gemini `gemini-3.1-flash-lite`).
- **Separate credentials per provider**: The API key and model are saved for each provider and restored when you switch.
- **OpenRouter routing**: Choose default, fastest (`:nitro`), cheapest (`:floor`), or best tool-call quality (`:exacto`) below the model. Your choice is added to the model ID, and suffixes you typed by hand also appear in the list. Changing only the routing keeps the reasoning effort and inference provider. Catalog variants such as `:free` are chosen from the model list and are kept when metadata is fetched. The Batch API suffix `:batch` and retired suffixes are not offered. The price of `:nitro` and `:floor` can vary by service tier.
- **OpenRouter inference provider**: When you choose a model, the extension looks up its endpoints and lists the healthy ones (`status: 0`) by name and slug (for example `groq` or `deepinfra/turbo`). If there is only one, it is selected and the field is disabled. Changing the model clears the previous choice. Your choice is sent as `provider.only`; leave it empty for OpenRouter's automatic routing. Availability also depends on your account's allowed providers and data policy. If the lookup fails, you can still type a slug.
- **Claude**: Enter an Anthropic API key (`sk-ant-...`) and a model name (for example `claude-haiku-4-5`), or use **Fetch models**. Reasoning effort `None` maps to `thinking.type=disabled`, and `Minimal` and `Low` map to `thinking.type=adaptive` with `output_config.effort=low`. Models that do not support this fall back to their default. `Model default` omits the reasoning fields.
- **LLM Gateway**: Use any gateway with an OpenAI-compatible API, such as LiteLLM, by entering its URL. An API key is needed only if the gateway requires one, and reasoning effort is set to the lowest value automatically (see [LLM Gateway setup](#llm-gateway-setup)).
- **Tone (Korean only)**: Shown and applied only when the target language is Korean. Other languages follow the formality and tone of the source. Choose a consistent **plain** (news style) or **polite** (formal) tone for the whole page, or **casual** to keep each speaker's own level of formality. Casual suits general forums such as Reddit and avoids adding profanity or hostile community slang.
- **Reasoning effort**: Reduces the time reasoning models spend thinking before they translate. Choose none (default), minimal, low, or model default. Each provider receives its own format (OpenAI `reasoning_effort`, OpenRouter `reasoning` object, Gemini `generation_config.thinking_level`). Gemini has no fully disabled value, so `None` maps to `minimal`, and the model default is used if the model rejects it.
- **Glossary**: Always translates specific names and terms the way you specify (for example `Sam Altman=샘 올트먼`). A separate glossary is saved for each target language. A glossary from an earlier version becomes the Korean glossary. The built-in default glossary applies only to Korean.
- **Automatic retry**: Temporary errors (network errors, 429, 5xx, empty responses) are retried with exponential backoff, up to 2 times per batch. Permanent errors such as 401 and 403 stop translation. If a request times out, only that batch is skipped, without a retry.
- **Reddit ad buttons excluded**: `advertise-button`, `[data-part="advertise"]`, their descendants, and blocks that contain them are never sent, even if they are recreated.
- **Batch size and character cap**: Set the number of segments per request (1-100, default 10) and the character cap (500-20000, default 1000). A batch ends at whichever limit is reached first. For slow models, smaller values return sooner and reduce the risk of timeouts.
- **Parallel requests**: New paragraphs and retries share one request limit (1-10, default 5). Lower it if you often see 429 errors.
- **No duplicate requests**: Within a session, blocks with the same tag, links, and inner HTML share one request and result. Blocks with protected nodes are excluded. The cache is cleared when translation settings change or the session stops.
- **Speed test**: Sends 5 requests that translate the bundled sample into Korean, whatever the target language, to measure fixed delay, time per character, and parallelism. A short request and a long request measure the delay, then 3 simultaneous requests measure parallelism. Each request can incur API costs. The maximum timeout (300 seconds) is used so that slow local LLMs can be measured too. Results are saved for each combination of provider, gateway URL, inference provider, model, and reasoning effort, and values for the selected "Optimize for" option are applied right away. The completion message on a page is different: it shows session time, including time spent scrolling.
- **Request timeout**: Set how long to wait for each batch (10-300 seconds, default 60). Batches that exceed it keep the original text, and translation continues.
- **Automatic output token limit**: `max_completion_tokens` (OpenAI and OpenRouter), `max_tokens` (Claude), or `generation_config.max_output_tokens` (Gemini) is set in proportion to the batch, with room for reasoning tokens.
- **Gemini structured output**: A JSON Schema with one key per segment is sent as `response_format`. Requests use `store:false` because no conversation state is needed.
- **Debug log**: Prints request and response details to the console (see [Debugging](#debugging)).

## Installation (developer mode)

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** at the top right.
3. Click **Load unpacked** and select this directory (`ai_translator`).

## Usage

1. Click the extension icon in the toolbar.
2. The **Settings** section is open the first time. Enter your **API key** and **model**. Changes are saved automatically, or click **Save settings** to save right away.
   - **Tone** (shown only when the target language is Korean): plain (default), polite, or casual.
   - **Reasoning effort** (default: none): For slow reasoning models, none or minimal gives faster responses. If the model rejects a value, a supported one is used.
   - **Glossary**: Enter one `source=translation` pair per line. The separators `=`, `=>`, `->`, `→`, and tab are supported. Lines that start with `#` are comments.
   - **Optimize for**: Sets batch size, character cap, and parallel requests together. Without a speed test, the values are 10 / 1000 / 5 for perceived speed (default), 15 / 1500 / 3 for balanced, and 30 / 5000 / 2 for lower cost. Saved values that match none of these appear as Custom.
   - With a **speed test** result for the current model, these values are calculated instead. The character cap (in steps of 100, at least 500) is set so that one batch should finish within 4 seconds for perceived speed, 10 for balanced, or 30 for lower cost. Batch size assumes 100 characters per segment. Parallel requests follow the measured parallelism, up to the fixed value for each option. If twice the expected response time, including queueing, exceeds the request timeout, the timeout is raised too.
   - **Batch size**, **character cap**, **parallel requests**, and **request timeout** can also be set by hand.
   - Turn on **Debug log** if you need to diagnose a problem.
3. Choose the language under **Translate to** at the top of the popup (default: Korean).
4. On the page you want to translate, click the extension icon and then **Translate this page**. On sites you have translated before, you can also click the floating button (**Go**).
   - The hostnames of sites you translate are stored only in your browser. Sites translated in an Incognito window are not stored.
   - For tabs that were open before you installed or updated the extension, reload the page to use the floating button.
   - To hide the button, turn off **Floating button** in the settings. To hide it on one site only, click **Remove** next to that site in the list below the setting. Translating the site again adds it back.
5. The visible part is translated first, and the rest follows as you scroll.
6. Progress appears at the bottom right of the page.

## Structure

```
ai_translator/
  manifest.json          # MV3 manifest
  icons/                 # Extension icons (SVG sources are in store/)
  popup.html             # Popup UI (translate button and settings)
  popup.js               # Popup logic (saves settings, starts translation)
  styles.css             # Popup styles
  _locales/              # UI text (ko, en)
  src/
    background.js        # Service worker (relays LLM API calls, reads settings)
    content.js           # Content script (collects and replaces text, viewport detection, floating button)
    i18n.js              # UI text lookup for the service worker
    providers/
      openai-compatible.js  # Shared OpenAI-compatible logic (prompt and fetch)
      openai.js             # OpenAI provider (endpoint wrapper)
      claude.js             # Claude Messages API provider
      openrouter.js         # OpenRouter provider (endpoint wrapper)
      gemini.js             # Gemini Interactions API provider
      gateway.js            # LLM Gateway provider (user-defined URL)
  speed_test.txt         # Sample text for the speed test
  scripts/package.mjs    # Builds the ZIP for the Chrome Web Store
  store/                 # Privacy policy, Web Store listing materials, and icon sources
  tests/                 # Unit tests
```

### How it works

1. The popup's translate button sends a `start-translation` message to `content.js` in the active tab. The floating button starts translation directly in `content.js`.
2. `content.js` groups the HTML of block elements in the viewport (paragraphs, headings, list items, and so on) into batches and sends `translate-batch` requests to `background.js`.
3. `background.js` calls the selected provider with the saved settings and returns the translations.
4. `content.js` sanitizes the translated HTML and applies it to the original blocks. Links and inline formatting are kept.

> API calls are made in the service worker to avoid the page's CSP restrictions and to keep the API key out of the page context.

## Development

```
npm run check      # Syntax check
npm test           # Unit tests
npm run package    # Check, test, then build the Web Store ZIP (committed files only)
```

## Adding a provider

For an OpenAI-compatible (Chat Completions) API, use `createTranslator` from `openai-compatible.js` and specify the endpoint (see `openrouter.js`). For other APIs, implement `translateSegments({ apiKey, model, segments, targetLang, tone, glossary, reasoningEffort, timeoutMs, debug })` yourself and return an array of translations with the same length and order as the input. `gemini.js` is an example.

1. Create a file in `src/providers/` that exports `translateSegments`. If the API is OpenAI-compatible, reuse `createTranslator({ endpoint, label, extraHeaders })`.
2. Add it to the `PROVIDERS` registry in `src/background.js`.
3. Add an option to the provider `<select>` in `popup.html`, and register its key and input hints in `AVAILABLE_PROVIDERS` and `PROVIDER_META` in `popup.js`.
4. Add the API domain to `host_permissions` in `manifest.json`, because the service worker calls the endpoint.

> API keys and models are stored in `chrome.storage.local` as `credentials[provider] = { apiKey, model }` (plus `baseUrl` for LLM Gateway). Values in the old single format (top-level `apiKey` and `model`) are moved to the OpenAI credentials automatically.

## Adding a language

- **Target language**: Add the same code to `TARGET_LANGUAGES` in `openai-compatible.js` and to the `target-lang` options in `popup.html`.
- **UI language**: Add `_locales/<language>/messages.json`. Every language must have the same keys and `$1`-style placeholders.

## LLM Gateway setup

1. Under **AI service**, choose **LLM Gateway (LiteLLM, etc.)**.
2. Enter the **gateway URL** (for example `https://litellm.example.com/v1` or `http://localhost:4000`). If you omit the path, `/v1` is added. If you include `/chat/completions`, it is removed.
3. If the gateway requires authentication, enter an **API key** (for example a LiteLLM virtual key). If you leave it empty, no `Authorization` header is sent.
4. Choose a model with **Fetch models**, or type a model name registered on the gateway.

- Access is requested only for the host you entered, when you fetch models, translate, or run a speed test. If the permission prompt closes the popup, allow access and try again. The floating button cannot request permission, so run a translation from the popup once after you add or change the URL.
- Reasoning effort is requested as `none`. If that is rejected, the lowest supported value named in the error is used. If the error names none, `minimal`, `low`, and then no parameter are tried in order. If the gateway silently ignores the value, the model may reason at its default level.
- `http://` URLs send your API key and page content unencrypted. Use them only for local or trusted internal networks.

## Debugging

How to find the cause when translation fails intermittently, especially with OpenRouter:

1. Turn on **Debug log** in the settings. Request and response details are printed to the console.
2. **Service worker console** (most important): open `chrome://extensions`, then click **service worker** on the extension card to open DevTools.
   - `[ai_translator ...] [background/handleTranslate] ...` and the provider logs show requests, elapsed time, the routed model (`routedModel` and `provider`), and rate limit headers.
   - The **Network** tab shows the actual status code and response body of `chat/completions` or Gemini `v1beta/interactions` requests.
3. **Page console** (F12): `content.js` logs each batch it sends and applies, and any errors. Error messages on the page stay until you click them.

If the model's JSON cannot be repaired or its output is cut off, the affected blocks are requested once more. Multiple blocks are split into two batches. A single HTML block is sent whole, even above the character cap, to keep its structure. If the retry also fails, the original text is kept and translation continues. Within a session, an element whose source has not changed is not requested again. Provider errors such as authentication failure, insufficient credit, or server outages stop translation once retries are used up.

Error messages include diagnostic information:

| Message | Meaning |
|---------|---------|
| `... API error (429): ...` | Rate limit or credit exceeded. Try again later |
| `... API error (401/403)` | API key or permission problem |
| `... API error (400)` | Wrong model name (OpenRouter slug) or invalid request format |
| `... API returned HTML instead of JSON (HTTP ...)` | An API gateway or WAF returned a block or maintenance page. Check the debug log and the response body in the Network tab |
| `failed to parse model response as JSON: <source>` | The model did not return valid JSON, possibly because it does not support `response_format`. Try another model |
| `failed to parse model response as JSON: (empty content)` | Empty response (routing failure, timeout, and so on) |
| `network error: ...` | Network error or missing `host_permissions` |

> OpenRouter routes each request to an upstream model or provider, so a slug that does not follow JSON reliably can succeed and fail in turn. Check `routedModel` in the debug log and switch to a model with stable JSON output.

### Mismatched segment counts

Segments are sent and received as an **object with index keys** (`{"segments": {"0": "...", ...}}`). Even if the model merges or drops fragments such as link text, results are matched to the source by key, so the whole batch is not discarded. Only missing segments keep the original text. The debug log shows the count as `filled N/M segments with original text`. If a segment often stays untranslated, it is probably split into many small inline elements such as links.

Small models do not always follow the requested schema, so several shapes are accepted: with or without the wrapper (`{"translations": {...}}` or `{"0": ...}`), and objects or arrays. The error `response has no usable translations` appears only if none of these match.

### Models without response_format (json_object) support

Some models, such as some routed through Novita, reject `response_format: json_object` with a 400 error (`does not support 'json_object' response format`). The request is then **retried without that field**, which usually works because the prompt already asks for JSON. The result is remembered per model, so later batches omit the field from the start. The debug log shows the current state as `response_format=json_object|none`.

### When a slow model takes a long time

For slow models, OpenRouter sends blank lines to keep the connection alive and then delivers the finished JSON all at once. Blank lines growing in the Network tab are therefore a **processing delay**, not a broken response.

- When a request reaches the timeout (default 60 seconds), that batch is skipped without a red error message. The debug log shows how many blocks and characters were sent. You can raise the timeout in the settings.
- Translating a whole page takes many batches. Raising **parallel requests** (default 5) keeps delays from adding up, and a faster model or a **smaller batch size** also helps. Too many parallel requests can cause more 429 errors.
- **If a reasoning model is the cause**, much of the delay may be thinking before translation. Set **reasoning effort** to none or minimal. The debug log shows the value actually sent as `reasoning=`, including any fallback, and `reasoning_tokens` in the response shows how much reasoning took place. Supported values differ by model, so a rejected value is replaced by the lowest supported one.

### Retry and timeout defaults

These are constants at the top of `src/providers/openai-compatible.js`.

| Constant | Default | Meaning |
|----------|---------|---------|
| `DEFAULT_REQUEST_TIMEOUT_MS` | 60000 | Default request timeout per batch (ms). The value in the settings (in seconds) takes priority |
| `MAX_RETRIES` | 2 | Extra attempts after the first |
| `RETRY_BASE_DELAY_MS` | 1000 | Base delay for exponential backoff (ms). Actual delay = BASE x 2^(retry - 1) + jitter. For 429, the `Retry-After` header takes priority |
| `OUTPUT_TOKENS_PER_CHAR` | 1.3 | Expected output tokens per input character (conservative) |
| `MAX_TOKENS_BUFFER` | 3000 | Extra room for reasoning and safety |
| `MAX_TOKENS_FLOOR` | 2000 | Lower limit for the calculated `max_completion_tokens` |
| `MAX_TOKENS_CEILING` | 64000 | Upper limit for the calculated `max_completion_tokens` |

> For GPT-5 models, `max_completion_tokens` covers **output tokens plus reasoning tokens**. If it is too low, reasoning can use up the budget and cut off the translation, so `MAX_TOKENS_BUFFER` is generous. A ceiling is applied because values above a model's output limit can be rejected.

## Limitations and notes

- The extension does not work on pages where content scripts cannot run, such as `chrome://` pages and the Chrome Web Store.
- If a tab has no content script or has lost its connection, for example because it was open before an install or update, the script is injected again when you start translation from the popup (this uses the `scripting` permission). The page is not reloaded, so your input and scroll position are kept.
- If page scripts render the DOM again, translations are reapplied automatically, but some page structures may revert to the original text.
- API keys are stored unencrypted in `chrome.storage.local`, on your device only.
- Only a small set of model parameters is sent (model, messages, output format, output token limit, and reasoning effort). Optional parameters that a model rejects are dropped and the request is retried, which keeps newer models compatible.
