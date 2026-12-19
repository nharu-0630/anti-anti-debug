import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const sanitizeSource = readFileSync(new URL('../src/sanitize.js', import.meta.url), 'utf8');
const context = vm.createContext({});
vm.runInContext(sanitizeSource, context);
const sanitize = context.__AAD_SANITIZE__;

test('removes a bare debugger statement', () => {
  const { code, removed } = sanitize('debugger;');
  assert.equal(removed, 1);
  assert.equal(code, ';');
});

test('removes debugger inside a function body', () => {
  const { code, removed } = sanitize('function f() { debugger; return 1; }');
  assert.equal(removed, 1);
  assert.equal(new Function(`${code}; return f();`)(), 1);
});

test('keeps if/else valid', () => {
  const { code } = sanitize('if (x) debugger; else y();');
  assert.doesNotThrow(() => new Function('x', 'y', code));
});

test('does not touch string literals', () => {
  const { code, removed } = sanitize('const s = "debugger;"; const t = \'debugger\';');
  assert.equal(removed, 0);
  assert.equal(code, 'const s = "debugger;"; const t = \'debugger\';');
});

test('does not touch comments', () => {
  const { removed } = sanitize('// debugger;\n/* debugger; */\nfoo();');
  assert.equal(removed, 0);
});

test('does not touch template literals but sanitizes expressions', () => {
  const src = 'const s = `debugger ${(() => { debugger; return 2; })()}`;';
  const { code, removed } = sanitize(src);
  assert.equal(removed, 1);
  assert.ok(code.includes('`debugger ${'));
});

test('does not touch regex literals', () => {
  const { code, removed } = sanitize('const re = /debugger;/g;');
  assert.equal(removed, 0);
  assert.equal(code, 'const re = /debugger;/g;');
});

test('division is not mistaken for a regex', () => {
  const { code, removed } = sanitize('const q = a / b; debugger;');
  assert.equal(removed, 1);
  assert.ok(code.startsWith('const q = a / b;'));
});

test('property access and object keys named debugger are kept', () => {
  const { removed } = sanitize('obj.debugger(); const o = { debugger: 1 };');
  assert.equal(removed, 0);
});

test('identifiers containing debugger are kept', () => {
  const { removed } = sanitize('mydebugger(); debuggerCount++;');
  assert.equal(removed, 0);
});

test('multiple statements', () => {
  const { removed } = sanitize('debugger; foo(); debugger');
  assert.equal(removed, 2);
});
