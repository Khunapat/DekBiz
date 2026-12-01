import test from 'node:test';
import assert from 'node:assert/strict';
import { samples } from '../scripts/samples.mjs';

// LINE's own limits (validate-cards.mjs asks LINE for the real check at setup).
test('every card stays inside LINE limits', () => {
  for (const { title, message } of samples()) {
    const json = JSON.stringify(message);
    assert.ok(json.length < 30_000, `${title}: ${json.length} bytes`);
    assert.ok(message.altText?.length <= 400 || message.type === 'text', `${title}: altText`);
    JSON.stringify(message, (k, v) => {
      if (v && typeof v === 'object' && ['postback', 'message', 'uri', 'datetimepicker'].includes(v.type) && 'label' in v) {
        assert.ok(v.label.length <= 20, `${title}: label "${v.label}" too long`);
      }
      if (k === 'data' && typeof v === 'string') assert.ok(v.length <= 300, `${title}: postback data`);
      if (k === 'contents' && Array.isArray(v) && message.contents?.type === 'carousel' && v === message.contents.contents) assert.ok(v.length <= 12);
      return v;
    });
    assert.doesNotMatch(json, /@[\w.-]+\.(com|net)|\b0\d{8,9}\b/, `${title}: no emails or phone numbers`);
  }
});
