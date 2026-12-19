// MAIN-world hook. Registered at document_start for enabled origins only,
// so it runs before any page script and can patch the page's own
// environment (console, Function, timers, event flow).
//
// Feature flags arrive via config/*.js files registered ahead of this
// file; they are read once and deleted so page code cannot see them.
//
// Guards are installed per realm (window). The content script already
// runs in same-origin frames (about:blank/srcdoc/blob included), but
// the detect guard also patches HTMLIFrameElement contentWindow /
// contentDocument getters so a realm the content script did not reach
// is patched before page code can borrow its pristine Function.
(function () {
  'use strict';
  if (globalThis.__AAD_INSTALLED__) return;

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
  function camouflage(fn, name, length) {
    camouflaged.set(fn, name);
    try {
      Object.defineProperty(fn, 'name', { value: name, configurable: true });
      if (typeof length === 'number') {
        Object.defineProperty(fn, 'length', { value: length, configurable: true });
      }
    } catch {
      // Name/length are cosmetic; ignore failures.
    }
    return fn;
  }
  function aadToString() {
    const name = camouflaged.get(this);
    if (name !== undefined) return `function ${name}() { [native code] }`;
    return nativeToString.call(this);
  }
  camouflage(aadToString, 'toString');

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

  function markInstalled(win) {
    try {
      Object.defineProperty(win, '__AAD_INSTALLED__', {
        value: true,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      // Already marked or unforgeable; either way, do not throw.
    }
  }

  // --- input guard: F12 / DevTools shortcuts / context menu ---
  function installInputGuard(win) {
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
      win.addEventListener(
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
    win.addEventListener(
      'contextmenu',
      (e) => {
        e.stopImmediatePropagation();
        report('contextmenu');
      },
      true,
    );
  }

  // --- selection guard: select / copy / cut / drag blocking ---
  function installSelectionGuard(win) {
    for (const type of ['selectstart', 'copy', 'cut', 'dragstart']) {
      win.addEventListener(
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
      const sheet = new win.CSSStyleSheet();
      sheet.replaceSync(css);
      win.document.adoptedStyleSheets = [...win.document.adoptedStyleSheets, sheet];
    } catch {
      win.document.addEventListener('DOMContentLoaded', () => {
        const style = win.document.createElement('style');
        style.textContent = css;
        win.document.documentElement.appendChild(style);
      });
    }
  }

  // --- console probe sanitizing (detect guard) ---
  // DevTools-detection probes log an object whose id/toString/etc. is a
  // getter; the getter fires when DevTools formats the object. Replace
  // such arguments with a safe stand-in before the native method sees
  // them, so the getter never fires.
  const PROBE_PROPS = ['id', 'className', 'toString', 'stack'];
  function isProbeObject(arg) {
    for (const prop of PROBE_PROPS) {
      const descriptor = Object.getOwnPropertyDescriptor(arg, prop);
      if (descriptor && typeof descriptor.get === 'function') return true;
    }
    const tagDescriptor = Object.getOwnPropertyDescriptor(arg, Symbol.toStringTag);
    if (tagDescriptor && typeof tagDescriptor.get === 'function') return true;
    // RegExp with an overridden toString is the classic variant.
    if (Object.prototype.toString.call(arg) === '[object RegExp]') {
      const descriptor = Object.getOwnPropertyDescriptor(arg, 'toString');
      if (descriptor && typeof descriptor.value === 'function') return true;
    }
    return false;
  }
  function sanitizeConsoleArg(arg) {
    if (arg === null || (typeof arg !== 'object' && typeof arg !== 'function')) {
      return arg;
    }
    if (Array.isArray(arg)) {
      let changed = false;
      const copy = arg.map((item) => {
        const sanitized = sanitizeConsoleArg(item);
        if (sanitized !== item) changed = true;
        return sanitized;
      });
      return changed ? copy : arg;
    }
    let probe = false;
    try {
      probe = isProbeObject(arg);
    } catch {
      return arg;
    }
    if (!probe) return arg;
    report('console-probe');
    try {
      if (arg.nodeType === 1 && typeof arg.cloneNode === 'function') {
        return arg.cloneNode(false);
      }
      if (Object.prototype.toString.call(arg) === '[object RegExp]') {
        return new RegExp(arg.source, arg.flags);
      }
    } catch {
      // Fall through to the placeholder.
    }
    return '[probe object removed]';
  }

  // --- console guard: keep the native console, neutralize clear() ---
  function installConsoleGuard(win, { lock, probeWrap }) {
    const nativeConsole = win.console;
    if (!nativeConsole) return;
    const methods = [
      'log', 'info', 'warn', 'error', 'debug', 'trace', 'table', 'dir',
      'dirxml', 'group', 'groupCollapsed', 'groupEnd', 'count',
      'countReset', 'assert', 'time', 'timeLog', 'timeEnd', 'profile',
      'profileEnd', 'clear',
    ];
    const wrappable = new Set([
      'log', 'info', 'warn', 'error', 'debug', 'trace', 'table', 'dir',
      'dirxml', 'group', 'groupCollapsed', 'assert',
    ]);
    const noopClear = camouflage(function clear() {
      report('console-clear');
    }, 'clear');
    for (const method of methods) {
      const original = nativeConsole[method];
      if (typeof original !== 'function') continue;
      let value = original;
      if (method === 'clear' && lock) {
        value = noopClear;
      } else if (probeWrap && wrappable.has(method)) {
        value = camouflage(
          function (...args) {
            return original.apply(nativeConsole, args.map(sanitizeConsoleArg));
          },
          method,
          original.length,
        );
      }
      if (lock) {
        lockProperty(nativeConsole, method, value, () => report('console-tamper'));
      } else if (value !== original) {
        try {
          nativeConsole[method] = value;
        } catch {
          // Leave the method as it is.
        }
      }
    }
    if (!lock) return;
    lockProperty(win, 'console', nativeConsole, () => report('console-tamper'));

    // Swallow defineProperty/freeze attempts against the console so a
    // page trying to lock in its own replacement does not throw and
    // break its own script.
    const RealmObject = win.Object;
    const nativeDefineProperty = RealmObject.defineProperty;
    const nativeDefineProperties = RealmObject.defineProperties;
    const isConsoleTarget = (target, prop) =>
      target === nativeConsole || (target === win && prop === 'console');
    RealmObject.defineProperty = camouflage(function defineProperty(target, prop, descriptor) {
      if (isConsoleTarget(target, prop)) {
        report('console-tamper');
        return target;
      }
      return nativeDefineProperty(target, prop, descriptor);
    }, 'defineProperty');
    RealmObject.defineProperties = camouflage(function defineProperties(target, descriptors) {
      if (target === nativeConsole) {
        report('console-tamper');
        return target;
      }
      return nativeDefineProperties(target, descriptors);
    }, 'defineProperties');
    for (const name of ['freeze', 'seal', 'preventExtensions']) {
      const native = RealmObject[name];
      RealmObject[name] = camouflage(function (target) {
        if (target === nativeConsole) {
          report('console-tamper');
          return target;
        }
        return native(target);
      }, name);
    }
  }

  // --- code guard: strip `debugger` from dynamically created code ---
  function installCodeGuard(win) {
    if (typeof sanitize !== 'function') return;
    const NativeFunction = win.Function;
    try {
      Object.defineProperty(NativeFunction.prototype, 'toString', {
        value: aadToString,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    } catch {
      // Camouflage is best effort.
    }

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
      const wrapper = camouflage(
        function (...args) {
          return NativeCtor(...sanitizeArgs(args, 'function-debugger'));
        },
        name,
        NativeCtor.length,
      );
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
    lockProperty(win, 'Function', aadFunction, () => report('code-tamper'));

    // (async function(){}).constructor and friends must not hand out a
    // pristine constructor either. Evaluate inside the realm to get
    // that realm's intrinsic constructors.
    try {
      const [asyncCtor, generatorCtor, asyncGeneratorCtor] = NativeFunction(
        'return [' +
          'Object.getPrototypeOf(async function () {}).constructor,' +
          'Object.getPrototypeOf(function* () {}).constructor,' +
          'Object.getPrototypeOf(async function* () {}).constructor' +
          '];',
      )();
      wrapFunctionConstructor(asyncCtor, 'AsyncFunction');
      wrapFunctionConstructor(generatorCtor, 'GeneratorFunction');
      wrapFunctionConstructor(asyncGeneratorCtor, 'AsyncGeneratorFunction');
    } catch {
      // Realm intrinsics unavailable; the Function wrapper still applies.
    }

    // Indirect eval only; direct eval cannot be intercepted from here.
    const nativeEval = win.eval;
    const aadEval = camouflage(
      function aadEvalFn(code) {
        if (typeof code === 'string') {
          const result = sanitize(code);
          if (result.removed > 0) {
            report('eval-debugger');
            return nativeEval(result.code);
          }
        }
        return nativeEval(code);
      },
      'eval',
      nativeEval.length,
    );
    lockProperty(win, 'eval', aadEval, () => report('code-tamper'));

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
      const native = win[name];
      const wrapper = camouflage(
        function (callback, delay, ...rest) {
          return native.call(win, sanitizeCallback(callback), delay, ...rest);
        },
        name,
        native.length,
      );
      lockProperty(win, name, wrapper, () => report('code-tamper'));
    }
    if (typeof win.requestAnimationFrame === 'function') {
      const nativeRaf = win.requestAnimationFrame;
      const aadRaf = camouflage(
        function requestAnimationFrame(callback) {
          return nativeRaf.call(win, sanitizeCallback(callback));
        },
        'requestAnimationFrame',
        nativeRaf.length,
      );
      lockProperty(win, 'requestAnimationFrame', aadRaf, () => report('code-tamper'));
    }
  }

  // --- detect guard: window-size spoofing + iframe realm patching ---
  const patchedIframeProtos = new WeakSet();
  function installDetectGuard(win) {
    // Docked-DevTools detection compares outer vs inner size.
    for (const [outer, inner] of [
      ['outerWidth', 'innerWidth'],
      ['outerHeight', 'innerHeight'],
    ]) {
      try {
        Object.defineProperty(win, outer, {
          get: () => win[inner],
          set: () => {},
          configurable: false,
          enumerable: true,
        });
      } catch {
        // Leave the size as it is.
      }
    }

    const proto = win.HTMLIFrameElement && win.HTMLIFrameElement.prototype;
    if (!proto || patchedIframeProtos.has(proto)) return;
    patchedIframeProtos.add(proto);
    for (const prop of ['contentWindow', 'contentDocument']) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, prop);
      if (!descriptor || typeof descriptor.get !== 'function') continue;
      const nativeGet = descriptor.get;
      const wrapper = camouflage(function () {
        const value = nativeGet.call(this);
        try {
          const targetWin = prop === 'contentWindow' ? value : value && value.defaultView;
          if (targetWin) patchRealm(targetWin);
        } catch {
          // Cross-origin or detached frame; nothing to patch.
        }
        return value;
      }, `get ${prop}`);
      try {
        Object.defineProperty(proto, prop, {
          get: wrapper,
          set: descriptor.set,
          configurable: false,
          enumerable: descriptor.enumerable,
        });
      } catch {
        // Leave the getter as it is.
      }
    }
  }

  // --- worker guard ---
  // Workers get a bootstrap prepended to their script: the Worker /
  // SharedWorker constructors are wrapped so the real script is loaded
  // (importScripts / dynamic import / inlined data URL) only after the
  // worker global has been patched the same way as a page realm.
  // Limitations: the worker's location.href is a blob URL, a page CSP
  // that forbids blob: workers will block the wrapped worker, and
  // service workers are not covered.
  function workerBootstrap(opts) {
    'use strict';
    const selfRef = globalThis;
    try {
      Object.defineProperty(selfRef, '__AAD_WORKER__', {
        value: true,
        writable: false,
        configurable: false,
        enumerable: false,
      });
      Object.defineProperty(selfRef, '__AAD_INSTALLED__', {
        value: true,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      // Already marked.
    }
    let channel = null;
    try {
      channel = new BroadcastChannel('aad-detect');
    } catch {
      channel = null;
    }
    const reportWorker = () => {
      try {
        if (channel) channel.postMessage('worker-debugger');
      } catch {
        // Reporting must never break the worker.
      }
    };
    const sanitize =
      typeof opts.sanitizeSource === 'string'
        ? (0, eval)('(' + opts.sanitizeSource + ')')
        : null;
    const lock = (target, prop, value) => {
      try {
        Object.defineProperty(target, prop, {
          get: () => value,
          set: () => {},
          configurable: false,
          enumerable: true,
        });
      } catch {
        // Unforgeable; leave it.
      }
    };

    if (opts.console && selfRef.console) {
      const nativeConsole = selfRef.console;
      for (const method of Object.keys(nativeConsole)) {
        const original = nativeConsole[method];
        if (typeof original !== 'function') continue;
        lock(
          nativeConsole,
          method,
          method === 'clear' ? function clear() {} : original,
        );
      }
      lock(selfRef, 'console', nativeConsole);
    }

    if (opts.code && sanitize) {
      const NativeFunction = selfRef.Function;
      const sanitizeArgs = (args) => {
        if (!args.length || typeof args[args.length - 1] !== 'string') return args;
        const result = sanitize(args[args.length - 1]);
        if (!result.removed) return args;
        reportWorker();
        const copy = [...args];
        copy[copy.length - 1] = result.code;
        return copy;
      };
      const wrapCtor = (NativeCtor) => {
        const wrapper = function (...args) {
          return NativeCtor(...sanitizeArgs(args));
        };
        wrapper.prototype = NativeCtor.prototype;
        try {
          Object.defineProperty(NativeCtor.prototype, 'constructor', {
            value: wrapper,
            writable: false,
            configurable: false,
            enumerable: false,
          });
        } catch {
          // Leave the prototype as-is.
        }
        return wrapper;
      };
      lock(selfRef, 'Function', wrapCtor(NativeFunction));
      try {
        const ctors = NativeFunction(
          'return [Object.getPrototypeOf(async function () {}).constructor,' +
            'Object.getPrototypeOf(function* () {}).constructor,' +
            'Object.getPrototypeOf(async function* () {}).constructor];',
        )();
        for (const ctor of ctors) wrapCtor(ctor);
      } catch {
        // Intrinsics unavailable.
      }
      const nativeEval = selfRef.eval;
      lock(selfRef, 'eval', function aadEvalFn(code) {
        if (typeof code === 'string') {
          const result = sanitize(code);
          if (result.removed) {
            reportWorker();
            return nativeEval(result.code);
          }
        }
        return nativeEval(code);
      });
      const sanitizeCallback = (callback) => {
        if (typeof callback === 'string') {
          const result = sanitize(callback);
          if (result.removed) {
            reportWorker();
            return result.code;
          }
          return callback;
        }
        if (typeof callback !== 'function') return callback;
        let source;
        try {
          source = Function.prototype.toString.call(callback);
        } catch {
          return callback;
        }
        if (!source.includes('debugger')) return callback;
        const result = sanitize(source);
        if (!result.removed) return callback;
        reportWorker();
        try {
          const rebuilt = NativeFunction('return (' + result.code + ');')();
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
      };
      for (const name of ['setTimeout', 'setInterval']) {
        const native = selfRef[name];
        lock(selfRef, name, function (callback, delay, ...rest) {
          return native.call(selfRef, sanitizeCallback(callback), delay, ...rest);
        });
      }
    }

    // Resolve relative importScripts against the original script URL,
    // since this worker's own URL is a blob.
    if (typeof selfRef.importScripts === 'function' && opts.originalUrl) {
      const nativeImportScripts = selfRef.importScripts;
      selfRef.importScripts = function (...urls) {
        return nativeImportScripts(
          ...urls.map((url) => {
            try {
              return new URL(url, opts.originalUrl).href;
            } catch {
              return url;
            }
          }),
        );
      };
    }

    // Nested workers get the same bootstrap.
    if (opts.worker && typeof selfRef.Worker === 'function') {
      const NativeWorker = selfRef.Worker;
      const aadWorker = function (scriptURL, options) {
        try {
          const url = new URL(scriptURL, opts.originalUrl || selfRef.location.href);
          const nestedOpts = { ...opts, originalUrl: url.href };
          const code =
            '(' + opts.bootstrapSource + ')(' + JSON.stringify(nestedOpts) + ');\n' +
            (options && options.type === 'module'
              ? 'await import(' + JSON.stringify(url.href) + ');'
              : 'importScripts(' + JSON.stringify(url.href) + ');');
          const blobUrl = URL.createObjectURL(
            new Blob([code], { type: 'text/javascript' }),
          );
          return new NativeWorker(blobUrl, options);
        } catch {
          return new NativeWorker(scriptURL, options);
        }
      };
      aadWorker.prototype = NativeWorker.prototype;
      lock(selfRef, 'Worker', aadWorker);
    }
  }

  function decodeDataUrl(url) {
    const comma = url.indexOf(',');
    if (comma < 0) return '';
    const meta = url.slice(0, comma);
    const data = url.slice(comma + 1);
    if (/;base64$/i.test(meta)) {
      const binary = atob(data);
      const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    }
    return decodeURIComponent(data);
  }

  function installWorkerGuard(win) {
    // Detection reports from workers arrive over BroadcastChannel;
    // listen only in the top frame to avoid duplicate counts.
    try {
      if (win === win.top && typeof win.BroadcastChannel === 'function') {
        const channel = new win.BroadcastChannel('aad-detect');
        channel.onmessage = (event) => {
          if (event.data === 'worker-debugger') report('worker-debugger');
        };
      }
    } catch {
      // BroadcastChannel unavailable; guard still applies.
    }

    const bootstrapSource = workerBootstrap.toString();
    const wrapConstructor = (NativeCtor, name) => {
      if (typeof NativeCtor !== 'function') return;
      const wrapper = camouflage(function (scriptURL, options) {
        try {
          const url = new URL(scriptURL, win.location.href);
          const opts = {
            sanitizeSource: typeof sanitize === 'function' ? sanitize.toString() : null,
            originalUrl: url.href,
            code: Boolean(config.code),
            console: Boolean(config.console),
            worker: true,
            bootstrapSource,
          };
          let code = `(${bootstrapSource})(${JSON.stringify(opts)});\n`;
          if (url.protocol === 'data:') {
            code += decodeDataUrl(url.href);
          } else if (options && options.type === 'module') {
            code += `await import(${JSON.stringify(url.href)});`;
          } else {
            code += `importScripts(${JSON.stringify(url.href)});`;
          }
          const blobUrl = win.URL.createObjectURL(
            new win.Blob([code], { type: 'text/javascript' }),
          );
          const instance = new NativeCtor(blobUrl, options);
          // Revoke later; revoking immediately can race worker startup.
          win.setTimeout(() => win.URL.revokeObjectURL(blobUrl), 30000);
          return instance;
        } catch {
          return new NativeCtor(scriptURL, options);
        }
      }, name, NativeCtor.length);
      wrapper.prototype = NativeCtor.prototype;
      lockProperty(win, name, wrapper, () => report('code-tamper'));
    };
    wrapConstructor(win.Worker, 'Worker');
    wrapConstructor(win.SharedWorker, 'SharedWorker');
  }

  function installGuards(win) {
    if (config.input) installInputGuard(win);
    if (config.selection) installSelectionGuard(win);
    if (config.console || config.detect) {
      installConsoleGuard(win, { lock: Boolean(config.console), probeWrap: Boolean(config.detect) });
    }
    if (config.code) installCodeGuard(win);
    if (config.detect) installDetectGuard(win);
    if (config.worker) installWorkerGuard(win);
  }

  // Patch a same-origin realm the content script did not run in,
  // before page code can use its pristine intrinsics.
  function patchRealm(win) {
    if (!win || win.__AAD_INSTALLED__) return;
    try {
      // Same-origin check: accessing document throws cross-origin.
      if (!win.document || typeof win.Function !== 'function') return;
    } catch {
      return;
    }
    markInstalled(win);
    report('iframe-realm');
    installGuards(win);
  }

  try {
    Object.defineProperty(Function.prototype, 'toString', {
      value: aadToString,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    // Camouflage is best effort.
  }
  markInstalled(globalThis);
  installGuards(globalThis);
})();
