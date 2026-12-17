import { defineConfig } from 'vitest/config'

// The .spec.ts suite runs on Vitest. tests/xai-quota.node.test.mjs uses node:test and is run
// separately by `npm run test:xai`, so keep it out of Vitest's test discovery.
export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
  },
})
