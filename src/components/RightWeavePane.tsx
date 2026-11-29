import { useEffect, useState } from 'react';
import type { Prompt, PromptVersion, Snippet, VariableMeta } from '../core/schema';
import { detectVersionDrift, type VersionDriftItem } from '../core/snippetEngine';
import {
  type ExpansionResult,
  type ExtractedVariable,
  formatRelativeTime,
  renderWithExamples
} from '../core/tokens';
import { type RightTab } from '../store/uiStore';

interface RightWeavePaneProps {
  prompt: Prompt;
  activeTab: RightTab;
  onTabChange: (tab: RightTab) => void;
  expansion: ExpansionResult;
  activeVars: ExtractedVariable[];
  difyRefs: string[];
  versions: PromptVersion[];
  projectSnippets: Snippet[];
  onFocusVar: (name: string | null) => void;
  onUpdateVarMeta: (name: string, patch: Partial<Pick<VariableMeta, 'label' | 'source' | 'example'>>) => void;
  onRemoveUnusedVar: (name: string) => void;
  onSetLiveVersion: (versionId: string) => Promise<void>;
  onCopyFrozenVersion: (version: PromptVersion) => Promise<void>;
  onDiffVersion: (versionId: string) => void;
  onRollbackVersion: (version: PromptVersion) => Promise<void>;
}

export function RightWeavePane({
  prompt,
  activeTab,
  onTabChange,
  expansion,
  activeVars,
  difyRefs,
  versions,
  projectSnippets,
  onFocusVar,
  onUpdateVarMeta,
  onRemoveUnusedVar,
  onSetLiveVersion,
  onCopyFrozenVersion,
  onDiffVersion,
  onRollbackVersion
}: RightWeavePaneProps) {
  const [showUnused, setShowUnused] = useState(false);
  const [liveDrifts, setLiveDrifts] = useState<VersionDriftItem[]>([]);

  const liveVersion = versions.find((v) => v.id === prompt.liveVersionId) ?? null;

  useEffect(() => {
    let cancelled = false;
    if (!liveVersion) {
      setLiveDrifts((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    void detectVersionDrift(liveVersion, projectSnippets).then((res) => {
      if (!cancelled) setLiveDrifts(res);
    });
    return () => {
      cancelled = true;
    };
  }, [liveVersion, projectSnippets]);

  const activeNameSet = new Set(activeVars.map((v) => v.name));
  const unusedNames = Object.keys(prompt.variables).filter((k) => !activeNameSet.has(k));

  const tabs: Array<{ id: RightTab; label: string }> = [
    { id: 'woven', label: '实时展平' },
    { id: 'examples', label: '示例预览' },
    { id: 'vars', label: `变量 (${activeVars.length})` },
    { id: 'versions', label: `版本 (${versions.length})` }
  ];

  return (
    <aside
      className="flex flex-col min-h-0 overflow-hidden"
      style={{ background: 'var(--bg-canvas)' }}
    >
      {/* 40px top bar aligned pixel-for-pixel with editor snippet strip */}
      <div
        className="h-10 shrink-0 px-3.5 flex items-center gap-1 border-b"
        style={{ background: 'var(--bg-rail)', borderColor: 'var(--border-soft)' }}
      >
        {tabs.map((t) => {
          const isActive = activeTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => onTabChange(t.id)}
              className="px-2.5 py-1 rounded-md text-[12.5px] font-medium transition-colors cursor-pointer whitespace-nowrap"
              style={{
                background: isActive ? 'var(--tok-snip-bg)' : 'transparent',
                color: isActive ? 'var(--tok-snip-text)' : 'var(--text-secondary)',
                fontWeight: isActive ? 600 : 500
              }}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4 pb-8">
        {activeTab === 'woven' && (
          <div className="font-mono-code text-[13.5px] leading-[1.78] whitespace-pre-wrap break-words">
            {expansion.segments.map((seg, idx) => {
              if (seg.error) {
                return (
                  <span key={idx} className="pl-tok-err">
                    {seg.text}
                  </span>
                );
              }
              if (seg.source) {
                return (
                  <span key={idx} className="pl-thread-block">
                    <span
                      className="inline-block text-[11px] font-bold mb-1"
                      style={{ color: 'var(--tok-snip-text)' }}
                    >
                      织入自 {`{{@${seg.source}}}`}
                    </span>
                    {'\n'}
                    {seg.text}
                  </span>
                );
              }
              if (seg.tokenType === 'var') {
                return (
                  <span key={idx} className="pl-tok-var">
                    {seg.text}
                  </span>
                );
              }
              if (seg.tokenType === 'dify') {
                return (
                  <span key={idx} className="pl-tok-dify">
                    {seg.text}
                  </span>
                );
              }
              return <span key={idx}>{seg.text}</span>;
            })}
          </div>
        )}

        {activeTab === 'examples' && (
          <div className="font-mono-code text-[13.5px] leading-[1.78] whitespace-pre-wrap break-words">
            {renderWithExamples(expansion.flattened, prompt.variables).map((part, idx) => {
              if (part.substituted) {
                return (
                  <span
                    key={idx}
                    className="pl-tok-var font-semibold"
                    title={part.varName ? `{{${part.varName}}}` : undefined}
                  >
                    {part.text}
                  </span>
                );
              }
              if (part.missingExample) {
                return (
                  <span key={idx} className="pl-tok-dify" title="未填写示例值">
                    {part.text}
                  </span>
                );
              }
              if (part.dify) {
                return (
                  <span key={idx} className="pl-tok-dify">
                    {part.text}
                  </span>
                );
              }
              return <span key={idx}>{part.text}</span>;
            })}
          </div>
        )}

        {activeTab === 'vars' && (
          <div className="space-y-3">
            {activeVars.length === 0 ? (
              <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                正文中暂无 {`{{变量}}`}，输入双花括号即可自动提取
              </div>
            ) : (
              activeVars.map((v) => {
                const meta = Object.prototype.hasOwnProperty.call(prompt.variables, v.name)
                  ? prompt.variables[v.name]
                  : undefined;
                return (
                  <div
                    key={v.name}
                    onMouseEnter={() => onFocusVar(v.name)}
                    onMouseLeave={() => onFocusVar(null)}
                    className="rounded-lg border p-3 grid grid-cols-1 xl:grid-cols-[146px_1fr] gap-2.5 items-start transition-colors"
                    style={{
                      background: 'var(--bg-list)',
                      borderColor: 'var(--border)'
                    }}
                  >
                    <div className="min-w-0">
                      <div
                        className="font-mono-code text-[12.5px] font-bold break-all"
                        style={{ color: 'var(--tok-var-text)' }}
                      >
                        {`{{${v.name}}}`}
                      </div>
                      {v.fromSnippets.length > 0 && (
                        <div className="text-[11px] mt-1" style={{ color: 'var(--tok-snip-text)' }}>
                          来自 {v.fromSnippets[0]}
                        </div>
                      )}
                      {!v.validDify && (
                        <div
                          className="text-[11px] mt-1 px-1.5 py-0.5 rounded"
                          style={{ background: 'var(--warn-bg)', color: 'var(--warn-text)' }}
                        >
                          {v.warning ?? '非标准 Dify 变量名'}
                        </div>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        type="text"
                        placeholder="中文说明"
                        value={meta?.label ?? ''}
                        onChange={(e) => onUpdateVarMeta(v.name, { label: e.target.value })}
                        className="w-full px-2 py-1 rounded-md border text-xs outline-none"
                        style={{
                          background: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-primary)'
                        }}
                      />
                      <input
                        type="text"
                        placeholder="来源备注"
                        value={meta?.source ?? ''}
                        onChange={(e) => onUpdateVarMeta(v.name, { source: e.target.value })}
                        className="w-full px-2 py-1 rounded-md border text-xs outline-none"
                        style={{
                          background: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-primary)'
                        }}
                      />
                      <input
                        type="text"
                        placeholder="示例值（示例预览实时代入）"
                        value={meta?.example ?? ''}
                        onChange={(e) => onUpdateVarMeta(v.name, { example: e.target.value })}
                        className="col-span-2 w-full px-2 py-1 rounded-md border text-xs outline-none"
                        style={{
                          background: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-primary)'
                        }}
                      />
                    </div>
                  </div>
                );
              })
            )}

            {difyRefs.length > 0 && (
              <div
                className="rounded-lg px-3 py-2.5 text-xs"
                style={{ background: 'var(--tok-dify-bg)', color: 'var(--tok-dify-text)' }}
              >
                <span className="font-semibold">已原样保留 Dify 系统引用：</span>
                <span className="font-mono-code">
                  {difyRefs.map((d) => `{{#${d}#}}`).join('  ')}
                </span>
              </div>
            )}

            {unusedNames.length > 0 && (
              <div className="pt-2 border-t" style={{ borderColor: 'var(--border-soft)' }}>
                <button
                  type="button"
                  onClick={() => setShowUnused((s) => !s)}
                  className="px-2.5 py-1 rounded border text-xs cursor-pointer mb-2"
                  style={{
                    background: 'var(--bg-canvas)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-secondary)'
                  }}
                >
                  {showUnused ? '▾' : '▸'} 未使用变量（保留元数据 · {unusedNames.length}）
                </button>
                {showUnused && (
                  <div className="space-y-2">
                    {unusedNames.map((name) => (
                      <div
                        key={name}
                        className="rounded-lg border px-3 py-2 flex items-center justify-between gap-2 text-xs opacity-75"
                        style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
                      >
                        <div className="min-w-0 truncate">
                          <code className="font-mono-code">{`{{${name}}}`}</code>
                          <span className="ml-2" style={{ color: 'var(--text-muted)' }}>
                            {prompt.variables[name]?.label || '无说明'}
                            {prompt.variables[name]?.example
                              ? ` · 示例：${prompt.variables[name]?.example}`
                              : ''}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => onRemoveUnusedVar(name)}
                          className="px-2 py-0.5 rounded border text-[11px] cursor-pointer shrink-0"
                          style={{
                            background: 'var(--bg-canvas)',
                            borderColor: 'var(--border)',
                            color: 'var(--text-secondary)'
                          }}
                        >
                          清理
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === 'versions' && (
          <div className="space-y-3">
            {liveVersion && liveDrifts.length > 0 && (
              <div
                id="versionDriftBanner"
                className="rounded-lg border px-3 py-2.5 text-xs leading-relaxed"
                style={{
                  background: 'var(--warn-bg)',
                  borderColor: 'var(--warn-border)',
                  color: 'var(--warn-text)'
                }}
              >
                <strong>片段漂移提醒</strong>：线上版{' '}
                <code className="font-mono-code">v{liveVersion.versionNo}</code> 冻结的片段{' '}
                {liveDrifts.map((d) => `{{@${d.key}}}`).join('、')}{' '}
                {liveDrifts.some((d) => d.reason === 'deleted') ? '已变更或删除' : '已有更新'}
                。线上快照不受影响，如需生效请发布新版本。
              </div>
            )}

            {versions.length === 0 ? (
              <div className="py-10 text-center space-y-1.5">
                <div className="text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  尚无已发布版本
                </div>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  点击顶栏「发布 v{prompt.nextVersionNo}」冻结当前草稿与嵌套片段快照
                </div>
              </div>
            ) : (
              versions.map((ver) => {
                const isLive = ver.id === prompt.liveVersionId;
                return (
                  <div
                    key={ver.id}
                    className="rounded-lg border p-3.5 space-y-2.5"
                    style={{ background: 'var(--bg-list)', borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <strong className="font-mono-code text-sm">v{ver.versionNo}</strong>
                        {isLive && (
                          <span
                            className="px-1.5 py-0.5 rounded text-[11px] font-semibold"
                            style={{ background: 'var(--live-bg)', color: 'var(--live-text)' }}
                          >
                            线上在用
                          </span>
                        )}
                      </div>
                      <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {formatRelativeTime(ver.createdAt)}
                      </span>
                    </div>
                    <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {ver.note}
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={() => void onSetLiveVersion(ver.id)}
                        className="px-2.5 py-1 rounded border text-[11.5px] cursor-pointer"
                        style={
                          isLive
                            ? {
                                background: 'var(--live-bg)',
                                borderColor: 'var(--live-text)',
                                color: 'var(--live-text)',
                                fontWeight: 600
                              }
                            : {
                                background: 'var(--bg-canvas)',
                                borderColor: 'var(--border)',
                                color: 'var(--text-secondary)'
                              }
                        }
                      >
                        {isLive ? '✓ 线上中' : '设为线上'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void onCopyFrozenVersion(ver)}
                        className="px-2.5 py-1 rounded border text-[11.5px] cursor-pointer"
                        style={{
                          background: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-secondary)'
                        }}
                      >
                        复制冻结版
                      </button>
                      <button
                        type="button"
                        onClick={() => onDiffVersion(ver.id)}
                        className="px-2.5 py-1 rounded border text-[11.5px] cursor-pointer"
                        style={{
                          background: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-secondary)'
                        }}
                      >
                        对比草稿
                      </button>
                      <button
                        type="button"
                        onClick={() => void onRollbackVersion(ver)}
                        className="px-2.5 py-1 rounded border text-[11.5px] cursor-pointer"
                        style={{
                          background: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-secondary)'
                        }}
                      >
                        回滚到草稿
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
