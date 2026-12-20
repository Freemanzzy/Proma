import { describe, expect, it } from 'bun:test'
import {
  CODEX_GPT_56_CONTEXT_WINDOW,
  CODEX_GPT_6_CONTEXT_WINDOW,
  DEFAULT_CONTEXT_WINDOW,
  ONE_MILLION_CONTEXT_WINDOW,
  inferContextWindow,
  supports1MContext,
} from './context-window'

describe('context window inference', () => {
  it('recognizes Gemini 4 and Helium text models as 1M', () => {
    for (const model of ['gemini-4-neon', 'gemini-4-carbon-high', 'gemini-4-hydrogen', 'gemini-4-argon-xhigh', 'gemini-helium-high']) {
      expect(supports1MContext(model)).toBe(true)
      expect(inferContextWindow(model)).toBe(ONE_MILLION_CONTEXT_WINDOW)
    }
  })

  it('does not classify image Gemini SKUs as 1M text models', () => {
    for (const model of ['gemini-4-image', 'gemini-4-imagen', 'nano-banana-image']) {
      expect(supports1MContext(model)).toBe(false)
      expect(inferContextWindow(model)).toBe(DEFAULT_CONTEXT_WINDOW)
    }
  })

  it('uses the measured 920K Codex input windows for GPT-5.6 and GPT-6', () => {
    expect(CODEX_GPT_56_CONTEXT_WINDOW).toBe(920_000)
    expect(CODEX_GPT_6_CONTEXT_WINDOW).toBe(920_000)
    expect(inferContextWindow('gpt-5.6')).toBe(920_000)
    expect(inferContextWindow('gpt-6.1-sol')).toBe(920_000)
    expect(inferContextWindow('gpt-6-astra')).toBe(920_000)
  })

  it('uses the Pi catalog 500K window for Grok 4.5 through 4.7 variants', () => {
    for (const model of ['grok-4.5', 'grok-4.5-fast', 'grok-4.6-mini', 'grok-4.7-thinking']) {
      expect(inferContextWindow(model)).toBe(500_000)
    }
    expect(inferContextWindow('grok-4.50')).toBe(DEFAULT_CONTEXT_WINDOW)
  })

  it('keeps the existing Claude Fable 5 family at 1M', () => {
    expect(inferContextWindow('claude-fable-5-dd-gpt')).toBe(ONE_MILLION_CONTEXT_WINDOW)
  })
})
