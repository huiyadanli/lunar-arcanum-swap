import test from 'node:test';
import assert from 'node:assert/strict';
import { readLinkImport } from '../src/lib/link-import.js';

test('读出 Box 码、UID 和来源', () => {
  assert.deepEqual(readLinkImport('#import=J7BG8AK4AALH4&uid=112345678&from=moongazer'),
    { code: 'J7BG8AK4AALH4', uid: '112345678', from: 'moongazer' });
});

test('没有 import 参数时不是导入链接', () => {
  for (const hash of ['', '#', '#/box', '#/me', '#uid=112345678']) assert.equal(readLinkImport(hash), null);
});

test('UID 可省略，不合规的 UID 置空', () => {
  assert.equal(readLinkImport('#import=J7BG8AK4AALH4').uid, '');
  assert.equal(readLinkImport('#import=J7BG8AK4AALH4&uid=123').uid, '');
  assert.equal(readLinkImport('#import=J7BG8AK4AALH4&uid=111111111').uid, '');
});
