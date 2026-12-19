// Removes `debugger` statements from a code string.
//
// A plain regex would also rewrite `debugger` inside string literals,
// comments, template literals and regex literals, so this is a small
// scanner that tracks those contexts. It is not a full parser: regex
// literal vs division is decided by the previous significant token,
// which covers the cases anti-debug snippets actually use.
//
// Loaded as a MAIN-world content script before hook.js; hook.js reads
// globalThis.__AAD_SANITIZE__ and deletes it before page code runs.
// The function is self-contained (no closure dependencies) so hook.js
// can embed its source into worker bootstraps via Function#toString.
(function () {
  'use strict';

  function sanitizeDebugger(code) {
    const REGEX_ALLOWED_AFTER = new Set([
      '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';',
      '+', '-', '*', '%', '<', '>', '^', '~',
    ]);
    const REGEX_ALLOWED_AFTER_WORD = new Set([
      'return', 'typeof', 'case', 'delete', 'void', 'in', 'instanceof',
      'new', 'throw', 'else', 'do', 'yield', 'await',
    ]);
    const IDENT_START = /[A-Za-z_$]/;
    const IDENT_PART = /[A-Za-z0-9_$]/;
    let out = '';
    let removed = 0;
    let i = 0;
    // mode: code | single | double | template | lineComment | blockComment | regex | regexClass
    let mode = 'code';
    // Stack of code frames; a frame with templateExpr=true was entered
    // through `${` inside a template literal.
    const frames = [{ braces: 0, templateExpr: false }];
    let lastSignificant = null; // last non-space char emitted in code mode
    let lastWord = null; // last identifier emitted in code mode

    const frame = () => frames[frames.length - 1];

    while (i < code.length) {
      const ch = code[i];
      const next = code[i + 1] || '';

      if (mode === 'single' || mode === 'double') {
        out += ch;
        if (ch === '\\') {
          out += next;
          i += 2;
          continue;
        }
        if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"')) {
          mode = 'code';
          lastSignificant = ch;
          lastWord = null;
        }
        i++;
        continue;
      }

      if (mode === 'template') {
        if (ch === '\\') {
          out += ch + next;
          i += 2;
          continue;
        }
        if (ch === '`') {
          out += ch;
          mode = 'code';
          lastSignificant = ch;
          lastWord = null;
          i++;
          continue;
        }
        if (ch === '$' && next === '{') {
          out += '${';
          frames.push({ braces: 0, templateExpr: true });
          mode = 'code';
          lastSignificant = '{';
          lastWord = null;
          i += 2;
          continue;
        }
        out += ch;
        i++;
        continue;
      }

      if (mode === 'lineComment') {
        out += ch;
        if (ch === '\n') mode = 'code';
        i++;
        continue;
      }

      if (mode === 'blockComment') {
        out += ch;
        if (ch === '*' && next === '/') {
          out += next;
          i += 2;
          mode = 'code';
          continue;
        }
        i++;
        continue;
      }

      if (mode === 'regex' || mode === 'regexClass') {
        out += ch;
        if (ch === '\\') {
          out += next;
          i += 2;
          continue;
        }
        if (mode === 'regex' && ch === '[') mode = 'regexClass';
        else if (mode === 'regexClass' && ch === ']') mode = 'regex';
        else if (mode === 'regex' && ch === '/') {
          mode = 'code';
          lastSignificant = '/';
          lastWord = null;
        }
        i++;
        continue;
      }

      // mode === 'code'
      if (ch === "'" || ch === '"') {
        mode = ch === "'" ? 'single' : 'double';
        out += ch;
        i++;
        continue;
      }
      if (ch === '`') {
        mode = 'template';
        out += ch;
        i++;
        continue;
      }
      if (ch === '/' && next === '/') {
        mode = 'lineComment';
        out += '//';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        mode = 'blockComment';
        out += '/*';
        i += 2;
        continue;
      }
      if (ch === '/') {
        const regexAllowed =
          lastSignificant === null ||
          REGEX_ALLOWED_AFTER.has(lastSignificant) ||
          (lastWord !== null && REGEX_ALLOWED_AFTER_WORD.has(lastWord));
        if (regexAllowed) mode = 'regex';
        out += ch;
        lastSignificant = '/';
        lastWord = null;
        i++;
        continue;
      }
      if (ch === '{') {
        frame().braces++;
        out += ch;
        lastSignificant = ch;
        lastWord = null;
        i++;
        continue;
      }
      if (ch === '}') {
        if (frame().braces > 0) {
          frame().braces--;
        } else if (frame().templateExpr) {
          frames.pop();
          mode = 'template';
        }
        out += ch;
        lastSignificant = ch;
        lastWord = null;
        i++;
        continue;
      }
      if (IDENT_START.test(ch)) {
        let j = i + 1;
        while (j < code.length && IDENT_PART.test(code[j])) j++;
        const word = code.slice(i, j);
        if (word === 'debugger' && lastSignificant !== '.') {
          // Object key ({debugger: 1}) is not a statement.
          let k = j;
          while (k < code.length && /\s/.test(code[k])) k++;
          if (code[k] !== ':') {
            removed++;
            out += ';';
            // Swallow one following semicolon; the ';' above keeps
            // constructs like `if (x) debugger; else ...` valid.
            if (code[k] === ';') j = k + 1;
            lastSignificant = ';';
            lastWord = null;
            i = j;
            continue;
          }
        }
        out += word;
        lastSignificant = word[word.length - 1];
        lastWord = word;
        i = j;
        continue;
      }

      out += ch;
      if (!/\s/.test(ch)) {
        lastSignificant = ch;
        lastWord = null;
      }
      i++;
    }

    return { code: out, removed };
  }

  globalThis.__AAD_SANITIZE__ = sanitizeDebugger;
})();
