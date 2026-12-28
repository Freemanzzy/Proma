import * as React from 'react'
import { AlertTriangle, RotateCw } from 'lucide-react'
import {
  normalizeRendererError,
  reportPersonalRendererError,
} from '@/lib/personal-renderer-diagnostics'

interface PersonalAppErrorBoundaryProps {
  children: React.ReactNode
}

interface PersonalAppErrorBoundaryState {
  hasError: boolean
  errorName: string
  errorMessage: string
}

/**
 * 顶层应用兜底 ErrorBoundary。
 * 防止 TabErrorBoundary 之外（侧栏、顶栏、全局监听/弹窗等）抛出未捕获渲染异常时，
 * React 卸载整棵 #root 树导致窗口整片纯白。
 */
export class PersonalAppErrorBoundary extends React.Component<
  PersonalAppErrorBoundaryProps,
  PersonalAppErrorBoundaryState
> {
  constructor(props: PersonalAppErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, errorName: '', errorMessage: '' }
  }

  static getDerivedStateFromError(error: unknown): PersonalAppErrorBoundaryState {
    const normalized = normalizeRendererError(error)
    return {
      hasError: true,
      errorName: normalized.name,
      errorMessage: normalized.message,
    }
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    const normalized = normalizeRendererError(error)
    console.warn('[PersonalRendererDiagnostics] AppErrorBoundary 捕获渲染异常:', error, info.componentStack)
    reportPersonalRendererError({
      kind: 'error-boundary',
      boundary: 'app',
      name: normalized.name,
      message: normalized.message,
      componentStack: info.componentStack ?? undefined,
    })
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorName: '', errorMessage: '' })
  }

  private handleReload = (): void => {
    try {
      window.location.reload()
    } catch {
      this.handleReset()
    }
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          data-personal-error-boundary="app"
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100vh',
            width: '100vw',
            padding: '32px',
            boxSizing: 'border-box',
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
            backgroundColor: 'var(--background, #ffffff)',
            color: 'var(--foreground, #18181b)',
          }}
        >
          <div style={{ maxWidth: '520px', width: '100%', textAlign: 'center' }}>
            <div style={{ display: 'inline-flex', marginBottom: '12px', opacity: 0.75 }}>
              <AlertTriangle className="size-10 text-destructive" />
            </div>
            <h1 style={{ fontSize: '18px', fontWeight: 600, margin: '0 0 8px' }}>
              Proma 界面渲染异常
            </h1>
            <p
              style={{
                fontSize: '13px',
                opacity: 0.78,
                margin: '0 0 16px',
                lineHeight: 1.5,
                wordBreak: 'break-word',
              }}
            >
              {this.state.errorName ? `${this.state.errorName}: ` : ''}
              {this.state.errorMessage || '发生未知渲染错误'}
            </p>
            <p style={{ fontSize: '12px', opacity: 0.6, margin: '0 0 20px' }}>
              错误摘要已自动写入主进程诊断日志（main.log）。
            </p>
            <div style={{ display: 'flex', gap: '10px', justifyContent: 'center' }}>
              <button
                type="button"
                onClick={this.handleReset}
                style={{
                  padding: '8px 14px',
                  fontSize: '13px',
                  fontWeight: 500,
                  borderRadius: '6px',
                  border: '1px solid rgba(128,128,128,0.35)',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                }}
              >
                尝试恢复界面
              </button>
              <button
                type="button"
                onClick={this.handleReload}
                style={{
                  padding: '8px 14px',
                  fontSize: '13px',
                  fontWeight: 500,
                  borderRadius: '6px',
                  border: 'none',
                  background: '#18181b',
                  color: '#ffffff',
                  cursor: 'pointer',
                }}
              >
                重新加载窗口
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

interface PersonalPanelErrorBoundaryProps {
  boundary: 'left-sidebar' | 'right-panel'
  label: string
  resetKey?: string
  children: React.ReactNode
}

interface PersonalPanelErrorBoundaryState {
  hasError: boolean
  errorMessage: string
}

/**
 * 侧栏 / 右侧工作区局部 ErrorBoundary，避免单个边栏故障拖垮整个主界面。
 */
export class PersonalPanelErrorBoundary extends React.Component<
  PersonalPanelErrorBoundaryProps,
  PersonalPanelErrorBoundaryState
> {
  constructor(props: PersonalPanelErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, errorMessage: '' }
  }

  static getDerivedStateFromError(error: unknown): PersonalPanelErrorBoundaryState {
    const normalized = normalizeRendererError(error)
    return {
      hasError: true,
      errorMessage: normalized.message,
    }
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    const normalized = normalizeRendererError(error)
    console.warn(
      `[PersonalRendererDiagnostics] PanelErrorBoundary(${this.props.boundary}) 捕获渲染异常:`,
      error,
      info.componentStack,
    )
    reportPersonalRendererError({
      kind: 'error-boundary',
      boundary: this.props.boundary,
      name: normalized.name,
      message: normalized.message,
      componentStack: info.componentStack ?? undefined,
    })
  }

  override componentDidUpdate(prevProps: PersonalPanelErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '' })
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: '' })
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          data-personal-error-boundary={this.props.boundary}
          className="flex h-full min-w-[220px] flex-col items-center justify-center gap-3 p-4 text-center text-muted-foreground"
        >
          <AlertTriangle className="size-7 text-destructive/70" />
          <div className="space-y-1">
            <p className="text-xs font-medium text-foreground">{this.props.label}渲染出错</p>
            <p className="max-w-[220px] break-all text-[11px] text-muted-foreground">
              {this.state.errorMessage}
            </p>
          </div>
          <button
            type="button"
            onClick={this.handleReset}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent transition-colors"
          >
            <RotateCw className="size-3" />
            重新加载
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
