/* eslint-env node */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: {
    node: true,
    es2022: true,
  },
  ignorePatterns: ['dist/', 'node_modules/', 'src/generated/', 'insomnia-collection.*'],
  rules: {
    'no-undef': 'off',
    'no-void': ['error', { allowAsStatement: true }],
    'no-var': 'error',
    'prefer-const': 'error',
    eqeqeq: ['error', 'always'],
    'no-mixed-operators': 'error',
    '@typescript-eslint/no-explicit-any': 'error',
    '@typescript-eslint/ban-ts-comment': 'error',
    '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    '@typescript-eslint/explicit-function-return-type': ['error', { allowExpressions: true, allowIIFEs: true, allowTypedFunctionExpressions: true, allowHigherOrderFunctions: true }],
    '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports', fixStyle: 'inline-type-imports' }],
  },
  overrides: [
    {
      // Only the adapters folder may import an AI provider SDK. Everything else depends on the port.
      files: ['src/**/*.ts', 'tests/**/*.ts'],
      excludedFiles: ['src/modules/transaction-extraction/adapters/**/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: ['@google/*'],
                message: 'Provider SDKs are imported only under src/modules/transaction-extraction/adapters/. Depend on TransactionExtractionPort instead.',
              },
            ],
          },
        ],
      },
    },
  ],
};
