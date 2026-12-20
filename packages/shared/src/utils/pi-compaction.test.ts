import { describe, expect, it } from 'bun:test'
import {
  calculateEffectivePiAutoCompactionThresholdTokens,
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionReserveTokensForTrigger,
} from './pi-compaction'

describe('Effective Pi auto-compaction threshold', () => {
  it.each([
    [400_000, 1_000_000, 400_000],
    [400_000, 920_000, 400_000],
    [400_000, 500_000, 400_000],
    [400_000, 200_000, 160_000],
  ])('applies a %i-token trigger to a %i-token context window', (trigger, window, expected) => {
    expect(calculateEffectivePiAutoCompactionThresholdTokens(window, trigger)).toBe(expected)
  })

  it.each([
    [1_000_000, 800_000],
    [920_000, 736_000],
    [500_000, 400_000],
    [200_000, 160_000],
  ])('uses the default 80%% threshold for %i-token context windows', (window, expected) => {
    expect(calculateEffectivePiAutoCompactionThresholdTokens(window)).toBe(expected)
  })
})

describe('Feishu-bound Pi compaction trigger', () => {
  it.each([1_000_000, 200_000, 128_000])('caps bound sessions near 120K for %i context', (window) => {
    const original = calculatePiAutoCompactionReserveTokens(window)
    const reserve = calculatePiAutoCompactionReserveTokensForTrigger(window, original, 120_000)
    expect(reserve).toBe(Math.min(window, Math.max(original, window - 120_000)))
    expect(reserve).toBeLessThanOrEqual(window)
  })

  it('leaves unbound sessions at the original reserve', () => {
    for (const window of [1_000_000, 200_000, 128_000]) {
      const original = calculatePiAutoCompactionReserveTokens(window)
      expect(calculatePiAutoCompactionReserveTokensForTrigger(window, original)).toBe(original)
    }
  })
})
