'use strict';
// ql-ops 单测（计划② Task 4）：parseLocator 纯函数部分。
// CDP 操作体（click/type/wheel/navigate/js/直通 + ref 失效定格文案）由 scripts/ql-ops-smoke.js 钉住。
const { test } = require('node:test');
const assert = require('node:assert');
const { parseLocator } = require('../src/ql-ops');

test('parseLocator：role/css/href 三形态解析正确', () => {
  assert.deepStrictEqual(parseLocator('role:button[name="Click me"]'), { kind: 'role', role: 'button', name: 'Click me' });
  assert.deepStrictEqual(parseLocator('role:link[name="Learn more"]'), { kind: 'role', role: 'link', name: 'Learn more' });
  assert.deepStrictEqual(parseLocator('role:button[name="他说"好""]'), { kind: 'role', role: 'button', name: '他说"好"' });
  assert.deepStrictEqual(parseLocator('css:input[name="q"]'), { kind: 'css', selector: 'input[name="q"]' });
  assert.deepStrictEqual(parseLocator('css:#main > div'), { kind: 'css', selector: '#main > div' });
  assert.deepStrictEqual(parseLocator('href:https://iana.org/help/example-domains'), { kind: 'href', url: 'https://iana.org/help/example-domains' });
  assert.deepStrictEqual(parseLocator('href:?nav=1'), { kind: 'href', url: '?nav=1' });
});

test('parseLocator：非法串 → null', () => {
  const bad = ['', 'foo:bar', 'button', '@21', 'role:button', 'role:button[]', 'role:button[name]',
    'role:[name="x"]', 'role:button[name="x"', 'css:', 'href:'];
  for (const s of bad) assert.strictEqual(parseLocator(s), null, `应为 null: ${JSON.stringify(s)}`);
  assert.strictEqual(parseLocator(null), null);
  assert.strictEqual(parseLocator(undefined), null);
  assert.strictEqual(parseLocator(42), null);
});