import obsidianmd from 'eslint-plugin-obsidianmd';

// Use a non-default filename so root ESLint never loads this nested config.
// Run from the repository root so manifest rules and the TypeScript project
// both refer to the plugin. The review tools have their own ESLint peer range.
export default [
  ...obsidianmd.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: process.cwd() }
    }
  }
];
