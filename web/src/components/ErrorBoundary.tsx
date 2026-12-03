import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * 渲染出错时只替换这一块，不让整个应用卸载成白屏。
 * fallback 不传就显示一个「出错了，重试」。
 */
export class ErrorBoundary extends Component<{ children: ReactNode; fallback?: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ui]', error, info.componentStack);
  }
  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <div className="error-boundary">
        <b>这里出错了</b>
        <span className="muted small">{this.state.error.message}</span>
        <button className="btn btn-outline sm" onClick={() => this.setState({ error: null })}>
          重试
        </button>
        <button className="btn btn-outline sm" onClick={() => location.reload()}>
          刷新页面
        </button>
      </div>
    );
  }
}
