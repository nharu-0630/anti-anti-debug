// MAIN-world hook. Registered at document_start for enabled origins only,
// so it runs before any page script and can patch the page's own
// environment (console, Function, timers, event flow).
//
// Feature flags arrive via config/*.js files registered ahead of this
// file; they are read once and deleted so page code cannot see them.
(function () {
  'use strict';
  if (globalThis.__AAD_INSTALLED__) return;
  Object.defineProperty(globalThis, '__AAD_INSTALLED__', {
    value: true,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const config = globalThis.__AAD_CONFIG__ || {};
  delete globalThis.__AAD_CONFIG__;
  const sanitize = globalThis.__AAD_SANITIZE__;
  delete globalThis.__AAD_SANITIZE__;

  // --- detection reporting (picked up by the ISOLATED-world bridge) ---
  const reportCounts = Object.create(null);
  function report(kind) {
    reportCounts[kind] = (reportCounts[kind] || 0) + 1;
    if (reportCounts[kind] > 20) return; // avoid flooding on trap loops
    try {
      globalThis.dispatchEvent(new CustomEvent('aad:detect', { detail: { kind } }));
    } catch {
      // Reporting must never break the page.
    }
  }

  // --- Function.prototype.toString camouflage for patched functions ---
  const nativeToString = Function.prototype.toString;
  const camouflaged = new WeakMap();
  function camouflage(fn, name) {
    camouflaged.set(fn, name);
    try {
      Object.defineProperty(fn, 'name', { value: name, configurable: true });
    } catch {
      // Name is cosmetic; ignore failures.
    }
    return fn;
  }
  function aadToString() {
    const name = camouflaged.get(this);
    if (name !== undefined) return `function ${name}() { [native code] }`;
    return nativeToString.call(this);
  }
  camouflage(aadToString, 'toString');
  Object.defineProperty(Function.prototype, 'toString', {
    value: aadToString,
    writable: true,
    configurable: true,
    enumerable: false,
  });

  // Lock a global/property behind an accessor that ignores assignment
  // attempts instead of throwing in strict mode.
  function lockProperty(target, prop, value, onTamper) {
    try {
      Object.defineProperty(target, prop, {
        get: () => value,
        set: () => {
          if (onTamper) onTamper();
        },
        configurable: false,
        enumerable: true,
      });
    } catch {
      // Some properties are unforgeable; leave them as they are.
    }
  }

  // --- input guard: F12 / DevTools shortcuts / context menu ---
  if (config.input) {
    const isProtectedKey = (e) => {
      const key = e.key || '';
      if (key === 'F12' || e.keyCode === 123) return true;
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return false;
      const upper = key.toUpperCase();
      if (e.shiftKey && (upper === 'I' || upper === 'J' || upper === 'C' || upper === 'K')) {
        return true;
      }
      if (!e.shiftKey && upper === 'U') return true; // view-source
      return false;
    };
    // Capture on window runs before any page handler; stopping
    // propagation keeps the default action (DevTools, menu) intact.
    for (const type of ['keydown', 'keyup', 'keypress']) {
      globalThis.addEventListener(
        type,
        (e) => {
          if (isProtectedKey(e)) {
            e.stopImmediatePropagation();
            if (type === 'keydown') report('protected-input');
          }
        },
        true,
      );
    }
    globalThis.addEventListener(
      'contextmenu',
      (e) => {
        e.stopImmediatePropagation();
        report('contextmenu');
      },
      true,
    );
  }

  // --- selection guard: select / copy / cut / drag blocking ---
  if (config.selection) {
    for (const type of ['selectstart', 'copy', 'cut', 'dragstart']) {
      globalThis.addEventListener(
        type,
        (e) => {
          e.stopImmediatePropagation();
          report('selection-block');
        },
        true,
      );
    }
    const css = '* { user-select: text !important; -webkit-user-select: text !important; }';
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    } catch {
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.textContent = css;
        document.documentElement.appendChild(style);
      });
    }
  }

  // --- console guard: keep the native console, neutralize clear() ---
  if (config.console) {
    const nativeConsole = globalThis.console;
    const methods = [
      'log', 'info', 'warn', 'error', 'debug', 'trace', 'table', 'dir',
      'dirxml', 'group', 'groupCollapsed', 'groupEnd', 'count',
      'countReset', 'assert', 'time', 'timeLog', 'timeEnd', 'profile',
      'profileEnd', 'clear',
    ];
    const noopClear = camouflage(function clear() {
      report('console-clear');
    }, 'clear');
    for (const method of methods) {
      const original = nativeConsole[method];
      if (typeof original !== 'function') continue;
      lockProperty(
        nativeConsole,
        method,
        method === 'clear' ? noopClear : original,
        () => report('console-tamper'),
      );
    }
    lockProperty(globalThis, 'console', nativeConsole, () => report('console-tamper'));

    // Swallow defineProperty/freeze attempts against the console so a
    // page trying to lock in its own replacement does not throw and
    // break its own script.
    const nativeDefineProperty = Object.defineProperty;
    const nativeDefineProperties = Object.defineProperties;
    const isConsoleTarget = (target, prop) =>
      target === nativeConsole || (target === globalThis && prop === 'console');
    const aadDefineProperty = camouflage(function defineProperty(target, prop, descriptor) {
      if (isConsoleTarget(target, prop)) {
        report('console-tamper');
        return target;
      }
      return nativeDefineProperty(target, prop, descriptor);
    }, 'defineProperty');
    const aadDefineProperties = camouflage(function defineProperties(target, descriptors) {
      if (target === nativeConsole) {
        report('console-tamper');
        return target;
      }
      return nativeDefineProperties(target, descriptors);
    }, 'defineProperties');
    Object.defineProperty = aadDefineProperty;
    Object.defineProperties = aadDefineProperties;
    for (const name of ['freeze', 'seal', 'preventExtensions']) {
      const native = Object[name];
      Object[name] = camouflage(function (target) {
        if (target === nativeConsole) {
          report('console-tamper');
          return target;
        }
        return native(target);
      }, name);
    }
  }

  // --- code guard: strip `debugger` from dynamically created code ---
  if (config.code && typeof sanitize === 'function') {
    const NativeFunction = Function;

    function sanitizeArgs(args, kind) {
      if (args.length === 0) return args;
      const last = args[args.length - 1];
      if (typeof last !== 'string') return args;
      const result = sanitize(last);
      if (result.removed > 0) {
        report(kind);
        const copy = [...args];
        copy[copy.length - 1] = result.code;
        return copy;
      }
      return args;
    }

    function wrapFunctionConstructor(NativeCtor, name) {
      const wrapper = camouflage(function (...args) {
        return NativeCtor(...sanitizeArgs(args, 'function-debugger'));
      }, name);
      wrapper.prototype = NativeCtor.prototype;
      try {
        Object.defineProperty(NativeCtor.prototype, 'constructor', {
          value: wrapper,
          writable: false,
          configurable: false,
          enumerable: false,
        });
      } catch {
        // Leave the prototype as-is if it cannot be redefined.
      }
      return wrapper;
    }

    const aadFunction = wrapFunctionConstructor(NativeFunction, 'Function');
    lockProperty(globalThis, 'Function', aadFunction, () => report('code-tamper'));

    // (async function(){}).constructor and friends must not hand out a
    // pristine constructor either.
    const asyncCtor = Object.getPrototypeOf(async function () {}).constructor;
    wrapFunctionConstructor(asyncCtor, 'AsyncFunction');
    const generatorCtor = Object.getPrototypeOf(function* () {}).constructor;
    wrapFunctionConstructor(generatorCtor, 'GeneratorFunction');
    const asyncGeneratorCtor = Object.getPrototypeOf(async function* () {}).constructor;
    wrapFunctionConstructor(asyncGeneratorCtor, 'AsyncGeneratorFunction');

    // Indirect eval only; direct eval cannot be intercepted from here.
    const nativeEval = globalThis.eval;
    const aadEval = camouflage(function aadEvalFn(code) {
      if (typeof code === 'string') {
        const result = sanitize(code);
        if (result.removed > 0) {
          report('eval-debugger');
          return nativeEval(result.code);
        }
      }
      return nativeEval(code);
    }, 'eval');
    lockProperty(globalThis, 'eval', aadEval, () => report('code-tamper'));

    // Timers: a callback whose source contains `debugger` is rebuilt
    // from sanitized source. Closures are lost in that case, which is
    // acceptable for anti-debug callbacks (they are normally
    // self-contained) and errors are swallowed.
    function sanitizeCallback(callback) {
      if (typeof callback === 'string') {
        const result = sanitize(callback);
        if (result.removed > 0) {
          report('timer-debugger');
          return result.code;
        }
        return callback;
      }
      if (typeof callback !== 'function') return callback;
      let source;
      try {
        source = nativeToString.call(callback);
      } catch {
        return callback;
      }
      if (!source.includes('debugger')) return callback;
      const result = sanitize(source);
      if (result.removed === 0) return callback;
      report('timer-debugger');
      try {
        const rebuilt = NativeFunction(`return (${result.code});`)();
        if (typeof rebuilt !== 'function') return callback;
        return function (...args) {
          try {
            return rebuilt.apply(this, args);
          } catch {
            return undefined;
          }
        };
      } catch {
        return function () {};
      }
    }

    for (const name of ['setTimeout', 'setInterval']) {
      const native = globalThis[name];
      const wrapper = camouflage(function (callback, delay, ...rest) {
        return native.call(globalThis, sanitizeCallback(callback), delay, ...rest);
      }, name);
      lockProperty(globalThis, name, wrapper, () => report('code-tamper'));
    }
    if (typeof globalThis.requestAnimationFrame === 'function') {
      const nativeRaf = globalThis.requestAnimationFrame;
      const aadRaf = camouflage(function requestAnimationFrame(callback) {
        return nativeRaf.call(globalThis, sanitizeCallback(callback));
      }, 'requestAnimationFrame');
      lockProperty(globalThis, 'requestAnimationFrame', aadRaf, () =>
        report('code-tamper'),
      );
    }
  }
})();
