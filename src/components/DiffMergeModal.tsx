import { useEffect, useMemo, useRef, useState } from 'react';
import { getPrimaryText, type Prompt, type PromptVersion, type Snippet } from '../core/schema';
import { computeVariableDiff } from '../core/snippetEngine';
import { buildSnippetMap, expandTemplate } from '../core/tokens';
import { createPromptLoomMergeView } from '../editor/promptLoomCm6';

interface DiffMergeModalProps {
  open: boolean;
  prompt: Prompt;
  draftText: string;
  versions: PromptVersion[];
  projectSnippets: Snippet[];
  initialLeftId?: string;
  initialRightId?: string;
  onClose: () => void;
}

export default function DiffMergeModal({
  open,
  prompt,
  draftText,
  versions,
  projectSnippets,
  initialLeftId,
  initialRightId,
  onClose
}: DiffMergeModalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const sorted = useMemo(
    () => [...versions].sort((a, b) => b.versionNo - a.versionNo),
    [versions]
  );

  const [leftId, setLeftId] = useState<string>(initialLeftId ?? sorted[0]?.id ?? 'draft');
  const [rightId, setRightId] = useState<string>(initialRightId ?? 'draft');
  const [mode, setMode] = useState<'raw' | 'flattened'>('raw');

  useEffect(() => {
    if (!open) return;
    setLeftId(initialLeftId ?? sorted[0]?.id ?? 'draft');
    setRightId(initialRightId ?? 'draft');
  }, [open, initialLeftId, initialRightId, sorted]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const snippetMap = useMemo(() => buildSnippetMap(projectSnippets), [projectSnippets]);

  const resolveText = (targetId: string, kind: 'raw' | 'flattened'): string => {
    if (targetId === 'draft') {
      return kind === 'raw' ? draftText : expandTemplate(draftText, snippetMap, 5).flattened;
    }
    const ver = sorted.find((v) => v.id === targetId);
    if (!ver) return '';
    return kind === 'raw' ? getPrimaryText(ver.body) : ver.flattened;
  };

  const leftDoc = resolveText(leftId, mode);
  const rightDoc = resolveText(rightId, mode);

  const varDiff = useMemo(
    () => computeVariableDiff(resolveText(leftId, 'flattened'), resolveText(rightId, 'flattened'), {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [leftId, rightId, draftText, sorted, snippetMap]
  );

  useEffect(() => {
    if (!open || !hostRef.current) return;
    hostRef.current.innerHTML = '';
    const snippetKeys = new Set(projectSnippets.map((s) => s.key));
    const mv = createPromptLoomMergeView({
      parent: hostRef.current,
      docA: leftDoc,
      docB: rightDoc,
      getSnippetKeys: () => snippetKeys
    });
    return () => {
      mv.destroy();
    };
  }, [open, leftDoc, rightDoc, projectSnippets]);

  if (!open) return null;

  const options = [
    { id: 'draft', label: '当前草稿' },
    ...sorted.map((v) => ({
      id: v.id,
      label: `v${v.versionNo}${v.id === prompt.liveVersionId ? '（线上）' : ''}`
    }))
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(15, 23, 42, 0.52)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-5xl max-h-[88vh] rounded-xl border flex flex-col overflow-hidden"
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
          <span className="font-bold text-sm">并排版本对比 · {prompt.name}</span>
          <button type="button" onClick={onClose} className="cursor-pointer text-xs px-2 py-1">
            ✕
          </button>
        </div>

        <div
          className="px-5 py-3 border-b flex flex-wrap items-center gap-2.5 shrink-0"
          style={{ background: 'var(--bg-rail)', borderColor: 'var(--border-soft)' }}
        >
          <select
            value={leftId}
            onChange={(e) => setLeftId(e.target.value)}
            className="text-xs px-2.5 py-1 rounded-md border outline-none"
            style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
          >
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                左侧：{o.label}
              </option>
            ))}
          </select>
          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
            →
          </span>
          <select
            value={rightId}
            onChange={(e) => setRightId(e.target.value)}
            className="text-xs px-2.5 py-1 rounded-md border outline-none"
            style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
          >
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                右侧：{o.label}
              </option>
            ))}
          </select>

          <div
            className="grid grid-cols-2 p-0.5 rounded-md ml-auto"
            style={{ background: 'var(--bg-subtle)' }}
          >
            <button
              type="button"
              onClick={() => setMode('raw')}
              className="px-3 py-1 rounded text-xs cursor-pointer"
              style={{
                background: mode === 'raw' ? 'var(--bg-canvas)' : 'transparent',
                fontWeight: mode === 'raw' ? 600 : 400
              }}
            >
              原始模板
            </button>
            <button
              type="button"
              onClick={() => setMode('flattened')}
              className="px-3 py-1 rounded text-xs cursor-pointer"
              style={{
                background: mode === 'flattened' ? 'var(--bg-canvas)' : 'transparent',
                fontWeight: mode === 'flattened' ? 600 : 400
              }}
            >
              展平后
            </button>
          </div>
        </div>

        {/* Variable delta bar */}
        {(varDiff.added.length > 0 || varDiff.removed.length > 0) && (
          <div
            className="px-5 py-2 border-b flex flex-wrap items-center gap-2 text-xs shrink-0"
            style={{ background: 'var(--bg-list)', borderColor: 'var(--border-soft)' }}
          >
            <span style={{ color: 'var(--text-muted)' }}>变量变化：</span>
            {varDiff.added.map((v) => (
              <span
                key={`add_${v}`}
                className="font-mono-code px-1.5 py-0.5 rounded"
                style={{ background: 'var(--live-bg)', color: 'var(--live-text)' }}
              >
                + {`{{${v}}}`}
              </span>
            ))}
            {varDiff.removed.map((v) => (
              <span
                key={`rem_${v}`}
                className="font-mono-code px-1.5 py-0.5 rounded"
                style={{ background: 'var(--tok-err-bg)', color: 'var(--tok-err-text)' }}
              >
                - {`{{${v}}}`}
              </span>
            ))}
          </div>
        )}

        <div ref={hostRef} id="cm6DiffModalHost" className="flex-1 overflow-y-auto min-h-[340px]" />
      </div>
    </div>
  );
}
