// Translates text to English with the Google Cloud Translation API (basic v2). Needs GOOGLE_TRANSLATE_API_KEY in the server .env.
const { HttpError } = require("./http-error");

const translate = {
  /** Replaceable in tests. Returns { text, sourceLang }. */
  async call(text) {
    const key = process.env.GOOGLE_TRANSLATE_API_KEY;
    if (!key) throw new HttpError(503, "Translation isn't set up yet. Add GOOGLE_TRANSLATE_API_KEY to the server settings.");
    let res;
    try {
      res = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(key)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q: text, target: "en", format: "text" }), signal: AbortSignal.timeout(10000),
      });
    } catch { throw new HttpError(502, "Couldn't reach the translation service. Please try again."); }
    if (!res.ok) {
      console.error("[translate] Google responded", res.status, (await res.text().catch(() => "")).slice(0, 300));
      throw new HttpError(502, res.status === 403 || res.status === 400 ? "The translation service refused the request. Check the API key and that Cloud Translation is enabled." : "The translation service had a problem. Please try again.");
    }
    const t = (await res.json())?.data?.translations?.[0];
    if (!t?.translatedText) throw new HttpError(502, "The translation service gave no result.");
    return { text: t.translatedText, sourceLang: t.detectedSourceLanguage || null };
  },
};
module.exports = translate;
