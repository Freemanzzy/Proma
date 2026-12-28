import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PersonalAppErrorBoundary, PersonalPanelErrorBoundary } from './PersonalErrorBoundary'

describe('PersonalErrorBoundary', () => {
  test('PersonalAppErrorBoundary renders children when healthy and derives error state cleanly', () => {
    const html = renderToStaticMarkup(
      <PersonalAppErrorBoundary>
        <div>healthy-app</div>
      </PersonalAppErrorBoundary>,
    )
    expect(html).toContain('healthy-app')

    const derived = PersonalAppErrorBoundary.getDerivedStateFromError(new TypeError('root crash'))
    expect(derived).toEqual({
      hasError: true,
      errorName: 'TypeError',
      errorMessage: 'root crash',
    })

    const instance = new PersonalAppErrorBoundary({ children: <div>ok</div> })
    instance.state = derived
    const fallbackHtml = renderToStaticMarkup(instance.render() as React.ReactElement)
    expect(fallbackHtml).toContain('data-personal-error-boundary="app"')
    expect(fallbackHtml).toContain('Proma 界面渲染异常')
    expect(fallbackHtml).toContain('TypeError: root crash')
    expect(fallbackHtml).toContain('尝试恢复界面')
    expect(fallbackHtml).toContain('重新加载窗口')
  })

  test('PersonalPanelErrorBoundary renders isolated fallback for sidebar/right panel', () => {
    const html = renderToStaticMarkup(
      <PersonalPanelErrorBoundary boundary="left-sidebar" label="侧边栏">
        <div>sidebar-ok</div>
      </PersonalPanelErrorBoundary>,
    )
    expect(html).toContain('sidebar-ok')

    const derived = PersonalPanelErrorBoundary.getDerivedStateFromError(new Error('panel boom'))
    expect(derived).toEqual({ hasError: true, errorMessage: 'panel boom' })

    const instance = new PersonalPanelErrorBoundary({
      boundary: 'right-panel',
      label: '右侧面板',
      resetKey: 's1',
      children: <div>ok</div>,
    })
    instance.state = derived
    const fallbackHtml = renderToStaticMarkup(instance.render() as React.ReactElement)
    expect(fallbackHtml).toContain('data-personal-error-boundary="right-panel"')
    expect(fallbackHtml).toContain('右侧面板渲染出错')
    expect(fallbackHtml).toContain('panel boom')
  })
})
