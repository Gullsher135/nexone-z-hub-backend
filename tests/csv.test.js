import test from 'node:test';
import assert from 'node:assert/strict';
import { csvEscape } from '../src/utils/helpers.js';

test('csv: plain values and quoting still work', () => {
  assert.equal(csvEscape('hello'), 'hello');
  assert.equal(csvEscape('a,b'), '"a,b"');
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
  assert.equal(csvEscape(null), '');
  assert.equal(csvEscape(42), '42');
});

test('csv: formulas are neutralised, ordinary numbers and phone numbers are left alone', () => {
  assert.equal(csvEscape('=1+1'), "'=1+1");
  assert.equal(csvEscape('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvEscape('+cmd|calc'), "'+cmd|calc");
  assert.equal(csvEscape('-cmd'), "'-cmd");
  assert.equal(csvEscape('=HYPERLINK("http://x","y")'), '"\'=HYPERLINK(""http://x"",""y"")"');
  assert.equal(csvEscape('-5'), '-5');
  assert.equal(csvEscape(-12.5), '-12.5');
  assert.equal(csvEscape('+92 300 1234567'), '+92 300 1234567');
  assert.equal(csvEscape('-'), '-');
});
