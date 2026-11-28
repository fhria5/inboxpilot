// Gemini adapter v2: JSON-only, 2 attempts, 10s timeout, 8192-char output cap.
// Uses global fetch so tests can stub it. No key -> {ok:false, error:'no_key'}.
export interface GeminiV2Result {
  ok: boolean;
  text?: string;
  error?: string;
}

const MAX_OUTPUT_CHARS = 8192;

export async function callGeminiJson(
  env: { GEMINI_API_KEY?: string; GEMINI_MODEL?: string },
  prompt: string,
): Promise<GeminiV2Result> {
  const key = env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: 'no_key' };
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  let lastError = 'unknown';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 2048, responseMimeType: 'application/json' },
          }),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        lastError = `http_${res.status}`;
        continue;
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text =
        data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') ?? '';
      if (!text) {
        lastError = 'empty_response';
        continue;
      }
      return { ok: true, text: text.slice(0, MAX_OUTPUT_CHARS) };
    } catch (err) {
      lastError = err instanceof Error && err.name === 'AbortError' ? 'timeout' : 'fetch_error';
    }
  }
  return { ok: false, error: lastError };
}

export function parseJsonObject(text: string): unknown | null {
  const cleaned = text.replace(/```json|```/g, '').trim();
  try {
    const parsed: unknown = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
