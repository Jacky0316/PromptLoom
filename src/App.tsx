import { useLiveQuery } from 'dexie-react-hooks';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getPrimaryText, type Prompt, type VariableMeta } from './core/schema';
import {
  buildSnippetMap,
  estimateTokens,
  expandTemplate,
  extractVariablesFromTemplate,
  formatRelativeTime,
  renderWithExamples
} from './core/tokens';
import {
  createProject,
  createPrompt,
  db,
  ensureWorkspaceInitialized,
  movePromptToProject,
  purgePromptPermanently,
  removePromptVariableMeta,
  renameProject,
  restorePrompt,
  saveDraftContent,
  softDeleteProject,
  softDeletePrompt,
  SYSTEM_INBOX_ID,
  updatePromptName,
  updatePromptVariableMeta
} from './db/database';
import { CodeEditor } from './components/CodeEditor';
import { CommandPaletteModal, ProjectModal, TrashModal } from './components/Modals';
import { RightWeavePane } from './components/RightWeavePane';
import { type ColorPalette, PALETTE_LABELS, useUiStore } from './store/uiStore';

const PALETTE_SWATCHES: Array<{ id: ColorPalette; color: string }> = [
  { id: 'indigo', color: '#4F46E5' },
  { id: 'cobalt', color: '#2563EB' },
  { id: 'teal', color: '#0F766E' },
  { id: 'ink', color: '#18181B' },
  { id: 'terracotta', color: '#C45A32' }
];

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  document.body.removeChild(ta);
}

export function App() {
  const ui = useUiStore();
  const [ready, setReady] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [copyMenuOpen, setCopyMenuOpen] = useState(false);
  const [projectModal, setProjectModal] = useState<{
    open: boolean;
    mode: 'create' | 'rename';
    projectId?: string;
    initialName?: string;
  }>({ open: false, mode: 'create' });

  // Local editor draft buffer for instant keystroke responsiveness + 400ms debounced IndexedDB persistence
  const [editorText, setEditorText] = useState('');
  const [titleInput, setTitleInput] = useState('');
  const [splitPct, setSplitPct] = useState(50);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const pendingDraftRef = useRef<{ promptId: string; content: string } | null>(null);
  const pendingNewPromptIdRef = useRef<string | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Apply theme & palette attributes to <html>
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', ui.theme);
    if (ui.palette === 'indigo') {
      document.documentElement.removeAttribute('data-palette');
    } else {
      document.documentElement.setAttribute('data-palette', ui.palette);
    }
  }, [ui.theme, ui.palette]);

  // Initialize Dexie workspace on startup
  useEffect(() => {
    ensureWorkspaceInitialized().then(() => setReady(true));
  }, []);

  // Global Cmd/Ctrl+K shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    const onClickOutside = () => setCopyMenuOpen(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onClickOutside);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onClickOutside);
    };
  }, []);

  // Live IndexedDB queries (Single Source of Truth)
  const allProjects = useLiveQuery(() => db.projects.toArray(), [], []);
  const allPrompts = useLiveQuery(() => db.prompts.toArray(), [], []);
  const allDrafts = useLiveQuery(() => db.drafts.toArray(), [], []);
  const allSnippets = useLiveQuery(() => db.snippets.toArray(), [], []);
  const allVersions = useLiveQuery(() => db.versions.toArray(), [], []);

  const activeProjects = useMemo(
    () =>
      allProjects
        .filter((p) => !p.deletedAt)
        .sort((a, b) => (a.isInbox ? -1 : b.isInbox ? 1 : a.createdAt.localeCompare(b.createdAt))),
    [allProjects]
  );

  const activePrompts = useMemo(
    () =>
      allPrompts
        .filter((p) => !p.deletedAt)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [allPrompts]
  );

  const deletedPrompts = useMemo(
    () =>
      allPrompts
        .filter((p) => Boolean(p.deletedAt))
        .sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? '')),
    [allPrompts]
  );

  const activeSnippets = useMemo(
    () => allSnippets.filter((s) => !s.deletedAt),
    [allSnippets]
  );

  const draftMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of allDrafts) {
      map.set(d.promptId, getPrimaryText(d.body));
    }
    return map;
  }, [allDrafts]);

  // Auto-select valid initial project & prompt (respecting newly created prompt before useLiveQuery emits)
  useEffect(() => {
    if (!ready || activeProjects.length === 0) return;
    const validProject = activeProjects.find((p) => p.id === ui.selectedProjectId);
    if (!validProject) {
      const preferred = activeProjects.find((p) => !p.isInbox) ?? activeProjects[0]!;
      ui.setSelectedProjectId(preferred.id);
      return;
    }
    const projectPrompts = activePrompts.filter((p) => p.projectId === validProject.id);
    if (pendingNewPromptIdRef.current) {
      if (projectPrompts.some((p) => p.id === pendingNewPromptIdRef.current)) {
        pendingNewPromptIdRef.current = null;
      } else {
        return;
      }
    }
    const validPrompt = projectPrompts.find((p) => p.id === ui.selectedPromptId);
    if (!validPrompt) {
      ui.setSelectedPromptId(projectPrompts[0]?.id ?? null);
    }
  }, [ready, activeProjects, activePrompts, ui.selectedProjectId, ui.selectedPromptId, ui]);

  const currentProjectId = ui.selectedProjectId ?? SYSTEM_INBOX_ID;
  const currentPrompt = useMemo(
    () => activePrompts.find((p) => p.id === ui.selectedPromptId) ?? null,
    [activePrompts, ui.selectedPromptId]
  );

  // Flush any pending debounced draft write cleanly before switching or leaving page
  const flushPendingDraft = useCallback(async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingDraftRef.current;
    if (pending) {
      pendingDraftRef.current = null;
      await saveDraftContent(pending.promptId, pending.content);
      ui.setSaveStatus('saved');
    }
  }, [ui]);

  useEffect(() => {
    const onPageHide = () => {
      void flushPendingDraft();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [flushPendingDraft]);

  // Sync editor buffer when switching prompts
  const currentPromptId = currentPrompt?.id ?? null;
  const persistedDraftText = currentPromptId ? (draftMap.get(currentPromptId) ?? '') : '';

  useEffect(() => {
    setEditorText(persistedDraftText);
    setTitleInput(currentPrompt?.name ?? '');
    // Only reset local buffer when switching prompt identity or initial load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPromptId, ready]);

  const handleEditorChange = useCallback(
    (nextText: string) => {
      setEditorText(nextText);
      if (!currentPromptId) return;
      pendingDraftRef.current = { promptId: currentPromptId, content: nextText };
      ui.setSaveStatus('saving');
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        const pending = pendingDraftRef.current;
        if (!pending) return;
        pendingDraftRef.current = null;
        void saveDraftContent(pending.promptId, pending.content).then(() => {
          ui.setSaveStatus('saved');
        });
      }, 400);
    },
    [currentPromptId, ui]
  );

  const projectSnippets = useMemo(
    () => activeSnippets.filter((s) => s.projectId === (currentPrompt?.projectId ?? currentProjectId)),
    [activeSnippets, currentPrompt?.projectId, currentProjectId]
  );

  const snippetMap = useMemo(() => buildSnippetMap(projectSnippets), [projectSnippets]);
  const snippetOptions = useMemo(
    () => projectSnippets.map((s) => ({ key: s.key, description: s.description })),
    [projectSnippets]
  );

  const expansion = useMemo(
    () => expandTemplate(editorText, snippetMap, 5),
    [editorText, snippetMap]
  );

  const { activeVars, difyRefs } = useMemo(
    () => extractVariablesFromTemplate(editorText, snippetMap),
    [editorText, snippetMap]
  );

  const currentVersions = useMemo(
    () =>
      currentPromptId
        ? allVersions.filter((v) => v.promptId === currentPromptId).sort((a, b) => b.versionNo - a.versionNo)
        : [],
    [allVersions, currentPromptId]
  );

  const filteredPrompts = useMemo(() => {
    const q = ui.searchQuery.trim().toLowerCase();
    return activePrompts.filter((p) => {
      if (p.projectId !== currentProjectId) return false;
      if (ui.onlyLive && !p.liveVersionId) return false;
      if (!q) return true;
      const body = (draftMap.get(p.id) ?? '').toLowerCase();
      return p.name.toLowerCase().includes(q) || body.includes(q);
    });
  }, [activePrompts, currentProjectId, ui.onlyLive, ui.searchQuery, draftMap]);

  const filteredSnippets = useMemo(() => {
    const q = ui.searchQuery.trim().toLowerCase();
    return activeSnippets.filter((s) => {
      if (s.projectId !== currentProjectId) return false;
      if (!q) return true;
      return s.key.toLowerCase().includes(q) || s.description.toLowerCase().includes(q);
    });
  }, [activeSnippets, currentProjectId, ui.searchQuery]);

  const countPromptsByProject = useCallback(
    (pid: string) => activePrompts.filter((p) => p.projectId === pid).length,
    [activePrompts]
  );

  // Draggable split pane resizer
  const startResizing = () => {
    if (window.innerWidth <= 1180) return;
    document.body.style.userSelect = 'none';
    const onMove = (e: MouseEvent) => {
      const container = splitContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const pct = Math.min(72, Math.max(28, ((e.clientX - rect.left) / rect.width) * 100));
      setSplitPct(pct);
    };
    const onUp = () => {
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleSelectProject = async (pid: string) => {
    await flushPendingDraft();
    ui.setSelectedProjectId(pid);
    const first = activePrompts.find((p) => p.projectId === pid);
    ui.setSelectedPromptId(first?.id ?? null);
    ui.setMobDrawer('none');
  };

  const handleSelectPrompt = async (prompt: Prompt) => {
    await flushPendingDraft();
    ui.setSelectedProjectId(prompt.projectId);
    ui.setSelectedPromptId(prompt.id);
    ui.setAssetTab('prompts');
    ui.setMobDrawer('none');
  };

  const handleCreatePrompt = async () => {
    await flushPendingDraft();
    const defaultText = '你是专业的 AI 助手，请根据 {{user_input}} 输出清晰结论。\n\n{{#sys.query#}}';
    const created = await createPrompt(currentProjectId, '未命名提示词', defaultText);
    pendingNewPromptIdRef.current = created.id;
    setTitleInput(created.name);
    setEditorText(defaultText);
    ui.setAssetTab('prompts');
    ui.setSelectedPromptId(created.id);
    ui.setMobDrawer('none');
    ui.showToast('已新建提示词草稿');
  };

  const handleUpdateVarMeta = (
    name: string,
    patch: Partial<Pick<VariableMeta, 'label' | 'source' | 'example'>>
  ) => {
    if (!currentPromptId) return;
    void updatePromptVariableMeta(currentPromptId, name, patch);
  };

  const handleCopyFlattened = async () => {
    if (expansion.errors.length > 0) {
      ui.showToast(`存在片段错误：${expansion.errors[0]!.message}`);
      return;
    }
    await copyText(expansion.flattened);
    ui.showToast(`已复制展平全文（${expansion.flattened.length} 字符，可直接贴入 Dify）`);
  };

  const inboxProject = activeProjects.find((p) => p.isInbox);
  const customProjects = activeProjects.filter((p) => !p.isInbox);
  const tokenEstimate = estimateTokens(expansion.flattened);

  return (
    <div className="h-screen w-screen flex overflow-hidden" style={{ background: 'var(--bg-app)' }}>
      {/* Mobile drawer backdrop */}
      {ui.mobDrawer !== 'none' && (
        <div
          className="fixed inset-0 z-40"
          style={{ background: 'rgba(15, 23, 42, 0.45)' }}
          onClick={() => ui.setMobDrawer('none')}
        />
      )}

      {/* Column 1: Left Project Rail (222px, V1 comfortable typography + ◧ toggle + 5 palettes) */}
      <aside
        id="rail"
        className={`pl-drawer w-[222px] shrink-0 border-r flex flex-col z-20 ${
          ui.mobDrawer === 'projects' ? 'pl-drawer-open' : ''
        }`}
        style={{ background: 'var(--bg-rail)', borderColor: 'var(--border)' }}
      >
        <div
          className="h-[50px] px-3.5 border-b flex items-center justify-between shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="w-[26px] h-[26px] rounded-[7px] grid place-items-center font-mono-code font-extrabold text-xs"
              style={{
                background: 'var(--brand-grad)',
                color: 'var(--accent-contrast)',
                boxShadow: 'var(--shadow-sm)'
              }}
            >
              AI
            </span>
            <span className="text-[16px] font-bold tracking-tight" style={{ color: 'var(--accent)' }}>
              PromptLoom
            </span>
          </div>
          <button
            type="button"
            id="togListBtn"
            onClick={ui.toggleListOpen}
            title={ui.listOpen ? '收起中间列表' : '展开中间列表'}
            className="hidden md:grid w-7 h-7 rounded-md border place-items-center text-[13px] cursor-pointer transition-colors"
            style={{
              background: !ui.listOpen ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              borderColor: !ui.listOpen ? 'var(--accent-border)' : 'var(--border)',
              color: !ui.listOpen ? 'var(--accent)' : 'var(--text-secondary)'
            }}
          >
            ◧
          </button>
        </div>

        <button
          type="button"
          id="openCmdBtn"
          onClick={() => setCmdOpen(true)}
          className="mx-3 mt-3 mb-1.5 px-2.5 py-1.5 rounded-[7px] border flex items-center justify-between text-[12.5px] cursor-pointer"
          style={{
            background: 'var(--bg-canvas)',
            borderColor: 'var(--border)',
            color: 'var(--text-muted)'
          }}
        >
          <span>快速跳转 / 命令…</span>
          <span
            className="font-mono-code text-[10.5px] px-1.5 py-0.5 rounded border"
            style={{ background: 'var(--bg-subtle)', borderColor: 'var(--border)' }}
          >
            ⌘K
          </span>
        </button>

        <nav id="railNav" className="flex-1 overflow-y-auto px-2.5 py-1.5">
          {inboxProject && (
            <button
              type="button"
              onClick={() => void handleSelectProject(inboxProject.id)}
              className="w-full flex items-center gap-2 px-2.5 py-2 rounded-[7px] text-[13.5px] mb-0.5 cursor-pointer text-left transition-colors"
              style={{
                background: currentProjectId === inboxProject.id ? 'var(--bg-active)' : 'transparent',
                color: currentProjectId === inboxProject.id ? 'var(--accent)' : 'var(--text-secondary)',
                fontWeight: currentProjectId === inboxProject.id ? 600 : 400
              }}
            >
              <span className="text-[13px]">📥</span>
              <span className="truncate flex-1">{inboxProject.name}</span>
              <span className="font-mono-code text-[11.5px] opacity-80">
                {countPromptsByProject(inboxProject.id)}
              </span>
            </button>
          )}

          <div
            className="flex items-center justify-between px-2.5 pt-3 pb-1.5 text-[11px] font-semibold tracking-wide"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>Agent 项目</span>
            <span className="font-mono-code">{customProjects.length}</span>
          </div>

          {customProjects.map((proj) => {
            const active = currentProjectId === proj.id;
            return (
              <div
                key={proj.id}
                className="group flex items-center rounded-[7px] mb-0.5 transition-colors"
                style={{
                  background: active ? 'var(--bg-active)' : 'transparent'
                }}
              >
                <button
                  type="button"
                  onClick={() => void handleSelectProject(proj.id)}
                  className="flex-1 min-w-0 flex items-center gap-2 px-2.5 py-2 text-[13.5px] cursor-pointer text-left"
                  style={{
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                    fontWeight: active ? 600 : 400
                  }}
                >
                  <span className="text-[13px]">❖</span>
                  <span className="truncate flex-1">{proj.name}</span>
                  <span className="font-mono-code text-[11.5px] opacity-80">
                    {countPromptsByProject(proj.id)}
                  </span>
                </button>
                <div className="hidden group-hover:flex items-center pr-1.5 gap-0.5">
                  <button
                    type="button"
                    title="重命名项目"
                    onClick={() =>
                      setProjectModal({
                        open: true,
                        mode: 'rename',
                        projectId: proj.id,
                        initialName: proj.name
                      })
                    }
                    className="p-1 text-[11px] rounded cursor-pointer"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    title="删除项目（提示词将移入草稿箱）"
                    onClick={async () => {
                      await softDeleteProject(proj.id);
                      if (currentProjectId === proj.id) ui.setSelectedProjectId(SYSTEM_INBOX_ID);
                      ui.showToast(`已删除「${proj.name}」，提示词已移入草稿箱`);
                    }}
                    className="p-1 text-[11px] rounded cursor-pointer"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    ✕
                  </button>
                </div>
              </div>
            );
          })}

          <button
            type="button"
            id="addProjBtn"
            onClick={() => setProjectModal({ open: true, mode: 'create' })}
            className="w-full mt-2 px-2.5 py-1.5 rounded-[7px] border border-dashed text-[12.5px] flex items-center gap-1.5 cursor-pointer transition-colors"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            ＋ 新建项目
          </button>
        </nav>

        {/* Sidebar Footer: 5 Cohesive Palettes + Local Status + Theme / Trash */}
        <div
          className="border-t p-2.5 flex flex-col gap-2 shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <div
            className="px-2.5 py-2 rounded-lg border flex flex-col gap-1.5"
            style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-muted)' }}>
              <span>主题色</span>
              <span id="paletteLabel" className="font-semibold" style={{ color: 'var(--accent)' }}>
                {PALETTE_LABELS[ui.palette]}
              </span>
            </div>
            <div id="paletteDots" className="flex items-center justify-between gap-1.5">
              {PALETTE_SWATCHES.map((sw) => (
                <button
                  key={sw.id}
                  type="button"
                  data-pal={sw.id}
                  title={PALETTE_LABELS[sw.id]}
                  onClick={() => {
                    ui.setPalette(sw.id);
                    ui.showToast(`已切换主题色：${PALETTE_LABELS[sw.id]}`);
                  }}
                  className="flex-1 h-5 rounded-md grid place-items-center cursor-pointer border-2 transition-transform hover:-translate-y-0.5"
                  style={{
                    borderColor: ui.palette === sw.id ? 'var(--text-primary)' : 'transparent'
                  }}
                >
                  <span className="w-3 h-3 rounded-full" style={{ background: sw.color }} />
                </button>
              ))}
            </div>
          </div>

          <div
            className="px-2.5 py-1.5 rounded-[7px] border flex items-center gap-2 text-xs"
            style={{
              background: 'var(--bg-canvas)',
              borderColor: 'var(--border)',
              color: 'var(--text-secondary)'
            }}
          >
            <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
            <span className="flex-1 truncate">本地优先 · IndexedDB</span>
          </div>

          <div className="grid grid-cols-2 gap-1">
            <button
              type="button"
              id="themeBtn"
              onClick={ui.toggleTheme}
              className="py-1.5 rounded-md text-xs cursor-pointer transition-colors"
              style={{ color: 'var(--text-secondary)' }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              ◐ {ui.theme === 'dark' ? '浅色' : '深色'}
            </button>
            <button
              type="button"
              id="trashBtn"
              onClick={() => setTrashOpen(true)}
              className="py-1.5 rounded-md text-xs cursor-pointer transition-colors"
              style={{ color: 'var(--text-secondary)' }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              🗑 回收站{deletedPrompts.length > 0 ? ` (${deletedPrompts.length})` : ''}
            </button>
          </div>
        </div>
      </aside>

      {/* Column 2: Collapsible Middle Asset List (262px) */}
      <section
        id="listCol"
        className={`pl-drawer shrink-0 border-r flex flex-col overflow-hidden transition-all duration-200 ${
          ui.mobDrawer === 'list' ? 'pl-drawer-open' : ''
        }`}
        style={{
          width: ui.listOpen ? '262px' : '0px',
          opacity: ui.listOpen ? 1 : 0,
          borderRightWidth: ui.listOpen ? '1px' : '0px',
          background: 'var(--bg-list)',
          borderColor: 'var(--border)'
        }}
      >
        <div
          className="p-3 pb-2.5 border-b flex flex-col gap-2.5 shrink-0"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="grid grid-cols-2 p-0.5 rounded-lg" style={{ background: 'var(--bg-subtle)' }}>
            <button
              type="button"
              onClick={() => ui.setAssetTab('prompts')}
              className="py-1.5 rounded-md text-[12.5px] cursor-pointer transition-all"
              style={{
                background: ui.assetTab === 'prompts' ? 'var(--bg-canvas)' : 'transparent',
                color: ui.assetTab === 'prompts' ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontWeight: ui.assetTab === 'prompts' ? 600 : 500,
                boxShadow: ui.assetTab === 'prompts' ? 'var(--shadow-sm)' : 'none'
              }}
            >
              提示词
            </button>
            <button
              type="button"
              onClick={() => ui.setAssetTab('snippets')}
              className="py-1.5 rounded-md text-[12.5px] cursor-pointer transition-all"
              style={{
                background: ui.assetTab === 'snippets' ? 'var(--bg-canvas)' : 'transparent',
                color: ui.assetTab === 'snippets' ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontWeight: ui.assetTab === 'snippets' ? 600 : 500,
                boxShadow: ui.assetTab === 'snippets' ? 'var(--shadow-sm)' : 'none'
              }}
            >
              公共片段
            </button>
          </div>

          <input
            type="text"
            id="searchBox"
            value={ui.searchQuery}
            onChange={(e) => ui.setSearchQuery(e.target.value)}
            placeholder="搜索名称、变量或正文…"
            className="w-full px-2.5 py-1.5 rounded-[7px] border text-[12.5px] outline-none"
            style={{
              background: 'var(--bg-canvas)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)'
            }}
          />

          <div className="flex items-center justify-between gap-2">
            {ui.assetTab === 'prompts' ? (
              <button
                type="button"
                onClick={ui.toggleOnlyLive}
                className="px-2.5 py-1 rounded-full border text-[11.5px] cursor-pointer transition-colors"
                style={{
                  background: ui.onlyLive ? 'var(--live-bg)' : 'var(--bg-canvas)',
                  borderColor: ui.onlyLive ? 'var(--live-text)' : 'var(--border)',
                  color: ui.onlyLive ? 'var(--live-text)' : 'var(--text-secondary)',
                  fontWeight: ui.onlyLive ? 600 : 400
                }}
              >
                ● 仅看线上在用
              </button>
            ) : (
              <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                项目内片段 ({filteredSnippets.length})
              </span>
            )}
            {ui.assetTab === 'prompts' && (
              <button
                type="button"
                id="newPromptBtn"
                onClick={() => void handleCreatePrompt()}
                className="px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer"
                style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
              >
                + 新建
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {ui.assetTab === 'prompts' ? (
            filteredPrompts.length === 0 ? (
              <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                暂无匹配的提示词
              </div>
            ) : (
              filteredPrompts.map((p) => {
                const isSelected = p.id === currentPromptId;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => void handleSelectPrompt(p)}
                    className="w-full text-left px-3 py-2.5 rounded-[10px] border mb-1 flex flex-col gap-1 cursor-pointer transition-all"
                    style={{
                      background: isSelected ? 'var(--bg-canvas)' : 'transparent',
                      borderColor: isSelected ? 'var(--accent-border)' : 'transparent',
                      boxShadow: isSelected ? 'var(--shadow-card)' : 'none'
                    }}
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="text-[14px] font-semibold truncate flex-1">{p.name}</span>
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ background: 'var(--draft-dot)' }}
                        title="草稿可编辑"
                      />
                    </div>
                    <div className="flex items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      <span
                        className="px-1.5 py-0.5 rounded font-mono-code text-[11px]"
                        style={{
                          background: p.liveVersionId ? 'var(--live-bg)' : 'var(--bg-subtle)',
                          color: p.liveVersionId ? 'var(--live-text)' : 'var(--text-secondary)'
                        }}
                      >
                        {p.liveVersionId ? '线上' : '草稿'}
                      </span>
                      <span>{formatRelativeTime(p.updatedAt)}</span>
                    </div>
                  </button>
                );
              })
            )
          ) : filteredSnippets.length === 0 ? (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              当前项目暂无公共片段
            </div>
          ) : (
            filteredSnippets.map((s) => (
              <div
                key={s.id}
                className="px-3 py-2.5 rounded-[10px] border mb-1.5"
                style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
              >
                <div className="font-mono-code text-[13px] font-semibold" style={{ color: 'var(--tok-snip-text)' }}>
                  {`{{@${s.key}}}`}
                </div>
                <div className="text-xs mt-0.5 truncate" style={{ color: 'var(--text-muted)' }}>
                  {s.description}
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Column 3: Main Dual-Pane Workbench */}
      <main className="flex-1 min-w-0 flex flex-col overflow-hidden" style={{ background: 'var(--bg-canvas)' }}>
        {/* Mobile Header (< 820px) */}
        <div
          className="flex md:hidden h-[46px] px-3 border-b items-center justify-between shrink-0"
          style={{ background: 'var(--bg-rail)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => ui.setMobDrawer('projects')}
              className="px-2 py-1 rounded border text-xs cursor-pointer"
              style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
            >
              ☰ 项目
            </button>
            <button
              type="button"
              onClick={() => ui.setMobDrawer('list')}
              className="px-2 py-1 rounded border text-xs cursor-pointer"
              style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
            >
              ▤ 列表
            </button>
          </div>
          <span className="font-bold text-sm" style={{ color: 'var(--accent)' }}>
            PromptLoom
          </span>
          <button
            type="button"
            onClick={ui.toggleTheme}
            className="px-2 py-1 rounded border text-xs cursor-pointer"
            style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
          >
            ◐
          </button>
        </div>

        {/* Workspace Topbar */}
        <header
          id="topbar"
          className="min-h-[50px] px-4 py-2 md:py-0 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
          style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
        >
          {currentPrompt ? (
            <>
              <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
                <select
                  aria-label="所属项目"
                  value={currentPrompt.projectId}
                  onChange={async (e) => {
                    const nextPid = e.target.value;
                    await movePromptToProject(currentPrompt.id, nextPid);
                    ui.setSelectedProjectId(nextPid);
                    ui.showToast('已移动到目标项目');
                  }}
                  className="text-xs px-2 py-1 rounded-md border outline-none max-w-[165px]"
                  style={{
                    background: 'var(--bg-rail)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-secondary)'
                  }}
                >
                  {activeProjects.map((pr) => (
                    <option key={pr.id} value={pr.id}>
                      {pr.name}
                    </option>
                  ))}
                </select>
                <span className="font-mono-code text-xs" style={{ color: 'var(--text-muted)' }}>
                  /
                </span>
                <input
                  type="text"
                  id="promptTitleInput"
                  value={titleInput}
                  onChange={(e) => {
                    setTitleInput(e.target.value);
                    void updatePromptName(currentPrompt.id, e.target.value);
                  }}
                  className="text-[15px] font-bold px-1.5 py-0.5 rounded-md border border-transparent bg-transparent outline-none min-w-[120px] flex-1 max-w-[280px]"
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={ui.toggleSoloWrite}
                  className="px-2.5 py-1.5 rounded-md border text-xs font-medium cursor-pointer"
                  style={{
                    background: 'var(--bg-elevated)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-primary)'
                  }}
                >
                  {ui.soloWrite ? '◫ 双屏' : '▢ 专注'}
                </button>
                <button
                  type="button"
                  id="deletePromptBtn"
                  title="移入回收站"
                  onClick={async () => {
                    await flushPendingDraft();
                    await softDeletePrompt(currentPrompt.id);
                    ui.showToast(`「${currentPrompt.name}」已移入回收站`);
                  }}
                  className="px-2.5 py-1.5 rounded-md border text-xs cursor-pointer"
                  style={{
                    background: 'var(--bg-elevated)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-secondary)'
                  }}
                >
                  移入回收站
                </button>

                <div className="relative inline-flex">
                  <button
                    type="button"
                    onClick={() => void handleCopyFlattened()}
                    className="px-3 py-1.5 rounded-l-md text-xs font-semibold cursor-pointer"
                    style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
                  >
                    复制展平全文
                  </button>
                  <button
                    type="button"
                    aria-label="更多复制选项"
                    onClick={(e) => {
                      e.stopPropagation();
                      setCopyMenuOpen((o) => !o);
                    }}
                    className="px-2 py-1.5 rounded-r-md text-[10px] border-l border-white/25 cursor-pointer"
                    style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
                  >
                    ▾
                  </button>
                  {copyMenuOpen && (
                    <div
                      className="absolute right-0 top-full mt-1.5 w-44 rounded-lg border p-1 z-50"
                      style={{
                        background: 'var(--bg-elevated)',
                        borderColor: 'var(--border)',
                        boxShadow: 'var(--shadow-md)'
                      }}
                    >
                      <button
                        type="button"
                        onClick={async () => {
                          setCopyMenuOpen(false);
                          await copyText(editorText);
                          ui.showToast('已复制原始模板');
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded text-xs cursor-pointer"
                        onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
                        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      >
                        复制原始模板
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          setCopyMenuOpen(false);
                          const rendered = renderWithExamples(expansion.flattened, currentPrompt.variables)
                            .map((r) => r.text)
                            .join('');
                          await copyText(rendered);
                          ui.showToast('已复制代入示例值全文');
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded text-xs cursor-pointer"
                        onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
                        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      >
                        复制代入示例值全文
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              当前项目暂无提示词，点击「+ 新建」开始编写
            </div>
          )}
        </header>

        {/* Main Split Area */}
        {currentPrompt ? (
          <div
            ref={splitContainerRef}
            className="flex-1 min-h-0 flex flex-col xl:flex-row overflow-hidden"
          >
            {/* Left: CodeMirror 6 Editor Pane */}
            <div
              className="flex flex-col min-h-0 min-w-0 flex-1"
              style={
                !ui.soloWrite
                  ? { flexBasis: `${splitPct}%` }
                  : { flexBasis: '100%' }
              }
            >
              {/* 40px Referenced Snippets Strip */}
              <div
                id="metaStrip"
                className="h-10 shrink-0 px-3.5 border-b flex items-center gap-1.5 overflow-x-auto no-scrollbar"
                style={{ background: 'var(--bg-rail)', borderColor: 'var(--border-soft)' }}
              >
                <span
                  className="text-[11.5px] font-semibold whitespace-nowrap shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                >
                  引用片段
                </span>
                {expansion.usedSnippetKeys.map((k) => (
                  <span
                    key={k}
                    className="font-mono-code text-[11px] px-2 py-0.5 rounded font-medium whitespace-nowrap shrink-0"
                    style={{ background: 'var(--tok-snip-bg)', color: 'var(--tok-snip-text)' }}
                  >
                    {`{{@${k}}}`}
                  </span>
                ))}
                {expansion.errors.map((err, i) => (
                  <span
                    key={i}
                    className="font-mono-code text-[11px] px-2 py-0.5 rounded font-medium whitespace-nowrap shrink-0"
                    style={{ background: 'var(--tok-err-bg)', color: 'var(--tok-err-text)' }}
                  >
                    ✕ {err.message}
                  </span>
                ))}
                {expansion.usedSnippetKeys.length === 0 && expansion.errors.length === 0 && (
                  <span className="text-[11.5px] whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>
                    输入 {`{{@`} 自动补全本项目公共片段
                  </span>
                )}
              </div>

              {/* Real CodeMirror 6 Editor */}
              <div className="flex-1 min-h-0 overflow-hidden">
                <CodeEditor
                  docKey={currentPrompt.id}
                  value={editorText}
                  snippets={snippetOptions}
                  focusVar={ui.focusVar}
                  onChange={handleEditorChange}
                />
              </div>

              {/* 30px Bottom Status Bar */}
              <div
                className="h-[30px] shrink-0 px-3.5 border-t flex items-center justify-between gap-2 font-mono-code text-[11.5px]"
                style={{
                  background: 'var(--bg-rail)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-muted)'
                }}
              >
                <div className="flex items-center gap-3 min-w-0 truncate">
                  <span id="saveStatusText">
                    {ui.saveStatus === 'saving' ? '○ 保存中…' : '● 已自动保存'}
                  </span>
                  {expansion.errors.length > 0 ? (
                    <span className="font-semibold truncate" style={{ color: 'var(--tok-err-text)' }}>
                      ⚠ {expansion.errors[0]!.message}
                    </span>
                  ) : (
                    <span>Dify 兼容</span>
                  )}
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span>
                    {editorText.length} 字符 → 展平 {expansion.flattened.length}
                  </span>
                  <span id="tokenEstimateText">≈ {tokenEstimate} Tokens</span>
                </div>
              </div>
            </div>

            {/* Draggable Resizer + Right Live Weave Pane */}
            {!ui.soloWrite && (
              <>
                <div
                  onMouseDown={startResizing}
                  title="拖拽调节左右宽度"
                  className="h-[5px] xl:h-auto xl:w-[5px] shrink-0 cursor-row-resize xl:cursor-col-resize border-t xl:border-t-0 xl:border-l transition-colors hover:bg-[var(--accent)]"
                  style={{ background: 'var(--border-soft)', borderColor: 'var(--border)' }}
                />
                <div
                  className="flex flex-col min-h-0 min-w-0 flex-1"
                  style={{ flexBasis: `${100 - splitPct}%` }}
                >
                  <RightWeavePane
                    prompt={currentPrompt}
                    activeTab={ui.rightTab}
                    onTabChange={ui.setRightTab}
                    expansion={expansion}
                    activeVars={activeVars}
                    difyRefs={difyRefs}
                    versions={currentVersions}
                    onFocusVar={ui.setFocusVar}
                    onUpdateVarMeta={handleUpdateVarMeta}
                    onRemoveUnusedVar={(name) => {
                      void removePromptVariableMeta(currentPrompt.id, name);
                      ui.showToast('已清理未使用变量元数据');
                    }}
                  />
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="flex-1 grid place-items-center text-sm" style={{ color: 'var(--text-muted)' }}>
            <div className="text-center space-y-3">
              <div>当前项目还没有提示词</div>
              <button
                type="button"
                onClick={() => void handleCreatePrompt()}
                className="px-4 py-2 rounded-lg text-xs font-semibold cursor-pointer"
                style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
              >
                + 新建第一条提示词
              </button>
            </div>
          </div>
        )}
      </main>

      {/* Modals */}
      <CommandPaletteModal
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        projects={activeProjects}
        prompts={activePrompts}
        snippets={activeSnippets}
        onSelectPrompt={(p) => void handleSelectPrompt(p)}
        onSelectProject={(pr) => void handleSelectProject(pr.id)}
        onToggleTheme={ui.toggleTheme}
        onOpenTrash={() => setTrashOpen(true)}
      />

      <ProjectModal
        open={projectModal.open}
        mode={projectModal.mode}
        initialName={projectModal.initialName}
        onClose={() => setProjectModal((s) => ({ ...s, open: false }))}
        onSubmit={async (name) => {
          if (projectModal.mode === 'create') {
            const created = await createProject(name);
            ui.setSelectedProjectId(created.id);
            ui.setSelectedPromptId(null);
            ui.showToast(`已创建项目「${created.name}」`);
          } else if (projectModal.projectId) {
            await renameProject(projectModal.projectId, name);
            ui.showToast(`项目已重命名为「${name}」`);
          }
        }}
      />

      <TrashModal
        open={trashOpen}
        deletedPrompts={deletedPrompts}
        onClose={() => setTrashOpen(false)}
        onRestore={async (pid) => {
          await restorePrompt(pid);
          ui.showToast('已从回收站还原提示词');
        }}
        onPurge={async (pid) => {
          await purgePromptPermanently(pid);
          ui.showToast('已彻底删除该提示词');
        }}
      />

      {/* Toast */}
      {ui.toastMessage && (
        <div
          className="fixed bottom-5 right-5 z-50 px-4 py-2 rounded-lg text-xs font-medium shadow-lg"
          style={{
            background: ui.theme === 'dark' ? '#F1F5F9' : '#0F172A',
            color: ui.theme === 'dark' ? '#0F172A' : '#F8FAFC'
          }}
        >
          {ui.toastMessage}
        </div>
      )}
    </div>
  );
}
