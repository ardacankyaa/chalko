import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['dist/', 'node_modules/', '.chalko/', 'artifacts/'] },
  js.configs.recommended,
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.node },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // An unused binding is a leftover or a bug; a leading underscore marks one kept on purpose.
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      // An empty catch is how this code says "best effort": the call it guards may fail and nothing depends on it.
      'no-empty': ['error', { allowEmptyCatch: true }],
      eqeqeq: ['error', 'always'],
      'no-var': 'error',
      'prefer-const': 'error',
      // Paths, refs and config strings are checked for control characters on purpose, so a regex names them.
      'no-control-regex': 'off',
    },
  },
  {
    // These modules hand functions to page.evaluate, which runs them in the browser, so both sets of globals apply.
    files: ['src/checks/ui/assertions.mjs', 'src/checks/ui/metrics.mjs', 'src/checks/ui/view.mjs', 'site/**/*.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
];
