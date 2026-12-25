// eslint.config.js
// configure ESLint for TypeScript, JavaScript, and comment rules
import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'
import prettierConfig from 'eslint-config-prettier'
import localRules from './eslint-rules/index.js'

const languageOptions = {
  ecmaVersion: 'latest',
  globals: globals.node,
}

const commentRules = {
  'ggfincke/file-header': 'error',
  'ggfincke/comment-tags': 'error',
  'ggfincke/plain-comment-case': 'error',
  'ggfincke/block-doc-comments': 'error',
  'ggfincke/no-unicode-arrow': 'error',
  'no-inline-comments': [
    'error',
    {
      ignorePattern: '^\\s*(?:eslint(?:-disable)?|@ts-|istanbul|c8\\b|v8\\b)',
    },
  ],
}

const plugins = {
  ggfincke: localRules,
}

export default defineConfig([
  // exclude nested worktrees, build output, reference projects & git-excluded local notes
  globalIgnores(['.claude', 'dist', 'reference', 'dev-docs']),
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      prettierConfig,
    ],
    languageOptions,
    plugins,
  },
  {
    files: ['**/*.{js,jsx,mjs,cjs}'],
    extends: [js.configs.recommended, prettierConfig],
    languageOptions: {
      ...languageOptions,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins,
  },
  {
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    plugins,
    rules: commentRules,
  },
])
