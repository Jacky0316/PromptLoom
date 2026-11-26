import { useEffect, useRef, useState } from 'react';
import { createPromptLoomMergeView } from '../editor/promptLoomCm6';
import type { SyncConflict, SyncConflictResolutionChoice } from '../sync/syncTypes';

interface ConflictResolveModalProps {
  conflicts: SyncConflict[];
  onResolve: (
    conflict: SyncConflict,
    choice: SyncConflictResolutionChoice,
    manualText?: string
  ) => Promise<void>;
  onClose: () => void;
}

export default function ConflictResolveModal({
  conflicts,
  onResolve,
  onClose
}: ConflictResolveModalProps) {
  const [index, setIndex] = useState(0);
  const [manualMode, setManualMode] = useState(false);
  const [manualText, setManualText] = useState('');
  const [resolving, setResolving] = useState(false);
  const mergeHostRef = useRef<HTMLDivElement | null>(null);

  const active = conflicts[index] ?? conflicts[0];

  useEffect(() => {
    setManualMode(false);
    setManualText(active?.localText ?? '');
  }, [active?.id, active?.localText]);

  useEffect(() => {
    if (!active || manualMode || !mergeHostRef.current) return;
    mergeHostRef.current.innerHTML = '';
    const mv = createPromptLoomMergeView({
      parent: mergeHostRef.current,
      docA: active.localText,
      docB: active.remoteText,
      getSnippetKeys: () => new Set()
    });
    return () => {
      mv.destroy();
    };
  }, [active, manualMode]);

  if (!active) return null;

  const handlePick = async (choice: SyncConflictResolutionChoice) => {
    setResolving(true);
    try {
      await onResolve(active, choice, choice === 'manual' ? manualText : undefined);
      setIndex(0);
    } finally {
      setResolving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(15, 23, 42, 0.55)', backdropFilter: 'blur(4px)' }}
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
          <div>
            <div className="font-bold text-sm">
              同步冲突处理（{index + 1} / {conflicts.length}）· {active.entityName}
            </div>
            <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              双端同时修改了同一{active.entityKind === 'draft' ? '提示词草稿' : '公共片段'}；未被采纳的一侧将自动存入本地 30 天备份，绝不丢数据。
            </div>
          </div>
          <button type="button" onClick={onClose} className="cursor-pointer text-xs px-2 py-1">
            稍后处理
          </button>
        </div>

        {!manualMode ? (
          <>
            <div
              className="grid grid-cols-2 px-5 py-1.5 border-b text-xs font-semibold shrink-0"
              style={{ background: 'var(--bg-rail)', borderColor: 'var(--border-soft)' }}
            >
              <span>左侧：本机版本</span>
              <span>右侧：GitHub 远端版本</span>
            </div>
            <div ref={mergeHostRef} className="flex-1 overflow-y-auto min-h-[320px]" />
          </>
        ) : (
          <div className="p-4 flex-1 flex flex-col gap-2">
            <div className="text-xs font-semibold">手动合并最终文本</div>
            <textarea
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
              className="flex-1 min-h-[300px] p-3 rounded-lg border font-mono-code text-xs outline-none"
              style={{
                background: 'var(--bg-canvas)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)'
              }}
            />
          </div>
        )}

        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-2 shrink-0 flex-wrap"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}
        >
          <button
            type="button"
            onClick={() => setManualMode((m) => !m)}
            className="px-3 py-1.5 rounded-md border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-canvas)' }}
          >
            {manualMode ? '返回并排对比' : '手动合并编辑'}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={resolving}
              onClick={() => void handlePick('keep-local')}
              className="px-3 py-1.5 rounded-md border text-xs font-medium cursor-pointer"
              style={{ borderColor: 'var(--accent-border)', color: 'var(--accent)' }}
            >
              采用本机（备份远端）
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void handlePick('keep-remote')}
              className="px-3 py-1.5 rounded-md border text-xs font-medium cursor-pointer"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-canvas)' }}
            >
              采用远端（备份本机）
            </button>
            {manualMode && (
              <button
                type="button"
                disabled={resolving}
                onClick={() => void handlePick('manual')}
                className="px-3.5 py-1.5 rounded-md text-xs font-semibold cursor-pointer"
                style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
              >
                保存手动合并结果
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
