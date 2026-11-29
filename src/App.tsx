import { useLiveQuery } from 'dexie-react-hooks';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clearEncryptedVault,
  getPatExpiryWarning,
  loadEncryptedVault,
  MemoryVaultSession
} from './core/cryptoVault';
import {
  type Draft,
  getPrimaryText,
  type Project,
  type Prompt,
  type Snippet,
  type VariableMeta
} from './core/schema';
import {
  detectSnippetSaveErrors,
  findMissingSnippetsForMove,
  findReverseReferences,
  validateSnippetKey
} from './core/snippetEngine';
import {
  buildSnippetMap,
  estimateTokens,
  expandTemplate,
  extractVariablesFromTemplate,
  formatRelativeTime,
  renderWithExamples
} from './core/tokens';
import { generateUuidV7 } from './core/uuidv7';
import {
  addLocalBackup,
  createProject,
  createPrompt,
  createSnippet,
  db,
  ensureWorkspaceInitialized,
  loadSyncMeta,
  movePromptToProject,
  publishPromptVersion,
  purgePromptPermanently,
  readFullWorkspace,
  reconcileSyncedWorkspaceToDb,
  removePromptVariableMeta,
  renameProject,
  renameSnippetAndSyncProject,
  restorePrompt,
  restoreSnippet,
  rollbackVersionToDraft,
  saveDraftContent,
  saveSnippetContent,
  saveSyncMeta,
  setLivePromptVersion,
  softDeleteProject,
  softDeletePrompt,
  softDeleteSnippet,
  SYSTEM_INBOX_ID,
  updatePromptName,
  updatePromptVariableMeta
} from './db/database';
import { CodeEditor } from './components/CodeEditor';
import { LockScreen } from './components/LockScreen';
import { CommandPaletteModal, ProjectModal, TrashModal } from './components/Modals';
import { MoveMissingSnippetsModal, PublishVersionModal } from './components/PublishAndMoveModals';
import { RightWeavePane } from './components/RightWeavePane';
import { SettingsSyncModal, type VaultDisplayMeta } from './components/SettingsSyncModal';
import { SnippetWorkspace } from './components/SnippetWorkspace';
import { type ColorPalette, PALETTE_LABELS, useUiStore } from './store/uiStore';
import { acknowledgeConflictInBaseState, resolveSyncConflict, SyncEngine } from './sync/syncEngine';
import {
  createEmptySyncBaseState,
  type SyncBaseState,
  type SyncConflict,
  type SyncConflictResolutionChoice
} from './sync/syncTypes';

const DiffMergeModal = lazy(() => import('./components/DiffMergeModal'));
const ConflictResolveModal = lazy(() => import('./components/ConflictResolveModal'));

const PALETTE_SWATCHES: Array<{ id: ColorPalette; color: string }> = [
  { id: 'indigo', color: '#4F46E5' },
  { id: 'cobalt', color: '#2563EB' },
  { id: 'teal', color: '#0F766E' },
  { id: 'ink', color: '#18181B' },
  { id: 'terracotta', color: '#C45A32' }
];

const vaultSession = new MemoryVaultSession();
const SYNC_BASE_KEY = 'github_sync_base_v1';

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

  // Lock & Vault State (locked mode renders ZERO workspace data & makes ZERO network calls; PAT stays strictly in vaultSession private memory)
  const [locked, setLocked] = useState<boolean>(() => Boolean(loadEncryptedVault()));
  const [vaultMeta, setVaultMeta] = useState<VaultDisplayMeta | null>(null);

  // Modals & Interactive States
  const [cmdOpen, setCmdOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [diffState, setDiffState] = useState<{ open: boolean; leftId?: string; rightId?: string }>({
    open: false
  });
  const [newSnippetOpen, setNewSnippetOpen] = useState(false);
  const [newSnippetKey, setNewSnippetKey] = useState('');
  const [newSnippetDesc, setNewSnippetDesc] = useState('');
  const [newSnippetErr, setNewSnippetErr] = useState<string | null>(null);
  const [selectedSnippetId, setSelectedSnippetId] = useState<string | null>(null);
  const [hoverSnippet, setHoverSnippet] = useState<{ key: string; body: string; desc: string; x: number; y: number } | null>(null);
  const [copyMenuOpen, setCopyMenuOpen] = useState(false);

  const [movePromptPending, setMovePromptPending] = useState<{
    promptId: string;
    targetProject: Project;
    missingSnippets: Snippet[];
  } | null>(null);

  const [projectModal, setProjectModal] = useState<{
    open: boolean;
    mode: 'create' | 'rename';
    projectId?: string;
    initialName?: string;
  }>({ open: false, mode: 'create' });

  // Sync state
  const [syncing, setSyncing] = useState(false);
  const [lastSyncSummary, setLastSyncSummary] = useState<string | null>(null);
  const [syncConflicts, setSyncConflicts] = useState<SyncConflict[]>([]);
  const [showConflictsModal, setShowConflictsModal] = useState(false);

  // Local editor draft buffer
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

  // 30-minute idle auto-lock subscription & activity monitor
  useEffect(() => {
    const unsubscribe = vaultSession.onLock(() => {
      setVaultMeta(null);
      setEditorText('');
      setTitleInput('');
      setSyncConflicts([]);
      setShowConflictsModal(false);
      setLocked(true);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (locked) return;
    const touch = () => vaultSession.touch();
    const events = ['mousemove', 'keydown', 'mousedown', 'touchstart'] as const;
    for (const ev of events) window.addEventListener(ev, touch, { passive: true });
    const interval = setInterval(() => {
      vaultSession.checkIdleTimeout();
    }, 30_000);
    return () => {
      for (const ev of events) window.removeEventListener(ev, touch);
      clearInterval(interval);
    };
  }, [locked]);

  // Initialize Dexie workspace when unlocked
  useEffect(() => {
    if (locked) return;
    ensureWorkspaceInitialized().then(() => setReady(true));
  }, [locked]);

  // Global Cmd/Ctrl+K shortcut
  useEffect(() => {
    if (locked) return;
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
  }, [locked]);

  // Live IndexedDB queries (disabled while locked so no data is read or rendered)
  const allProjects = useLiveQuery(() => (locked ? [] : db.projects.toArray()), [locked], []);
  const allPrompts = useLiveQuery(() => (locked ? [] : db.prompts.toArray()), [locked], []);
  const allDrafts = useLiveQuery(() => (locked ? [] : db.drafts.toArray()), [locked], []);
  const allSnippets = useLiveQuery(() => (locked ? [] : db.snippets.toArray()), [locked], []);
  const allVersions = useLiveQuery(() => (locked ? [] : db.versions.toArray()), [locked], []);
  const allBackups = useLiveQuery(
    () => (locked ? [] : db.backups.orderBy('createdAt').reverse().toArray()),
    [locked],
    []
  );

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

  const deletedSnippets = useMemo(
    () => allSnippets.filter((s) => Boolean(s.deletedAt)),
    [allSnippets]
  );

  const draftMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of allDrafts) {
      map.set(d.promptId, getPrimaryText(d.body));
    }
    return map;
  }, [allDrafts]);

  // Auto-select valid initial project, prompt, and snippet (guarded with equality checks & stable store actions)
  useEffect(() => {
    if (!ready || locked || activeProjects.length === 0) return;
    const store = useUiStore.getState();
    const validProject = activeProjects.find((p) => p.id === ui.selectedProjectId);
    if (!validProject) {
      const preferred = activeProjects.find((p) => !p.isInbox) ?? activeProjects[0]!;
      if (ui.selectedProjectId !== preferred.id) {
        store.setSelectedProjectId(preferred.id);
      }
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
    const fallbackPromptId = projectPrompts[0]?.id ?? null;
    if (!validPrompt && ui.selectedPromptId !== fallbackPromptId) {
      store.setSelectedPromptId(fallbackPromptId);
    }

    const projSnips = activeSnippets.filter((s) => s.projectId === validProject.id);
    const fallbackSnippetId = projSnips[0]?.id ?? null;
    if (!projSnips.some((s) => s.id === selectedSnippetId) && selectedSnippetId !== fallbackSnippetId) {
      setSelectedSnippetId(fallbackSnippetId);
    }
  }, [ready, locked, activeProjects, activePrompts, activeSnippets, ui.selectedProjectId, ui.selectedPromptId, selectedSnippetId]);

  const currentProjectId = ui.selectedProjectId ?? SYSTEM_INBOX_ID;
  const currentPrompt = useMemo(
    () => activePrompts.find((p) => p.id === ui.selectedPromptId) ?? null,
    [activePrompts, ui.selectedPromptId]
  );
  const currentSnippet = useMemo(
    () => activeSnippets.find((s) => s.id === selectedSnippetId) ?? null,
    [activeSnippets, selectedSnippetId]
  );

  // Flush any pending debounced draft write cleanly
  const flushPendingDraft = useCallback(async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingDraftRef.current;
    if (pending) {
      pendingDraftRef.current = null;
      await saveDraftContent(pending.promptId, pending.content);
      useUiStore.getState().setSaveStatus('saved');
    }
  }, []);

  useEffect(() => {
    const onPageHide = () => {
      void flushPendingDraft();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [flushPendingDraft]);

  const currentPromptId = currentPrompt?.id ?? null;
  const persistedDraftText = currentPromptId ? (draftMap.get(currentPromptId) ?? '') : '';

  useEffect(() => {
    setEditorText(persistedDraftText);
    setTitleInput(currentPrompt?.name ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPromptId, ready]);

  // Also sync editor buffer if draft was updated externally (e.g. rollback or snippet rename!)
  const latestDraftRecord = useMemo(
    () => (currentPromptId ? allDrafts.find((d) => d.promptId === currentPromptId) : undefined),
    [allDrafts, currentPromptId]
  );
  useEffect(() => {
    if (!latestDraftRecord || pendingDraftRef.current) return;
    const dbText = getPrimaryText(latestDraftRecord.body);
    if (dbText !== editorText) {
      setEditorText(dbText);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestDraftRecord?.rev]);

  const handleEditorChange = useCallback(
    (nextText: string) => {
      setEditorText(nextText);
      if (!currentPromptId) return;
      pendingDraftRef.current = { promptId: currentPromptId, content: nextText };
      useUiStore.getState().setSaveStatus('saving');
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        const pending = pendingDraftRef.current;
        if (!pending) return;
        pendingDraftRef.current = null;
        void saveDraftContent(pending.promptId, pending.content).then(() => {
          useUiStore.getState().setSaveStatus('saved');
        });
      }, 400);
    },
    [currentPromptId]
  );

  const projectSnippets = useMemo(
    () => activeSnippets.filter((s) => s.projectId === (currentPrompt?.projectId ?? currentProjectId)),
    [activeSnippets, currentPrompt?.projectId, currentProjectId]
  );

  const currentProjectSnippets = useMemo(
    () => activeSnippets.filter((s) => s.projectId === currentProjectId),
    [activeSnippets, currentProjectId]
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

  const versionsByPrompt = useMemo(() => {
    const map = new Map<string, number>();
    for (const v of allVersions) {
      const prev = map.get(v.promptId) ?? 0;
      if (v.versionNo > prev) map.set(v.promptId, v.versionNo);
    }
    return map;
  }, [allVersions]);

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
    return currentProjectSnippets.filter((s) => {
      if (!q) return true;
      return s.key.toLowerCase().includes(q) || s.description.toLowerCase().includes(q);
    });
  }, [currentProjectSnippets, ui.searchQuery]);

  const countPromptsByProject = useCallback(
    (pid: string) => activePrompts.filter((p) => p.projectId === pid).length,
    [activePrompts]
  );

  // Trigger real GitHub Sync (PAT read strictly from vaultSession private memory)
  const handleRunSync = useCallback(async () => {
    const secret = vaultSession.getSecret();
    if (!secret) {
      setSettingsOpen(true);
      return;
    }
    setSyncing(true);
    try {
      await flushPendingDraft();
      const { GitHubAdapter } = await import('./sync/githubAdapter');
      const adapter = new GitHubAdapter({
        pat: secret.pat,
        owner: secret.owner,
        repo: secret.repo,
        branch: secret.branch
      });
      const engine = new SyncEngine(adapter);
      const workspace = await readFullWorkspace();
      const savedBase =
        (await loadSyncMeta<SyncBaseState>(SYNC_BASE_KEY)) ??
        createEmptySyncBaseState(generateUuidV7());

      const result = await engine.sync(workspace, savedBase);
      await reconcileSyncedWorkspaceToDb(result.workspace);
      await saveSyncMeta(SYNC_BASE_KEY, result.baseState);

      if (result.tokenExpiresAt && result.tokenExpiresAt !== secret.expiresAt) {
        setVaultMeta((prev) => (prev ? { ...prev, expiresAt: result.tokenExpiresAt } : prev));
      }

      const summary = result.stats.committed
        ? `已同步 · 上传 ${result.stats.uploadedFiles} / 拉取 ${result.stats.pulledFiles}`
        : result.stats.pulledFiles > 0
          ? `已拉取 ${result.stats.pulledFiles} 项变更`
          : '已是最新（0 变更）';
      setLastSyncSummary(summary);

      if (result.notices.length > 0) {
        useUiStore.getState().showToast(result.notices[0]!);
      } else {
        useUiStore.getState().showToast(`GitHub 同步完成：${summary}`);
      }

      if (result.conflicts.length > 0) {
        setSyncConflicts(result.conflicts);
        setShowConflictsModal(true);
      }
    } catch (err) {
      useUiStore.getState().showToast(`同步失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncing(false);
    }
  }, [flushPendingDraft]);

  const handleResolveConflict = async (
    conflict: SyncConflict,
    choice: SyncConflictResolutionChoice,
    manualText?: string
  ) => {
    const res = resolveSyncConflict({ conflict, choice, manualText });

    // Guard manually merged snippets against cycles/depth violations before saving
    if (res.entityKind === 'snippet') {
      const mergedSnippet = res.resolvedEntity as Snippet;
      const projSnips = activeSnippets.filter((s) => s.projectId === mergedSnippet.projectId);
      const cycleErrs = detectSnippetSaveErrors(mergedSnippet.key, mergedSnippet.content, projSnips, 5);
      if (cycleErrs.length > 0) {
        ui.showToast(`无法保存：${cycleErrs[0]!.message}`);
        return;
      }
      const snipMap = buildSnippetMap(projSnips);
      mergedSnippet.variables = extractVariablesFromTemplate(mergedSnippet.content, snipMap).activeVars.map(
        (v) => v.name
      );
    }

    // Store human-readable text in local 30-day backups (both sides for manual merge)
    if (choice === 'manual') {
      await addLocalBackup({
        entityKind: conflict.entityKind,
        entityId: conflict.entityId,
        entityName: `${conflict.entityName}（手动合并前·本机备份）`,
        content: conflict.localText,
        reason: 'sync-conflict-backup'
      });
      await addLocalBackup({
        entityKind: conflict.entityKind,
        entityId: conflict.entityId,
        entityName: `${conflict.entityName}（手动合并前·远端备份）`,
        content: conflict.remoteText,
        reason: 'sync-conflict-backup'
      });
    } else {
      await addLocalBackup({
        entityKind: conflict.entityKind,
        entityId: conflict.entityId,
        entityName: `${conflict.entityName}（同步冲突放弃侧备份）`,
        content: choice === 'keep-local' ? conflict.remoteText : conflict.localText,
        reason: 'sync-conflict-backup'
      });
    }

    if (res.entityKind === 'draft') {
      const draft = res.resolvedEntity as Draft;
      await db.drafts.put(draft);
      if (draft.promptId === currentPromptId) {
        setEditorText(getPrimaryText(draft.body));
      }
    } else {
      await db.snippets.put(res.resolvedEntity as Snippet);
    }

    const savedBase = await loadSyncMeta<SyncBaseState>(SYNC_BASE_KEY);
    if (savedBase) {
      const updatedBase = await acknowledgeConflictInBaseState(savedBase, conflict);
      await saveSyncMeta(SYNC_BASE_KEY, updatedBase);
    }

    setSyncConflicts((prev) => {
      const next = prev.filter((c) => c.id !== conflict.id);
      if (next.length === 0) setShowConflictsModal(false);
      return next;
    });
    ui.showToast('冲突已解决，未采纳一侧已自动存入本地 30 天备份');
  };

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

  // If locked: render ONLY LockScreen (zero workspace DOM mounted, zero network calls)
  if (locked) {
    const encryptedPayload = loadEncryptedVault();
    return (
      <LockScreen
        hasVault={Boolean(encryptedPayload)}
        onUnlock={async (passphrase) => {
          if (encryptedPayload) {
            const secret = await vaultSession.unlock(encryptedPayload, passphrase);
            setVaultMeta({
              owner: secret.owner,
              repo: secret.repo,
              branch: secret.branch,
              expiresAt: secret.expiresAt ?? null
            });
          }
          setLocked(false);
        }}
        onResetVault={() => {
          clearEncryptedVault();
          vaultSession.lock();
          setVaultMeta(null);
          setLocked(false);
        }}
      />
    );
  }

  const handleSelectProject = async (pid: string) => {
    await flushPendingDraft();
    ui.setSelectedProjectId(pid);
    const first = activePrompts.find((p) => p.projectId === pid);
    ui.setSelectedPromptId(first?.id ?? null);
    const firstSnip = activeSnippets.find((s) => s.projectId === pid);
    setSelectedSnippetId(firstSnip?.id ?? null);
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

  const handleMoveProjectSelect = async (prompt: Prompt, targetProjectId: string) => {
    if (targetProjectId === prompt.projectId) return;
    await flushPendingDraft();
    const fromSnips = activeSnippets.filter((s) => s.projectId === prompt.projectId);
    const toSnips = activeSnippets.filter((s) => s.projectId === targetProjectId);
    const missing = findMissingSnippetsForMove(editorText, fromSnips, toSnips);
    const targetProject = activeProjects.find((p) => p.id === targetProjectId);
    if (missing.length > 0 && targetProject) {
      setMovePromptPending({ promptId: prompt.id, targetProject, missingSnippets: missing });
      return;
    }
    await movePromptToProject(prompt.id, targetProjectId);
    ui.setSelectedProjectId(targetProjectId);
    ui.showToast('已移动到目标项目');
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
  const liveVersionOfCurrent = currentVersions.find((v) => v.id === currentPrompt?.liveVersionId) ?? null;
  const expiryWarning = getPatExpiryWarning(vaultMeta?.expiresAt);
  const trashCount = deletedPrompts.length + deletedSnippets.length;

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

      {/* Column 1: Left Project Rail (222px) */}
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
                style={{ background: active ? 'var(--bg-active)' : 'transparent' }}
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

        {/* Sidebar Footer */}
        <div
          className="border-t p-2.5 flex flex-col gap-2 shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          {/* 5 Cohesive Color Palettes */}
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

          {/* Sync Status Pill */}
          <button
            type="button"
            id="syncPillBtn"
            onClick={() =>
              syncConflicts.length > 0 ? setShowConflictsModal(true) : void handleRunSync()
            }
            className="w-full px-2.5 py-1.5 rounded-[7px] border flex items-center gap-2 text-xs cursor-pointer text-left"
            style={{
              background: 'var(--bg-canvas)',
              borderColor:
                syncConflicts.length > 0 || expiryWarning.status === 'expiring_soon'
                  ? 'var(--warn-border)'
                  : 'var(--border)',
              color: 'var(--text-secondary)'
            }}
          >
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                syncing
                  ? 'bg-amber-500 animate-pulse'
                  : syncConflicts.length > 0
                    ? 'bg-amber-500'
                    : vaultMeta
                      ? 'bg-emerald-500'
                      : 'bg-slate-400'
              }`}
            />
            <span className="flex-1 truncate">
              {syncing
                ? '正在同步…'
                : syncConflicts.length > 0
                  ? `待处理冲突 (${syncConflicts.length})`
                  : vaultMeta
                    ? lastSyncSummary ?? `GitHub · ${vaultMeta.repo}`
                    : '本地模式 · 配置同步'}
            </span>
          </button>

          {/* Tools Row */}
          <div className="grid grid-cols-4 gap-1">
            <button
              type="button"
              id="themeBtn"
              onClick={ui.toggleTheme}
              title="切换深浅色"
              className="py-1.5 rounded-md text-xs cursor-pointer"
              style={{ color: 'var(--text-secondary)' }}
            >
              ◐
            </button>
            <button
              type="button"
              id="trashBtn"
              onClick={() => setTrashOpen(true)}
              title={`回收站 (${trashCount})`}
              className="py-1.5 rounded-md text-xs cursor-pointer"
              style={{ color: 'var(--text-secondary)' }}
            >
              🗑{trashCount > 0 ? trashCount : ''}
            </button>
            <button
              type="button"
              id="settingsBtn"
              onClick={() => setSettingsOpen(true)}
              title="同步、导入导出与备份设置"
              className="py-1.5 rounded-md text-xs cursor-pointer"
              style={{ color: 'var(--text-secondary)' }}
            >
              ⚙
            </button>
            <button
              type="button"
              id="lockBtn"
              onClick={async () => {
                await flushPendingDraft();
                vaultSession.lock();
                setVaultMeta(null);
                setEditorText('');
                setTitleInput('');
                setSyncConflicts([]);
                setShowConflictsModal(false);
                setLocked(true);
              }}
              title="立即锁屏保护"
              className="py-1.5 rounded-md text-xs cursor-pointer"
              style={{ color: 'var(--text-secondary)' }}
            >
              🔒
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
              id="tabPromptsBtn"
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
              id="tabSnippetsBtn"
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
                本项目片段 ({filteredSnippets.length})
              </span>
            )}
            <button
              type="button"
              id="newPromptBtn"
              onClick={() => {
                if (ui.assetTab === 'prompts') {
                  void handleCreatePrompt();
                } else {
                  setNewSnippetKey('');
                  setNewSnippetDesc('');
                  setNewSnippetErr(null);
                  setNewSnippetOpen(true);
                }
              }}
              className="px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer"
              style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
            >
              + 新建
            </button>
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
                const liveVer = allVersions.find((v) => v.id === p.liveVersionId);
                const maxVerNo = versionsByPrompt.get(p.id);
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
                      />
                    </div>
                    <div className="flex items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      {liveVer ? (
                        <span
                          className="px-1.5 py-0.5 rounded font-semibold text-[11px]"
                          style={{ background: 'var(--live-bg)', color: 'var(--live-text)' }}
                        >
                          线上 v{liveVer.versionNo}
                        </span>
                      ) : (
                        <span
                          className="px-1.5 py-0.5 rounded font-mono-code text-[11px]"
                          style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
                        >
                          {maxVerNo ? `v${maxVerNo}` : '草稿'}
                        </span>
                      )}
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
            filteredSnippets.map((s) => {
              const isSelected = s.id === selectedSnippetId;
              const refsCount = findReverseReferences(
                s.key,
                s.projectId,
                activePrompts,
                draftMap,
                currentProjectSnippets
              ).length;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    setSelectedSnippetId(s.id);
                    ui.setMobDrawer('none');
                  }}
                  className="w-full text-left px-3 py-2.5 rounded-[10px] border mb-1 flex flex-col gap-1 cursor-pointer transition-all"
                  style={{
                    background: isSelected ? 'var(--bg-canvas)' : 'transparent',
                    borderColor: isSelected ? 'var(--accent-border)' : 'transparent',
                    boxShadow: isSelected ? 'var(--shadow-card)' : 'none'
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="font-mono-code text-[13px] font-semibold truncate"
                      style={{ color: 'var(--tok-snip-text)' }}
                    >
                      {`{{@${s.key}}}`}
                    </span>
                    <span
                      className="px-1.5 py-0.5 rounded font-mono-code text-[10.5px] shrink-0"
                      style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
                    >
                      {refsCount} 引用
                    </span>
                  </div>
                  <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                    {s.description || '无说明'}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* Column 3: Main Workbench (Prompt Editor OR Snippet Editor) */}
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

        {ui.assetTab === 'snippets' ? (
          currentSnippet ? (
            <SnippetWorkspace
              snippet={currentSnippet}
              projectSnippets={currentProjectSnippets}
              allPrompts={activePrompts}
              draftMap={draftMap}
              onSave={async (patch) => {
                await saveSnippetContent(currentSnippet.id, patch);
                ui.showToast('公共片段已保存（已发布历史版本快照不受影响）');
              }}
              onRename={async (nextKey) => {
                const res = await renameSnippetAndSyncProject(currentSnippet.id, nextKey);
                ui.showToast(
                  `已改名为 {{@${nextKey}}}，同步更新 ${res.updatedDrafts} 篇草稿 / ${res.updatedSnippets} 个片段`
                );
              }}
              onDelete={async () => {
                await softDeleteSnippet(currentSnippet.id);
                ui.showToast(`片段 {{@${currentSnippet.key}}} 已移入回收站`);
              }}
              onJumpToPrompt={(pid) => {
                const target = activePrompts.find((p) => p.id === pid);
                if (target) void handleSelectPrompt(target);
              }}
              onJumpToSnippet={(sid) => setSelectedSnippetId(sid)}
            />
          ) : (
            <div className="flex-1 grid place-items-center text-sm" style={{ color: 'var(--text-muted)' }}>
              <div className="text-center space-y-3">
                <div>当前项目暂无公共片段</div>
                <button
                  type="button"
                  onClick={() => {
                    setNewSnippetKey('');
                    setNewSnippetDesc('');
                    setNewSnippetErr(null);
                    setNewSnippetOpen(true);
                  }}
                  className="px-4 py-2 rounded-lg text-xs font-semibold cursor-pointer"
                  style={{ background: 'var(--accent)', color: 'var(--accent-contrast)' }}
                >
                  + 新建第一个公共片段
                </button>
              </div>
            </div>
          )
        ) : (
          <>
            {/* Prompt Workspace Topbar */}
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
                      onChange={(e) => void handleMoveProjectSelect(currentPrompt, e.target.value)}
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
                      maxLength={120}
                      value={titleInput}
                      onChange={(e) => {
                        setTitleInput(e.target.value);
                        void updatePromptName(currentPrompt.id, e.target.value);
                      }}
                      className="text-[15px] font-bold px-1.5 py-0.5 rounded-md border border-transparent bg-transparent outline-none min-w-[120px] flex-1 max-w-[260px]"
                      style={{ color: 'var(--text-primary)' }}
                    />
                    {liveVersionOfCurrent && (
                      <span
                        className="px-1.5 py-0.5 rounded text-[11px] font-semibold shrink-0"
                        style={{ background: 'var(--live-bg)', color: 'var(--live-text)' }}
                      >
                        线上 v{liveVersionOfCurrent.versionNo}
                      </span>
                    )}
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
                      id="openDiffBtn"
                      onClick={() => setDiffState({ open: true })}
                      className="px-2.5 py-1.5 rounded-md border text-xs font-medium cursor-pointer"
                      style={{
                        background: 'var(--bg-elevated)',
                        borderColor: 'var(--border)',
                        color: 'var(--text-primary)'
                      }}
                    >
                      Diff 对比
                    </button>
                    <button
                      type="button"
                      id="openPublishBtn"
                      onClick={() => setPublishOpen(true)}
                      className="px-2.5 py-1.5 rounded-md border text-xs font-medium cursor-pointer"
                      style={{
                        background: 'var(--bg-elevated)',
                        borderColor: 'var(--border)',
                        color: 'var(--text-primary)'
                      }}
                    >
                      发布 v{currentPrompt.nextVersionNo}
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
                      className="px-2 py-1.5 rounded-md border text-xs cursor-pointer"
                      style={{
                        background: 'var(--bg-elevated)',
                        borderColor: 'var(--border)',
                        color: 'var(--text-secondary)'
                      }}
                    >
                      🗑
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
                          >
                            复制原始模板
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              setCopyMenuOpen(false);
                              const rendered = renderWithExamples(
                                expansion.flattened,
                                currentPrompt.variables
                              )
                                .map((r) => r.text)
                                .join('');
                              await copyText(rendered);
                              ui.showToast('已复制代入示例值全文');
                            }}
                            className="w-full text-left px-2.5 py-1.5 rounded text-xs cursor-pointer"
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
                  style={!ui.soloWrite ? { flexBasis: `${splitPct}%` } : { flexBasis: '100%' }}
                >
                  {/* 40px Referenced Snippets Strip with Hover Preview & Jump */}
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
                      <button
                        key={k}
                        type="button"
                        onMouseEnter={(e) => {
                          const s = snippetMap[k];
                          if (!s) return;
                          const rect = e.currentTarget.getBoundingClientRect();
                          setHoverSnippet({
                            key: s.key,
                            desc: s.description,
                            body: expandTemplate(s.content, snippetMap, 5).flattened,
                            x: Math.min(window.innerWidth - 360, Math.max(12, rect.left)),
                            y: rect.bottom + 8
                          });
                        }}
                        onMouseLeave={() => setHoverSnippet(null)}
                        onClick={() => {
                          setHoverSnippet(null);
                          const s = snippetMap[k];
                          if (s) {
                            setSelectedSnippetId(s.id);
                            ui.setAssetTab('snippets');
                          }
                        }}
                        className="font-mono-code text-[11px] px-2 py-0.5 rounded font-medium whitespace-nowrap shrink-0 cursor-pointer"
                        style={{ background: 'var(--tok-snip-bg)', color: 'var(--tok-snip-text)' }}
                      >
                        {`{{@${k}}}`}
                      </button>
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

                {/* Resizer + Right Live Weave Pane */}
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
                        projectSnippets={projectSnippets}
                        onFocusVar={ui.setFocusVar}
                        onUpdateVarMeta={(name, patch: Partial<Pick<VariableMeta, 'label' | 'source' | 'example'>>) => {
                          if (currentPromptId) void updatePromptVariableMeta(currentPromptId, name, patch);
                        }}
                        onRemoveUnusedVar={(name) => {
                          void removePromptVariableMeta(currentPrompt.id, name);
                          ui.showToast('已清理未使用变量元数据');
                        }}
                        onSetLiveVersion={async (vid) => {
                          await setLivePromptVersion(currentPrompt.id, vid);
                          ui.showToast('已更新线上在用版本');
                        }}
                        onCopyFrozenVersion={async (ver) => {
                          await copyText(ver.flattened);
                          ui.showToast(`已复制 v${ver.versionNo} 冻结展平全文（${ver.flattened.length} 字符）`);
                        }}
                        onDiffVersion={(vid) =>
                          setDiffState({ open: true, leftId: vid, rightId: 'draft' })
                        }
                        onRollbackVersion={async (ver) => {
                          await flushPendingDraft();
                          await rollbackVersionToDraft(currentPrompt.id, ver.id);
                          setEditorText(getPrimaryText(ver.body));
                          ui.showToast(`已回滚 v${ver.versionNo} 到草稿（旧草稿已自动存入本地备份）`);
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
          </>
        )}
      </main>

      {/* Snippet Hover Preview Popover */}
      {hoverSnippet && (
        <div
          className="fixed z-50 w-[350px] max-h-64 overflow-y-auto rounded-xl border p-3 pointer-events-none"
          style={{
            left: hoverSnippet.x,
            top: hoverSnippet.y,
            background: 'var(--bg-elevated)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-md)'
          }}
        >
          <div className="flex items-center justify-between mb-1">
            <span className="font-mono-code text-xs font-bold" style={{ color: 'var(--tok-snip-text)' }}>
              {`{{@${hoverSnippet.key}}}`}
            </span>
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              点击跳转编辑
            </span>
          </div>
          {hoverSnippet.desc && (
            <div className="text-[11.5px] mb-1.5" style={{ color: 'var(--text-muted)' }}>
              {hoverSnippet.desc}
            </div>
          )}
          <pre
            className="font-mono-code text-[11.5px] whitespace-pre-wrap leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {hoverSnippet.body}
          </pre>
        </div>
      )}

      {/* New Snippet Modal */}
      {newSnippetOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(15, 23, 42, 0.5)', backdropFilter: 'blur(4px)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewSnippetOpen(false);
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
              <span>新建项目内公共片段</span>
              <button type="button" onClick={() => setNewSnippetOpen(false)} className="cursor-pointer text-xs">
                ✕
              </button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const check = validateSnippetKey(newSnippetKey.trim());
                if (!check.valid) {
                  setNewSnippetErr(check.error ?? '键名不合法');
                  return;
                }
                try {
                  const created = await createSnippet(
                    currentProjectId,
                    newSnippetKey.trim(),
                    newSnippetDesc.trim() || '项目公共片段'
                  );
                  setSelectedSnippetId(created.id);
                  ui.setAssetTab('snippets');
                  setNewSnippetOpen(false);
                  ui.showToast(`已创建公共片段 {{@${created.key}}}`);
                } catch (err) {
                  setNewSnippetErr(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              <div className="p-4 space-y-2.5 text-xs">
                <input
                  autoFocus
                  type="text"
                  placeholder="片段引用键（如 refund_policy）"
                  value={newSnippetKey}
                  onChange={(e) => setNewSnippetKey(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border font-mono-code outline-none"
                  style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                />
                <input
                  type="text"
                  placeholder="用途说明（可选）"
                  value={newSnippetDesc}
                  onChange={(e) => setNewSnippetDesc(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border outline-none"
                  style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)' }}
                />
                {newSnippetErr && (
                  <div style={{ color: 'var(--tok-err-text)' }}>{newSnippetErr}</div>
                )}
              </div>
              <div
                className="px-4 py-3 border-t flex justify-end gap-2"
                style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}
              >
                <button
                  type="button"
                  onClick={() => setNewSnippetOpen(false)}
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
                  创建片段
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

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
        deletedSnippets={deletedSnippets}
        onClose={() => setTrashOpen(false)}
        onRestorePrompt={async (pid) => {
          await restorePrompt(pid);
          ui.showToast('已从回收站还原提示词');
        }}
        onPurgePrompt={async (pid) => {
          await purgePromptPermanently(pid);
          ui.showToast('已彻底删除该提示词');
        }}
        onRestoreSnippet={async (sid) => {
          await restoreSnippet(sid);
          ui.showToast('已从回收站还原公共片段');
        }}
      />

      {currentPrompt && (
        <PublishVersionModal
          open={publishOpen}
          prompt={currentPrompt}
          expansion={expansion}
          onClose={() => setPublishOpen(false)}
          onPublish={async (note, setAsLive) => {
            await flushPendingDraft();
            const ver = await publishPromptVersion(currentPrompt.id, note, setAsLive);
            ui.setRightTab('versions');
            ui.showToast(`已发布不可变快照 v${ver.versionNo}`);
          }}
        />
      )}

      {currentPrompt && diffState.open && (
        <Suspense fallback={null}>
          <DiffMergeModal
            open={diffState.open}
            prompt={currentPrompt}
            draftText={editorText}
            versions={currentVersions}
            projectSnippets={projectSnippets}
            initialLeftId={diffState.leftId}
            initialRightId={diffState.rightId}
            onClose={() => setDiffState({ open: false })}
          />
        </Suspense>
      )}

      <MoveMissingSnippetsModal
        open={Boolean(movePromptPending)}
        targetProject={movePromptPending?.targetProject ?? null}
        missingSnippets={movePromptPending?.missingSnippets ?? []}
        onCancel={() => setMovePromptPending(null)}
        onMoveOnly={async () => {
          if (!movePromptPending) return;
          await movePromptToProject(movePromptPending.promptId, movePromptPending.targetProject.id);
          ui.setSelectedProjectId(movePromptPending.targetProject.id);
          setMovePromptPending(null);
          ui.showToast('已移动提示词（请注意补齐缺失片段）');
        }}
        onMoveWithCopy={async () => {
          if (!movePromptPending) return;
          await movePromptToProject(
            movePromptPending.promptId,
            movePromptPending.targetProject.id,
            movePromptPending.missingSnippets
          );
          ui.setSelectedProjectId(movePromptPending.targetProject.id);
          const cnt = movePromptPending.missingSnippets.length;
          setMovePromptPending(null);
          ui.showToast(`已连带复制 ${cnt} 个公共片段并完成移动`);
        }}
      />

      <SettingsSyncModal
        open={settingsOpen}
        vaultMeta={vaultMeta}
        backups={allBackups}
        lastSyncSummary={lastSyncSummary}
        syncing={syncing}
        onClose={() => setSettingsOpen(false)}
        onVaultSaved={(sec) => {
          vaultSession.activateSecret(sec);
          setVaultMeta({
            owner: sec.owner,
            repo: sec.repo,
            branch: sec.branch,
            expiresAt: sec.expiresAt ?? null
          });
        }}
        onVaultCleared={() => {
          vaultSession.lock();
          setVaultMeta(null);
        }}
        onTriggerSync={handleRunSync}
        onToast={ui.showToast}
      />

      {showConflictsModal && syncConflicts.length > 0 && (
        <Suspense fallback={null}>
          <ConflictResolveModal
            conflicts={syncConflicts}
            onResolve={handleResolveConflict}
            onClose={() => setShowConflictsModal(false)}
          />
        </Suspense>
      )}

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
