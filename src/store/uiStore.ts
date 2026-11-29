import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark';
export type ColorPalette = 'indigo' | 'cobalt' | 'teal' | 'ink' | 'terracotta';
export type AssetTab = 'prompts' | 'snippets';
export type RightTab = 'woven' | 'examples' | 'vars' | 'versions';

export const PALETTE_LABELS: Record<ColorPalette, string> = {
  indigo: '靛蓝工坊',
  cobalt: '星际钴蓝',
  teal: '青黛织锦',
  ink: '石墨极简',
  terracotta: '赤陶暖铜'
};

interface PersistedPrefs {
  theme: ThemeMode;
  palette: ColorPalette;
  listOpen: boolean;
  selectedProjectId: string | null;
  selectedPromptId: string | null;
}

const PREFS_KEY = 'promptloom:ui:v1';

function loadPrefs(): Partial<PersistedPrefs> {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? (JSON.parse(raw) as Partial<PersistedPrefs>) : {};
  } catch {
    return {};
  }
}

function savePrefs(patch: Partial<PersistedPrefs>) {
  try {
    const prev = loadPrefs();
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...prev, ...patch }));
  } catch {
    // Ignore storage quota errors in restricted contexts
  }
}

interface UiState {
  theme: ThemeMode;
  palette: ColorPalette;
  listOpen: boolean;
  soloWrite: boolean;
  assetTab: AssetTab;
  rightTab: RightTab;
  selectedProjectId: string | null;
  selectedPromptId: string | null;
  searchQuery: string;
  onlyLive: boolean;
  focusVar: string | null;
  saveStatus: 'saved' | 'saving';
  toastMessage: string | null;
  mobDrawer: 'none' | 'projects' | 'list';

  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setPalette: (palette: ColorPalette) => void;
  toggleListOpen: () => void;
  toggleSoloWrite: () => void;
  setAssetTab: (tab: AssetTab) => void;
  setRightTab: (tab: RightTab) => void;
  setSelectedProjectId: (id: string | null) => void;
  setSelectedPromptId: (id: string | null) => void;
  setSearchQuery: (q: string) => void;
  toggleOnlyLive: () => void;
  setFocusVar: (name: string | null) => void;
  setSaveStatus: (status: 'saved' | 'saving') => void;
  showToast: (msg: string) => void;
  setMobDrawer: (drawer: 'none' | 'projects' | 'list') => void;
}

const initial = loadPrefs();
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export const useUiStore = create<UiState>((set, get) => ({
  theme: initial.theme ?? 'light',
  palette: initial.palette ?? 'cobalt',
  listOpen: initial.listOpen ?? true,
  soloWrite: false,
  assetTab: 'prompts',
  rightTab: 'woven',
  selectedProjectId: initial.selectedProjectId ?? null,
  selectedPromptId: initial.selectedPromptId ?? null,
  searchQuery: '',
  onlyLive: false,
  focusVar: null,
  saveStatus: 'saved',
  toastMessage: null,
  mobDrawer: 'none',

  setTheme: (theme) => {
    if (get().theme === theme) return;
    savePrefs({ theme });
    set({ theme });
  },
  toggleTheme: () => {
    const next: ThemeMode = get().theme === 'dark' ? 'light' : 'dark';
    savePrefs({ theme: next });
    set({ theme: next });
  },
  setPalette: (palette) => {
    if (get().palette === palette) return;
    savePrefs({ palette });
    set({ palette });
  },
  toggleListOpen: () => {
    const next = !get().listOpen;
    savePrefs({ listOpen: next });
    set({ listOpen: next });
  },
  toggleSoloWrite: () => set((s) => ({ soloWrite: !s.soloWrite })),
  setAssetTab: (assetTab) => {
    if (get().assetTab === assetTab) return;
    set({ assetTab });
  },
  setRightTab: (rightTab) => {
    if (get().rightTab === rightTab) return;
    set({ rightTab });
  },
  setSelectedProjectId: (selectedProjectId) => {
    if (get().selectedProjectId === selectedProjectId) return;
    savePrefs({ selectedProjectId });
    set({ selectedProjectId });
  },
  setSelectedPromptId: (selectedPromptId) => {
    if (get().selectedPromptId === selectedPromptId && get().focusVar === null) return;
    savePrefs({ selectedPromptId });
    set({ selectedPromptId, focusVar: null });
  },
  setSearchQuery: (searchQuery) => {
    if (get().searchQuery === searchQuery) return;
    set({ searchQuery });
  },
  toggleOnlyLive: () => set((s) => ({ onlyLive: !s.onlyLive })),
  setFocusVar: (focusVar) => {
    if (get().focusVar === focusVar) return;
    set({ focusVar });
  },
  setSaveStatus: (saveStatus) => {
    if (get().saveStatus === saveStatus) return;
    set({ saveStatus });
  },
  showToast: (msg) => {
    set({ toastMessage: msg });
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => set({ toastMessage: null }), 2400);
  },
  setMobDrawer: (mobDrawer) => {
    if (get().mobDrawer === mobDrawer) return;
    set({ mobDrawer });
  }
}));
