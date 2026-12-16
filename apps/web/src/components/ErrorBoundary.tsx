import { Component, type ReactNode } from 'react'
import { t } from '../i18n/index.ts'

interface State {
  failed: boolean
}

/** Shows a recoverable message instead of an empty page when rendering throws. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { failed: false }

  static getDerivedStateFromError(): State {
    return { failed: true }
  }

  override componentDidCatch(error: unknown): void {
    console.error(error)
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <div className="empty" role="alert">
        <h1 className="title-lg">{t('error.crash')}</h1>
        <button type="button" className="btn btn-primary" onClick={() => location.reload()}>
          {t('common.reload')}
        </button>
      </div>
    )
  }
}
