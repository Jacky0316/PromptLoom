import { useState } from 'react';

interface LockScreenProps {
  hasVault: boolean;
  onUnlock: (passphrase: string) => Promise<void>;
  onResetVault: () => void;
}

export function LockScreen({ hasVault, onUnlock, onResetVault }: LockScreenProps) {
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await onUnlock(passphrase);
      setPassphrase('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '解锁失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      id="lockScreenView"
      className="fixed inset-0 z-[200] flex items-center justify-center p-4"
      style={{ background: 'var(--bg-app)' }}
    >
      <div
        className="w-full max-w-sm rounded-2xl border p-7 text-center space-y-4"
        style={{
          background: 'var(--bg-elevated)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-md)'
        }}
      >
        <div
          className="w-11 h-11 rounded-xl mx-auto grid place-items-center font-mono-code font-extrabold text-base"
          style={{
            background: 'var(--brand-grad)',
            color: 'var(--accent-contrast)'
          }}
        >
          AI
        </div>
        <div>
          <h1 className="text-lg font-bold" style={{ color: 'var(--accent)' }}>
            PromptLoom 已锁定
          </h1>
          <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
            {hasVault
              ? '输入访问口令以派生密钥解锁本地 PAT（锁定期间暂停渲染与网络请求）'
              : '当前处于手动锁屏保护态，点击下方解锁返回工作台'}
          </p>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          {hasVault && (
            <input
              autoFocus
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder="请输入访问口令"
              className="w-full px-3 py-2 rounded-lg border text-sm outline-none"
              style={{
                background: 'var(--bg-canvas)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)'
              }}
            />
          )}
          {error && (
            <div className="text-xs text-left" style={{ color: 'var(--tok-err-text)' }}>
              {error}
            </div>
          )}
          <button
            type="submit"
            id="unlockSubmitBtn"
            disabled={loading || (hasVault && !passphrase)}
            className="w-full py-2 rounded-lg text-sm font-semibold cursor-pointer disabled:opacity-45"
            style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
          >
            {loading ? '正在派生密钥解锁…' : '解锁工作台'}
          </button>
        </form>

        {hasVault && (
          <button
            type="button"
            onClick={onResetVault}
            className="text-[11.5px] underline cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            忘记口令？清除已加密 PAT 并进入本地模式
          </button>
        )}
      </div>
    </div>
  );
}
