import { useEffect, useRef, useState } from 'react';
import {
  clearEncryptedVault,
  encryptVaultSecret,
  getPatExpiryWarning,
  loadEncryptedVault,
  saveEncryptedVault,
  type VaultSecretData
} from '../core/cryptoVault';
import { formatRelativeTime } from '../core/tokens';
import {
  exportWorkspaceJsonFromDb,
  importWorkspaceJsonToDb,
  type LocalBackupRecord
} from '../db/database';

export interface VaultDisplayMeta {
  owner: string;
  repo: string;
  branch: string;
  expiresAt?: string | null;
}

interface SettingsSyncModalProps {
  open: boolean;
  vaultMeta: VaultDisplayMeta | null;
  backups: LocalBackupRecord[];
  lastSyncSummary: string | null;
  syncing: boolean;
  onClose: () => void;
  onVaultSaved: (secret: VaultSecretData) => void;
  onVaultCleared: () => void;
  onTriggerSync: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function SettingsSyncModal({
  open,
  vaultMeta,
  backups,
  lastSyncSummary,
  syncing,
  onClose,
  onVaultSaved,
  onVaultCleared,
  onTriggerSync,
  onToast
}: SettingsSyncModalProps) {
  const [tab, setTab] = useState<'sync' | 'portable' | 'backups'>('sync');
  const [owner, setOwner] = useState(vaultMeta?.owner ?? '');
  const [repo, setRepo] = useState(vaultMeta?.repo ?? '');
  const [branch, setBranch] = useState(vaultMeta?.branch ?? 'main');
  const [pat, setPat] = useState('');
  const [expiresAt, setExpiresAt] = useState(vaultMeta?.expiresAt ?? '');
  const [passphrase, setPassphrase] = useState('');
  const [savingVault, setSavingVault] = useState(false);
  const [vaultErr, setVaultErr] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setOwner(vaultMeta?.owner ?? '');
    setRepo(vaultMeta?.repo ?? '');
    setBranch(vaultMeta?.branch ?? 'main');
    setPat('');
    setExpiresAt(vaultMeta?.expiresAt ?? '');
    setPassphrase('');
    setVaultErr(null);
  }, [open, vaultMeta]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const hasSavedVault = Boolean(loadEncryptedVault());
  const expiryWarn = getPatExpiryWarning(vaultMeta?.expiresAt);

  const handleSaveVault = async (e: React.FormEvent) => {
    e.preventDefault();
    setVaultErr(null);
    if (!owner.trim() || !repo.trim() || !pat.trim() || !passphrase) {
      setVaultErr('请完整填写仓库 Owner、仓库名、Fine-grained PAT 与访问口令');
      return;
    }
    setSavingVault(true);
    try {
      const secret: VaultSecretData = {
        owner: owner.trim(),
        repo: repo.trim(),
        branch: branch.trim() || 'main',
        pat: pat.trim(),
        expiresAt: expiresAt.trim() ? expiresAt.trim() : null
      };
      const encrypted = await encryptVaultSecret(secret, passphrase);
      saveEncryptedVault(encrypted);
      onVaultSaved(secret);
      setPassphrase('');
      onToast('已使用 PBKDF2 + AES-GCM 加密保存 GitHub 同步配置');
    } catch (err) {
      setVaultErr(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingVault(false);
    }
  };

  const handleExport = async () => {
    const json = await exportWorkspaceJsonFromDb();
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `promptloom-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    onToast('已导出全量工作区 JSON 快照');
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const summary = await importWorkspaceJsonToDb(text);
      onToast(
        `幂等导入完成：${summary.projects} 项目 · ${summary.prompts} 提示词 · ${summary.snippets} 片段 · ${summary.versions} 版本`
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '导入失败');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(15, 23, 42, 0.5)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-xl max-h-[86vh] rounded-xl border flex flex-col overflow-hidden"
        style={{
          background: 'var(--bg-elevated)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-md)'
        }}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <span className="font-bold text-sm">工作区设置 · 同步与数据</span>
          <button type="button" onClick={onClose} className="cursor-pointer text-xs px-1.5 py-0.5">
            ✕
          </button>
        </div>

        <div
          className="px-5 py-2 border-b flex items-center gap-2 shrink-0"
          style={{ background: 'var(--bg-rail)', borderColor: 'var(--border-soft)' }}
        >
          {(
            [
              ['sync', 'GitHub 同步'],
              ['portable', '导入 / 导出'],
              ['backups', `本地备份 (${backups.length})`]
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className="px-3 py-1 rounded-md text-xs font-medium cursor-pointer"
              style={{
                background: tab === id ? 'var(--accent-soft)' : 'transparent',
                color: tab === id ? 'var(--accent)' : 'var(--text-secondary)',
                fontWeight: tab === id ? 600 : 500
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="p-5 overflow-y-auto flex-1 space-y-4 text-xs">
          {tab === 'sync' && (
            <>
              {(expiryWarn.status === 'expiring_soon' || expiryWarn.status === 'expired') && (
                <div
                  className="rounded-lg border px-3 py-2"
                  style={{
                    background: 'var(--warn-bg)',
                    borderColor: 'var(--warn-border)',
                    color: 'var(--warn-text)'
                  }}
                >
                  ⚠ {expiryWarn.message}
                </div>
              )}

              <div
                className="rounded-lg border p-3 space-y-1"
                style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
              >
                <div className="font-semibold">Fine-grained PAT 创建指引</div>
                <ol className="list-decimal pl-4 space-y-0.5" style={{ color: 'var(--text-secondary)' }}>
                  <li>新建一个空 GitHub 私有仓库（如 <code>promptloom-data</code>）。</li>
                  <li>在 GitHub Settings → Fine-grained personal access tokens 仅勾选该单个仓库。</li>
                  <li>权限仅需 <strong>Repository permissions → Contents: Read and write</strong>。</li>
                </ol>
              </div>

              <form onSubmit={(e) => void handleSaveVault(e)} className="space-y-2.5">
                <div className="grid grid-cols-3 gap-2">
                  <input
                    type="text"
                    placeholder="Owner（如 Jacky0316）"
                    value={owner}
                    onChange={(e) => setOwner(e.target.value)}
                    className="px-2.5 py-1.5 rounded-md border outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                  />
                  <input
                    type="text"
                    placeholder="私有仓库名"
                    value={repo}
                    onChange={(e) => setRepo(e.target.value)}
                    className="px-2.5 py-1.5 rounded-md border outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                  />
                  <input
                    type="text"
                    placeholder="分支（默认 main）"
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    className="px-2.5 py-1.5 rounded-md border outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                  />
                </div>
                <input
                  type="password"
                  placeholder="Fine-grained PAT（仅加密存储，明文仅驻留内存）"
                  value={pat}
                  onChange={(e) => setPat(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-md border outline-none"
                  style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="password"
                    placeholder="设置访问锁屏口令（PBKDF2-SHA256 加密）"
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                    className="px-2.5 py-1.5 rounded-md border outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                  />
                  <input
                    type="date"
                    title="PAT 到期日（可选，提前 7 天提醒）"
                    value={expiresAt ? expiresAt.slice(0, 10) : ''}
                    onChange={(e) => setExpiresAt(e.target.value)}
                    className="px-2.5 py-1.5 rounded-md border outline-none"
                    style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                  />
                </div>

                {vaultErr && (
                  <div style={{ color: 'var(--tok-err-text)' }}>{vaultErr}</div>
                )}

                <div className="flex items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={savingVault}
                      className="px-3.5 py-1.5 rounded-md font-semibold cursor-pointer disabled:opacity-45"
                      style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
                    >
                      {savingVault ? '加密保存中…' : '加密保存配置'}
                    </button>
                    {vaultMeta && (
                      <button
                        type="button"
                        disabled={syncing}
                        onClick={() => void onTriggerSync()}
                        className="px-3 py-1.5 rounded-md border font-medium cursor-pointer disabled:opacity-45"
                        style={{ borderColor: 'var(--accent-border)', color: 'var(--accent)' }}
                      >
                        {syncing ? '同步中…' : '立即原子同步'}
                      </button>
                    )}
                  </div>
                  {hasSavedVault && (
                    <button
                      type="button"
                      onClick={() => {
                        clearEncryptedVault();
                        onVaultCleared();
                        onToast('已清除本地加密同步配置');
                      }}
                      className="px-2.5 py-1.5 rounded-md border cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                    >
                      解绑仓库
                    </button>
                  )}
                </div>
              </form>

              {lastSyncSummary && (
                <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  最近同步：{lastSyncSummary}
                </div>
              )}

              <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                安全边界说明：一期仅使用访问口令经 PBKDF2 + AES-GCM 加密存储 PAT（空闲 30 分钟自动锁屏），本地 IndexedDB 提示词正文不加密；完整多端鉴权将在二期接入 Supabase Auth。
              </p>
            </>
          )}

          {tab === 'portable' && (
            <div className="space-y-3">
              <div
                className="rounded-lg border p-4 flex items-center justify-between gap-4"
                style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
              >
                <div>
                  <div className="font-semibold text-[13px]">导出全量 JSON 快照</div>
                  <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                    包含全部项目、提示词、草稿、公共片段与不可变版本（规范化排序 JSON）。
                  </div>
                </div>
                <button
                  type="button"
                  id="exportJsonBtn"
                  onClick={() => void handleExport()}
                  className="px-3.5 py-1.5 rounded-md font-semibold cursor-pointer shrink-0"
                  style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
                >
                  导出 JSON
                </button>
              </div>

              <div
                className="rounded-lg border p-4 flex items-center justify-between gap-4"
                style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
              >
                <div>
                  <div className="font-semibold text-[13px]">幂等导入工作区 JSON</div>
                  <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                    严格 Zod 校验并按 UUIDv7 合并；同一文件重复导入两次不会产生重复记录。
                  </div>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/json,.json"
                  onChange={(e) => void handleImportFile(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  id="importJsonBtn"
                  onClick={() => fileInputRef.current?.click()}
                  className="px-3.5 py-1.5 rounded-md border font-medium cursor-pointer shrink-0"
                  style={{ borderColor: 'var(--accent-border)', color: 'var(--accent)' }}
                >
                  选择文件导入
                </button>
              </div>
            </div>
          )}

          {tab === 'backups' && (
            <div className="space-y-2">
              {backups.length === 0 ? (
                <div className="py-10 text-center" style={{ color: 'var(--text-muted)' }}>
                  暂无本地备份（版本回滚或同步冲突处理时会自动保留被替换一侧 30 天）
                </div>
              ) : (
                backups.map((b) => (
                  <div
                    key={b.id}
                    className="rounded-lg border p-3 space-y-1.5"
                    style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{b.entityName}</span>
                      <span style={{ color: 'var(--text-muted)' }}>{formatRelativeTime(b.createdAt)}</span>
                    </div>
                    <pre
                      className="font-mono-code text-[11.5px] p-2 rounded border max-h-28 overflow-auto whitespace-pre-wrap"
                      style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border-soft)' }}
                    >
                      {b.content}
                    </pre>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(b.content);
                        onToast('已复制该备份文本');
                      }}
                      className="px-2.5 py-1 rounded border text-[11px] cursor-pointer"
                      style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                    >
                      复制备份全文
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
