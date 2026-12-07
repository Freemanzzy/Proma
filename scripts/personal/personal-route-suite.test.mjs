import { expect, test } from 'bun:test'
import { runRoute, runRouteRestart } from './personal-route-suite.mjs'

test('route suites reject non-fixture roots before browser or filesystem access', async () => {
  const previous = process.env.PROMA_DEV_DATA_DIR_NAME
  try {
    for (const value of [undefined, '.proma', '.proma-dev']) {
      if (value === undefined) delete process.env.PROMA_DEV_DATA_DIR_NAME
      else process.env.PROMA_DEV_DATA_DIR_NAME = value
      for (const run of [runRoute, runRouteRestart]) {
        await expect(run({}, { userAgent: 'desktop' }, {}, {})).rejects.toThrow('requires isolated fixture')
      }
    }
  } finally {
    if (previous === undefined) delete process.env.PROMA_DEV_DATA_DIR_NAME
    else process.env.PROMA_DEV_DATA_DIR_NAME = previous
  }
})
