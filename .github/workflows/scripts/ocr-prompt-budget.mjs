// Conservative operational cap derived from the observed ~78KB truncation in
// run 46802146850. This is a safety budget, not a claim about a model limit.
export const DEFAULT_MAX_PROMPT_BYTES = 60_000;

export function validatePromptBudget({
  prompt, maxChars = Number.MAX_SAFE_INTEGER, maxBytes = DEFAULT_MAX_PROMPT_BYTES,
} = {}) {
  if (typeof prompt !== 'string') {
    return { ok: false, chars: 0, bytes: 0, reason: 'PROMPT_INVALID' };
  }
  const chars = Array.from(prompt).length;
  const bytes = Buffer.byteLength(prompt, 'utf8');
  const ok = chars <= maxChars && bytes <= maxBytes;
  return { ok, chars, bytes, reason: ok ? null : 'PROMPT_TOO_LARGE' };
}
