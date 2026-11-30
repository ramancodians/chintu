import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { defineConfig, globalIgnores } from 'eslint/config';

export default defineConfig([
  globalIgnores([
    '**/node_modules/**',
    '**/dist/**',
    '**/build/**',
    '**/coverage/**',
    'backend/generated/**',
  ]),
  js.configs.recommended,
  {
    files: ['**/*.{js,cjs,mjs}'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['backend/**/*.{ts,tsx}', 'packages/**/*.{ts,tsx}', 'shared/**/*.ts'],
    extends: [tseslint.configs.recommended],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // Claude Opus 5.5 is used ONLY by the Self-Improving Agent (Raman 2026-11-30); every other agent stays on DeepSeek.
    files: ['backend/**/*.{ts,tsx}'],
    ignores: ['backend/modules/self-improve/**', 'backend/config/ai-models.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/config/ai-models'],
              importNames: ['selfImproveAgentModel'],
              message: 'Claude Opus 5.5 is reserved for modules/self-improve. Use openRouterModels.text instead.',
            },
            {
              group: ['**/self-improve/model'],
              message: 'The Self-Improving Agent model is private to modules/self-improve.',
            },
          ],
        },
      ],
    },
  },
  {
    // @chintu/core must stay platform-agnostic: no DOM, no browser storage.
    files: ['packages/core/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals['shared-node-browser'] } },
    rules: { 'no-restricted-globals': ['error', 'window', 'document', 'localStorage', 'sessionStorage'] },
  },
]);
