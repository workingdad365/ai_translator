# AI WebPage Translator Privacy Policy

**English** | [한국어](privacy-policy.ko.md)

Operator: workingdad365

## 1. Scope

This policy covers how the Chrome extension 'AI WebPage Translator' handles data. Data handled by the external AI service you choose is also subject to that service's terms and privacy policy.

## 2. Information handled and why

- API keys: used to authenticate with the AI service you choose.
- Model, inference provider, gateway URL, target language, tone, glossaries, and request settings: used to select a model and to control translation quality and speed.
- Web page content: text and HTML fragments from pages where you start a translation are used to translate them. Fragments can include link URLs and HTML attributes. If a page contains personal or sensitive information, that information can be included in translation requests.
- Translation results and token usage: used to display translations and to run the speed test.

## 3. Data sent to external services

A translation request contains the content to translate, translation instructions, your glossary, and settings for the selected model. Your API key is sent to the service you choose for authentication. The built-in API endpoints use HTTPS. LLM Gateway uses the URL you enter. If you enter an http:// URL, your API key and the content to translate are sent unencrypted.

| Service | Destination |
| --- | --- |
| OpenAI | api.openai.com |
| Claude / Anthropic | api.anthropic.com |
| Gemini / Google | generativelanguage.googleapis.com |
| OpenRouter | openrouter.ai and the upstream model providers it routes to |
| LLM Gateway | The gateway URL you enter and the model providers that gateway connects to |

When you fetch a model list, a request with the necessary authentication is sent to the service you chose. The extension may also look up inference providers for OpenRouter models. The speed test sends translation requests using sample text bundled with the extension, not web page content.

## 4. Local storage and deletion

API keys and settings are stored in chrome.storage.local. The extension does not sync settings through chrome.storage.sync. API keys are not separately encrypted.

To decide where to show the floating button, the extension stores the hostnames (for example, example.com) of sites where you run a translation in chrome.storage.local. It does not store full page URLs or visit times, and it does not store sites translated in an Incognito window. This list is not sent anywhere, and you can remove individual sites from it in the settings.

Page state and caches used for translation are kept in memory while the extension runs. You can change saved values in the settings, or remove the extension to delete its local data. Retention and deletion of data already sent to an external AI service follow that service's policies and your account settings.

## 5. Debug log

If you turn on debug mode, the text being translated, errors, and parts of responses may be written to your browser's developer console. Debug logs can contain page content, so take care when sharing them. The extension's code contains no analytics or advertising tracking SDK and does not send logs to any collection server.

## 6. How data is used

The extension connects to the OpenAI, Anthropic, Google, and OpenRouter APIs, or to a gateway you enter yourself. It requests gateway access only for the host you enter. It does not use a developer-operated proxy server as a default destination. User data is handled only to provide translation and related settings and features. It is not used for advertising, sold, or used to determine creditworthiness or for lending. Data is sent externally only to the translation service you choose, in order to provide the feature.

## 7. Contact

Support page: https://github.com/workingdad365/ai_translator/issues

Support and privacy email: workingdad365@gmail.com

Do not post API keys or personal page content in public issues.
