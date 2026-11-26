import { useEffect, useState } from 'react';
import type { Project, Prompt, Snippet } from '../core/schema';
import type { ExpansionResult } from '../core/tokens';

interface PublishVersionModalProps {
  open: boolean;
  prompt: Prompt;
  expansion: ExpansionResult;
  onClose: () => void;
  onPublish: (note: string, setAsLive: boolean) => Promise<void>;
}

export function PublishVersionModal({
  open,
  prompt,
  expansion,
  onClose,
  onPublish
}: PublishVersionModalProps) {
  const [note, setNote] = useState('');
  const [setAsLive, setSetAsLive] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setNote('');
    setSetAsLive(true);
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

  const blocked = expansion.errors.length > 0;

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
          <span>发布不可变版本 · v{prompt.nextVersionNo}</span>
          <button type="button" onClick={onClose} className="cursor-pointer text-xs">
            ✕
          </button>
        </div>

        <div className="p-4 space-y-3">
          {blocked && (
            <div
              className="px-3 py-2 rounded-lg text-xs font-semibold"
              style={{ background: 'var(--tok-err-bg)', color: 'var(--tok-err-text)' }}
            >
              发布已阻断：{expansion.errors[0]!.message}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium mb-1.5">变更备注</label>
            <textarea
              autoFocus
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：补充渠道变量并收紧转人工边界"
              className="w-full px-3 py-2 rounded-lg border text-xs outline-none resize-none"
              style={{
                background: 'var(--bg-canvas)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)'
              }}
            />
          </div>

          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input
              type="checkbox"
              checked={setAsLive}
              onChange={(e) => setSetAsLive(e.target.checked)}
            />
            <span>同时标记为「线上在用」</span>
          </label>

          <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            发布将冻结当前 {expansion.usedSnippetKeys.length} 个公共片段正文快照，后续修改片段不会影响该历史版本。
          </p>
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
            type="button"
            id="confirmPublishBtn"
            disabled={blocked || submitting}
            onClick={async () => {
              if (blocked) return;
              setSubmitting(true);
              try {
                await onPublish(note, setAsLive);
                onClose();
              } finally {
                setSubmitting(false);
              }
            }}
            className="px-3.5 py-1.5 rounded-md text-xs font-semibold cursor-pointer disabled:opacity-45"
            style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
          >
            {submitting ? '发布中…' : `确认发布 v${prompt.nextVersionNo}`}
          </button>
        </div>
      </div>
    </div>
  );
}

interface MoveMissingSnippetsModalProps {
  open: boolean;
  targetProject: Project | null;
  missingSnippets: Snippet[];
  onCancel: () => void;
  onMoveOnly: () => Promise<void>;
  onMoveWithCopy: () => Promise<void>;
}

export function MoveMissingSnippetsModal({
  open,
  targetProject,
  missingSnippets,
  onCancel,
  onMoveOnly,
  onMoveWithCopy
}: MoveMissingSnippetsModalProps) {
  if (!open || !targetProject) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(15, 23, 42, 0.5)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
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
          <span>目标项目缺少引用片段</span>
          <button type="button" onClick={onCancel} className="cursor-pointer text-xs">
            ✕
          </button>
        </div>
        <div className="p-4 space-y-3 text-xs">
          <p style={{ color: 'var(--text-secondary)' }}>
            移动到「<strong>{targetProject.name}</strong>」时，以下公共片段在目标项目中不存在：
          </p>
          <div className="flex flex-wrap gap-1.5">
            {missingSnippets.map((s) => (
              <span
                key={s.id}
                className="font-mono-code px-2 py-0.5 rounded"
                style={{ background: 'var(--tok-snip-bg)', color: 'var(--tok-snip-text)' }}
              >
                {`{{@${s.key}}}`}
              </span>
            ))}
          </div>
          <p style={{ color: 'var(--text-muted)' }}>
            推荐一键连带复制这些片段到目标项目，保证展平与发版不中断。
          </p>
        </div>
        <div
          className="px-4 py-3 border-t flex justify-end gap-2"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}
        >
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 rounded-md border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-canvas)' }}
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void onMoveOnly()}
            className="px-3 py-1.5 rounded-md border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-canvas)' }}
          >
            仅移动提示词
          </button>
          <button
            type="button"
            onClick={() => void onMoveWithCopy()}
            className="px-3.5 py-1.5 rounded-md text-xs font-semibold cursor-pointer"
            style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
          >
            连带复制片段并移动
          </button>
        </div>
      </div>
    </div>
  );
}
