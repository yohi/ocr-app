import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePromptBudget, DEFAULT_MAX_PROMPT_BYTES } from './ocr-prompt-budget.mjs';

test('prompt budget distinguishes characters from UTF-8 bytes', () => {
  assert.equal(DEFAULT_MAX_PROMPT_BYTES, 60000);
  const ascii = 'a'.repeat(100);
  const unicode = '日'.repeat(100);
  const a = validatePromptBudget({ prompt: ascii, maxChars: 1000, maxBytes: 1000 });
  const u = validatePromptBudget({ prompt: unicode, maxChars: 1000, maxBytes: 1000 });
  assert.equal(a.ok, true);
  assert.equal(a.chars, 100);
  assert.equal(a.bytes, 100);
  assert.equal(u.chars, 100);
  assert.equal(u.bytes, 300);
  assert.equal(u.ok, true);
  assert.equal(validatePromptBudget({ prompt: unicode, maxChars: 1000, maxBytes: 200 }).ok, false);
});

test('JSON escaping increases the measured size', () => {
  const raw = 'line\n'.repeat(10);
  const serialized = JSON.stringify({ diff: raw });
  const result = validatePromptBudget({ prompt: serialized, maxChars: 50, maxBytes: 1000 });
  assert.equal(result.ok, false);
  assert.ok(result.chars > raw.length);
});

test('prompt at the exact limit passes and one over fails', () => {
  const exact = validatePromptBudget({ prompt: 'x'.repeat(300), maxChars: 300, maxBytes: 300 });
  const over = validatePromptBudget({ prompt: 'x'.repeat(301), maxChars: 300, maxBytes: 300 });
  assert.equal(exact.ok, true);
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'PROMPT_TOO_LARGE');
});

test('default 60,000-byte cap handles CJK and escaped JSON at exact boundaries', () => {
  const exactCjk = '界'.repeat(20_000);
  const overCjk = `${exactCjk}界`;
  assert.equal(Buffer.byteLength(exactCjk, 'utf8'), DEFAULT_MAX_PROMPT_BYTES);
  assert.equal(validatePromptBudget({ prompt: exactCjk }).ok, true);
  assert.equal(validatePromptBudget({ prompt: overCjk }).ok, false);

  const serialized = JSON.stringify({ diff: '<tag>\n"quoted"\t\\path' });
  const exactJson = `${serialized}${'x'.repeat(DEFAULT_MAX_PROMPT_BYTES - Buffer.byteLength(serialized, 'utf8'))}`;
  const overJson = `${exactJson}x`;
  assert.equal(validatePromptBudget({ prompt: exactJson }).bytes, DEFAULT_MAX_PROMPT_BYTES);
  assert.equal(validatePromptBudget({ prompt: exactJson }).ok, true);
  assert.equal(validatePromptBudget({ prompt: overJson }).ok, false);
});
