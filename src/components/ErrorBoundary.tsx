import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[PromptLoom Render Error]', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '24px',
            background: '#F4F6FA',
            color: '#0F172A',
            fontFamily: 'system-ui, sans-serif'
          }}
        >
          <div
            style={{
              maxWidth: '560px',
              width: '100%',
              background: '#FFFFFF',
              border: '1px solid #E2E8F0',
              borderRadius: '12px',
              padding: '24px',
              boxShadow: '0 10px 30px rgba(15,23,42,0.08)'
            }}
          >
            <h1 style={{ fontSize: '18px', fontWeight: 700, marginBottom: '8px', color: '#DC2626' }}>
              PromptLoom 页面加载异常
            </h1>
            <p style={{ fontSize: '13px', color: '#475569', marginBottom: '12px' }}>
              已拦截渲染错误以避免白屏，请将下方报错信息发给我排查：
            </p>
            <pre
              style={{
                background: '#F8FAFC',
                border: '1px solid #E2E8F0',
                borderRadius: '8px',
                padding: '12px',
                fontSize: '12px',
                overflowX: 'auto',
                whiteSpace: 'pre-wrap',
                marginBottom: '16px'
              }}
            >
              {this.state.error.name}: {this.state.error.message}
              {'\n'}
              {this.state.error.stack}
            </pre>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  padding: '8px 14px',
                  borderRadius: '8px',
                  background: '#2563EB',
                  color: '#FFF',
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: '13px',
                  fontWeight: 600
                }}
              >
                刷新重试
              </button>
              <button
                type="button"
                onClick={() => {
                  localStorage.removeItem('promptloom:ui:v1');
                  window.location.reload();
                }}
                style={{
                  padding: '8px 14px',
                  borderRadius: '8px',
                  background: '#FFFFFF',
                  color: '#0F172A',
                  border: '1px solid #CBD5E1',
                  cursor: 'pointer',
                  fontSize: '13px'
                }}
              >
                重置界面偏好并重试（保留本地提示词）
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
