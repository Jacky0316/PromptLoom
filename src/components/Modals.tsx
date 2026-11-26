import { useEffect, useState } from 'react';
import type { Project, Prompt, Snippet } from '../core/schema';
import { formatRelativeTime } from '../core/tokens';

interface CommandPaletteModalProps {
  open: boolean;
  onClose: () => void;
  projects: Project[];
  prompts: Prompt[];
  snippets: Snippet[];
  onSelectPrompt: (prompt: Prompt) => void;
  onSelectProject: (project: Project) => void;
  onToggleTheme: () => void;
  onOpenTrash: () => void;
}

export function CommandPaletteModal({
  open,
  onClose,
  projects,
  prompts,
  snippets,
  onSelectPrompt,
  onSelectProject,
  onToggleTheme,
  onOpenTrash
}: CommandPaletteModalProps) {
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));

  const allItems: Array<{ id: string; label: string; sub?: string; tag: string; action: () => void }> = [
    ...prompts.map((p) => ({
      id: `p_${p.id}`,
      label: p.name,
      sub: projectMap.get(p.projectId),
      tag: '提示词',
      action: () => onSelectPrompt(p)
    })),
    ...projects.map((pr) => ({
      id: `pr_${pr.id}`,
      label: pr.name,
      tag: '项目',
      action: () => onSelectProject(pr)
    })),
    ...snippets.map((s) => ({
      id: `s_${s.id}`,
      label: `{{@${s.key}}}`,
      sub: s.description,
      tag: '片段',
      action: () => {
        const pr = projects.find((x) => x.id === s.projectId);
        if (pr) onSelectProject(pr);
      }
    })),
    { id: 'cmd_theme', label: '切换深浅色主题', tag: '命令', action: onToggleTheme },
    { id: 'cmd_trash', label: '打开回收站', tag: '命令', action: onOpenTrash }
  ];

  const items = allItems.filter(
    (it) =>
      !q ||
      it.label.toLowerCase().includes(q) ||
      (it.sub && it.sub.toLowerCase().includes(q))
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(15, 23, 42, 0.5)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-lg rounded-xl border overflow-hidden"
        style={{
          background: 'var(--bg-elevated)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-md)'
        }}
      >
        <div className="p-3.5 border-b" style={{ borderColor: 'var(--border-soft)' }}>
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索提示词、项目、片段或命令…"
            className="w-full px-3 py-2 rounded-lg border text-sm outline-none"
            style={{
              background: 'var(--bg-canvas)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)'
            }}
          />
        </div>
        <div className="max-h-80 overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              无匹配项
            </div>
          ) : (
            items.map((it) => (
              <button
                key={it.id}
                type="button"
                onClick={() => {
                  onClose();
                  it.action();
                }}
                className="w-full text-left px-3 py-2 rounded-lg flex items-center justify-between gap-2 text-[13px] cursor-pointer hover:opacity-90"
                style={{ color: 'var(--text-primary)' }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-active)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <div className="min-w-0 truncate">
                  <span className="font-medium">{it.label}</span>
                  {it.sub && (
                    <span className="ml-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                      {it.sub}
                    </span>
                  )}
                </div>
                <span
                  className="text-[11px] font-mono-code px-1.5 py-0.5 rounded border shrink-0"
                  style={{
                    background: 'var(--bg-subtle)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-muted)'
                  }}
                >
                  {it.tag}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

interface ProjectModalProps {
  open: boolean;
  mode: 'create' | 'rename';
  initialName?: string;
  onClose: () => void;
  onSubmit: (name: string) => void;
}

export function ProjectModal({ open, mode, initialName = '', onClose, onSubmit }: ProjectModalProps) {
  const [name, setName] = useState(initialName);

  useEffect(() => {
    if (open) setName(initialName);
  }, [open, initialName]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(15, 23, 42, 0.5)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-md rounded-xl border overflow-hidden"
        style={{
          background: 'var(--bg-elevated)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-md)'
        }}
      >
        <div
          className="px-4 py-3.5 border-b flex items-center justify-between font-bold text-sm"
          style={{ borderColor: 'var(--border)' }}
        >
          <span>{mode === 'create' ? '新建 Agent 项目' : '重命名项目'}</span>
          <button type="button" onClick={onClose} className="cursor-pointer text-xs px-1.5 py-0.5">
            ✕
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) {
              onSubmit(name.trim());
              onClose();
            }
          }}
        >
          <div className="p-4">
            <input
              autoFocus
              type="text"
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：AI 短剧分镜工坊"
              className="w-full px-3 py-2 rounded-lg border text-sm outline-none"
              style={{
                background: 'var(--bg-canvas)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)'
              }}
            />
          </div>
          <div
            className="px-4 py-3 border-t flex justify-end gap-2"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}
          >
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-md border text-xs cursor-pointer"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-canvas)' }}
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!name.trim()}
              className="px-3.5 py-1.5 rounded-md text-xs font-semibold cursor-pointer disabled:opacity-40"
              style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
            >
              {mode === 'create' ? '创建项目' : '保存名称'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface TrashModalProps {
  open: boolean;
  deletedPrompts: Prompt[];
  deletedSnippets: Snippet[];
  onClose: () => void;
  onRestorePrompt: (promptId: string) => void;
  onPurgePrompt: (promptId: string) => void;
  onRestoreSnippet: (snippetId: string) => void;
}

export function TrashModal({
  open,
  deletedPrompts,
  deletedSnippets,
  onClose,
  onRestorePrompt,
  onPurgePrompt,
  onRestoreSnippet
}: TrashModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const totalCount = deletedPrompts.length + deletedSnippets.length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(15, 23, 42, 0.5)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-lg rounded-xl border overflow-hidden flex flex-col max-h-[82vh]"
        style={{
          background: 'var(--bg-elevated)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-md)'
        }}
      >
        <div
          className="px-4 py-3.5 border-b flex items-center justify-between font-bold text-sm"
          style={{ borderColor: 'var(--border)' }}
        >
          <span>回收站（{totalCount}）</span>
          <button type="button" onClick={onClose} className="cursor-pointer text-xs px-1.5 py-0.5">
            ✕
          </button>
        </div>
        <div className="p-4 overflow-y-auto flex-1 space-y-2">
          {totalCount === 0 ? (
            <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              回收站为空
            </div>
          ) : (
            <>
              {deletedPrompts.map((p) => (
                <div
                  key={p.id}
                  className="rounded-lg border px-3.5 py-2.5 flex items-center justify-between gap-3"
                  style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
                >
                  <div className="min-w-0">
                    <div className="font-semibold text-[13.5px] truncate">{p.name}</div>
                    <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      提示词 · 删除于 {p.deletedAt ? formatRelativeTime(p.deletedAt) : '—'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => onRestorePrompt(p.id)}
                      className="px-2.5 py-1 rounded border text-xs font-medium cursor-pointer"
                      style={{
                        background: 'var(--bg-canvas)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent)'
                      }}
                    >
                      还原
                    </button>
                    <button
                      type="button"
                      onClick={() => onPurgePrompt(p.id)}
                      className="px-2.5 py-1 rounded border text-xs cursor-pointer"
                      style={{
                        background: 'var(--tok-err-bg)',
                        borderColor: 'transparent',
                        color: 'var(--tok-err-text)'
                      }}
                    >
                      彻底删除
                    </button>
                  </div>
                </div>
              ))}
              {deletedSnippets.map((s) => (
                <div
                  key={s.id}
                  className="rounded-lg border px-3.5 py-2.5 flex items-center justify-between gap-3"
                  style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
                >
                  <div className="min-w-0">
                    <div className="font-mono-code font-semibold text-[13px] truncate">
                      {`{{@${s.key}}}`}
                    </div>
                    <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      公共片段 · 删除于 {s.deletedAt ? formatRelativeTime(s.deletedAt) : '—'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRestoreSnippet(s.id)}
                    className="px-2.5 py-1 rounded border text-xs font-medium cursor-pointer shrink-0"
                    style={{
                      background: 'var(--bg-canvas)',
                      borderColor: 'var(--accent-border)',
                      color: 'var(--accent)'
                    }}
                  >
                    还原
                  </button>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
