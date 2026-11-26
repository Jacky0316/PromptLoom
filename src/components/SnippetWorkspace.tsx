import { useEffect, useMemo, useState } from 'react';
import type { Prompt, Snippet } from '../core/schema';
import {
  detectSnippetSaveErrors,
  findReverseReferences,
  validateSnippetKey
} from '../core/snippetEngine';
import { formatRelativeTime } from '../core/tokens';
import { CodeEditor } from './CodeEditor';

interface SnippetWorkspaceProps {
  snippet: Snippet;
  projectSnippets: Snippet[];
  allPrompts: Prompt[];
  draftMap: Map<string, string>;
  onSave: (patch: { description: string; content: string }) => Promise<void>;
  onRename: (newKey: string) => Promise<void>;
  onDelete: () => Promise<void>;
  onJumpToPrompt: (promptId: string) => void;
  onJumpToSnippet: (snippetId: string) => void;
}

export function SnippetWorkspace({
  snippet,
  projectSnippets,
  allPrompts,
  draftMap,
  onSave,
  onRename,
  onDelete,
  onJumpToPrompt,
  onJumpToSnippet
}: SnippetWorkspaceProps) {
  const [desc, setDesc] = useState(snippet.description);
  const [content, setContent] = useState(snippet.content);
  const [renameOpen, setRenameOpen] = useState(false);
  const [newKey, setNewKey] = useState(snippet.key);
  const [renameErr, setRenameErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDesc(snippet.description);
    setContent(snippet.content);
    setNewKey(snippet.key);
    setRenameOpen(false);
    setRenameErr(null);
  }, [snippet.id, snippet.description, snippet.content, snippet.key]);

  const saveErrors = useMemo(
    () => detectSnippetSaveErrors(snippet.key, content, projectSnippets, 5),
    [snippet.key, content, projectSnippets]
  );

  const reverseRefs = useMemo(
    () => findReverseReferences(snippet.key, snippet.projectId, allPrompts, draftMap, projectSnippets),
    [snippet.key, snippet.projectId, allPrompts, draftMap, projectSnippets]
  );

  const otherSnippetOptions = useMemo(
    () =>
      projectSnippets
        .filter((s) => s.id !== snippet.id && !s.deletedAt)
        .map((s) => ({ key: s.key, description: s.description })),
    [projectSnippets, snippet.id]
  );

  const hasUnsaved = desc !== snippet.description || content !== snippet.content;

  const handleSave = async () => {
    if (saveErrors.length > 0) return;
    setSaving(true);
    try {
      await onSave({ description: desc, content });
    } finally {
      setSaving(false);
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newKey.trim();
    const check = validateSnippetKey(trimmed);
    if (!check.valid) {
      setRenameErr(check.error ?? '键名格式无效');
      return;
    }
    try {
      await onRename(trimmed);
      setRenameOpen(false);
      setRenameErr(null);
    } catch (err) {
      setRenameErr(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Topbar */}
      <header
        className="min-h-[50px] px-4 py-2 md:py-0 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="font-mono-code text-[14px] font-bold px-2.5 py-0.5 rounded-md"
            style={{ background: 'var(--tok-snip-bg)', color: 'var(--tok-snip-text)' }}
          >
            {`{{@${snippet.key}}}`}
          </span>
          <span
            className="px-2 py-0.5 rounded text-[11px] font-mono-code"
            style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
          >
            项目内公共片段
          </span>
          {hasUnsaved && (
            <span className="text-[11.5px]" style={{ color: 'var(--draft-dot)' }}>
              ● 未保存修改
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            id="renameSnipBtn"
            onClick={() => {
              setNewKey(snippet.key);
              setRenameErr(null);
              setRenameOpen(true);
            }}
            className="px-2.5 py-1.5 rounded-md border text-xs font-medium cursor-pointer"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)'
            }}
          >
            改名并同步更新引用
          </button>
          <button
            type="button"
            onClick={() => void onDelete()}
            className="px-2.5 py-1.5 rounded-md border text-xs cursor-pointer"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border)',
              color: 'var(--text-secondary)'
            }}
          >
            移入回收站
          </button>
          <button
            type="button"
            id="saveSnipBtn"
            disabled={saving || saveErrors.length > 0}
            onClick={() => void handleSave()}
            className="px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer disabled:opacity-45"
            style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
          >
            {saving ? '保存中…' : '保存片段'}
          </button>
        </div>
      </header>

      {/* Split Editor + Reverse References */}
      <div className="flex-1 min-h-0 flex flex-col xl:flex-row overflow-hidden">
        <div className="flex-1 min-h-0 min-w-0 flex flex-col border-b xl:border-b-0 xl:border-r" style={{ borderColor: 'var(--border)' }}>
          <div
            className="h-10 shrink-0 px-3.5 border-b flex items-center gap-2"
            style={{ background: 'var(--bg-rail)', borderColor: 'var(--border-soft)' }}
          >
            <span className="text-xs shrink-0" style={{ color: 'var(--text-muted)' }}>
              用途说明
            </span>
            <input
              type="text"
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              placeholder="简要说明该片段用途与适用场景"
              className="flex-1 min-w-0 px-2 py-1 rounded border text-xs outline-none"
              style={{
                background: 'var(--bg-canvas)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)'
              }}
            />
          </div>

          {saveErrors.length > 0 && (
            <div
              id="snippetCycleAlert"
              className="px-4 py-2 text-xs font-semibold border-b"
              style={{
                background: 'var(--tok-err-bg)',
                color: 'var(--tok-err-text)',
                borderColor: 'var(--tok-err-text)'
              }}
            >
              ⚠ 保存已阻断：{saveErrors[0]!.message}
            </div>
          )}

          <div className="flex-1 min-h-0 overflow-hidden">
            <CodeEditor
              docKey={`snip_${snippet.id}`}
              value={content}
              snippets={otherSnippetOptions}
              focusVar={null}
              onChange={setContent}
            />
          </div>

          <div
            className="h-[30px] shrink-0 px-3.5 border-t flex items-center justify-between font-mono-code text-[11.5px]"
            style={{
              background: 'var(--bg-rail)',
              borderColor: 'var(--border)',
              color: 'var(--text-muted)'
            }}
          >
            <span>
              {saveErrors.length > 0
                ? '✕ 存在循环或超深嵌套'
                : '✓ 环检测与 5 层嵌套校验正常'}
            </span>
            <span>
              {content.length} 字符 · 更新于 {formatRelativeTime(snippet.updatedAt)}
            </span>
          </div>
        </div>

        {/* Right Reverse References Panel */}
        <aside className="w-full xl:w-[380px] shrink-0 flex flex-col min-h-0" style={{ background: 'var(--bg-canvas)' }}>
          <div
            className="h-10 shrink-0 px-4 border-b flex items-center justify-between text-xs font-semibold"
            style={{ background: 'var(--bg-rail)', borderColor: 'var(--border-soft)' }}
          >
            <span>被哪些资产引用 ({reverseRefs.length})</span>
            <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>同项目</span>
          </div>
          <div className="flex-1 overflow-y-auto p-4 space-y-2">
            {reverseRefs.length === 0 ? (
              <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                当前项目内暂无提示词或片段引用 {`{{@${snippet.key}}}`}
              </div>
            ) : (
              reverseRefs.map((ref) => (
                <button
                  key={`${ref.kind}_${ref.id}`}
                  type="button"
                  onClick={() =>
                    ref.kind === 'prompt' ? onJumpToPrompt(ref.id) : onJumpToSnippet(ref.id)
                  }
                  className="w-full text-left px-3.5 py-2.5 rounded-lg border flex items-center justify-between gap-2 cursor-pointer transition-colors"
                  style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
                >
                  <div className="min-w-0">
                    <div className="font-semibold text-[13.5px] truncate">
                      {ref.kind === 'snippet' ? `{{@${ref.name}}}` : ref.name}
                    </div>
                    <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      {ref.kind === 'prompt' ? '提示词草稿' : '公共片段嵌套'}
                    </div>
                  </div>
                  <span className="text-xs font-semibold shrink-0" style={{ color: 'var(--accent)' }}>
                    打开 →
                  </span>
                </button>
              ))
            )}
          </div>
        </aside>
      </div>

      {/* Rename Modal */}
      {renameOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(15, 23, 42, 0.5)', backdropFilter: 'blur(4px)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setRenameOpen(false);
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
              <span>重命名公共片段</span>
              <button type="button" onClick={() => setRenameOpen(false)} className="cursor-pointer text-xs">
                ✕
              </button>
            </div>
            <form onSubmit={(e) => void handleRenameSubmit(e)}>
              <div className="p-4 space-y-2.5">
                <label className="block text-xs font-medium">新引用键名</label>
                <input
                  autoFocus
                  type="text"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border font-mono-code text-sm outline-none"
                  style={{
                    background: 'var(--bg-canvas)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-primary)'
                  }}
                />
                {renameErr && (
                  <div className="text-xs" style={{ color: 'var(--tok-err-text)' }}>
                    {renameErr}
                  </div>
                )}
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  确认后将自动同步替换本项目内 <strong>{reverseRefs.length}</strong> 处草稿/片段引用；已发布版本的冻结快照保持不变。
                </p>
              </div>
              <div
                className="px-4 py-3 border-t flex justify-end gap-2"
                style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}
              >
                <button
                  type="button"
                  onClick={() => setRenameOpen(false)}
                  className="px-3 py-1.5 rounded-md border text-xs cursor-pointer"
                  style={{ borderColor: 'var(--border)', background: 'var(--bg-canvas)' }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-3.5 py-1.5 rounded-md text-xs font-semibold cursor-pointer"
                  style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
                >
                  确认改名并同步更新
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
