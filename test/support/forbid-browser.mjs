// Preloaded ONLY by `npm run test:unit` (node --import, after isolate-state.mjs). Any attempt, inside the test process, to start
// a Chrome/Chromium/Edge/headless-shell executable through child_process throws, so a browser-launching test cannot hide in the
// fast unit suite: move it to test/e2e/ instead. Playwright launches the browser in-process through child_process.spawn, which is
// the path hooked here (spawn, spawnSync, execFile, execFileSync, exec, execSync, fork).
//
// The suite also runs as on a machine without Chrome: fs.existsSync answers false for a browser executable, so a unit test that
// passes only where Chrome is installed (through the rendered UI check's browser lookup) fails everywhere.
//
// Limit: in-process only. It is deliberately not propagated to child processes through NODE_OPTIONS, because that changes the child
// environment/options that many tests assert on (an earlier probe that did so broke 18 files). A browser started by a CLI child that
// a test spawns is therefore not caught here.
//
// Matching: a direct call (spawn/spawnSync/execFile/execFileSync, and fork's options.execPath) names one executable, so the whole
// argument's basename is matched (spaces in a path are not separators). A shell call (exec/execSync, or any call with `shell: true`)
// takes a command line, so only its leading program, with single or double quotes honoured, is matched: `echo /tmp/chrome` is fine.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { promisify } from 'node:util';

const BROWSER =
  /^(google-chrome(-stable|-beta)?|chrome|chromium(-browser)?|chrome-headless-shell|headless_shell|msedge|microsoft-edge(-stable)?)(\.exe)?$/i;
const MESSAGE = 'this test launches a browser; move it to test/e2e/';
// The macOS Chrome binary is named "Google Chrome".
const BROWSER_LEAF = /^google chrome$/i;

const leaf = value => basename(value.replace(/\\/g, '/'));

// A direct executable path or name.
export function isBrowserExecutable(file) {
  return typeof file === 'string' && file !== '' && BROWSER.test(leaf(file.trim()));
}

// The leading program of a shell command line, honouring single and double quotes.
export function leadingProgram(commandLine) {
  if (typeof commandLine !== 'string') return '';
  const text = commandLine.trimStart();
  const quoted = text.match(/^(["'])(.*?)\1/);
  return quoted ? quoted[2] : (text.split(/\s/)[0] ?? '');
}

export function isBrowserCommandLine(commandLine) {
  return isBrowserExecutable(leadingProgram(commandLine));
}

export function assertNotBrowser(file, { shell = false } = {}) {
  if (shell ? isBrowserCommandLine(file) : isBrowserExecutable(file))
    throw new Error(`${MESSAGE} (attempted to start ${file})`);
}

// options object of a call: the first non-array object argument after the file/command.
const optionsOf = args => args.slice(1).find(a => a && typeof a === 'object' && !Array.isArray(a));

const check = {
  spawn: args => assertNotBrowser(args[0], { shell: Boolean(optionsOf(args)?.shell) }),
  exec: args => assertNotBrowser(args[0], { shell: true }),
  fork: args => {
    const execPath = optionsOf(args)?.execPath;
    if (execPath !== undefined) assertNotBrowser(execPath);
  },
};
check.spawnSync = check.execFile = check.execFileSync = check.spawn;
check.execSync = check.exec;

if (!globalThis.__chalkoForbidBrowser) {
  globalThis.__chalkoForbidBrowser = true;
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const original = cp[name];
    const guard = check[name];
    const wrapped = function () {
      guard([...arguments]);
      return Reflect.apply(original, this, arguments);
    };
    // Keep length, util.promisify.custom (exec/execFile) and any other own properties of the original.
    const descriptors = Object.getOwnPropertyDescriptors(original);
    delete descriptors[promisify.custom];
    delete descriptors.prototype;
    Object.defineProperties(wrapped, descriptors);
    const custom = original[promisify.custom];
    if (typeof custom === 'function')
      Object.defineProperty(wrapped, promisify.custom, {
        value: function () {
          guard([...arguments]);
          return Reflect.apply(custom, this, arguments);
        },
      });
    cp[name] = wrapped;
  }
  const existsSync = fs.existsSync;
  fs.existsSync = function (path) {
    const file = typeof path === 'string' ? path : path instanceof URL ? path.pathname : String(path ?? '');
    if (isBrowserExecutable(file) || BROWSER_LEAF.test(leaf(file))) return false;
    return Reflect.apply(existsSync, this, arguments);
  };
  syncBuiltinESMExports();
}
