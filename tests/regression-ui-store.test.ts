import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { useUiStore } from '../src/store/uiStore';

describe('Regression: Empty project selection must never trigger infinite re-render loops', () => {
  it('useUiStore setters are idempotent and emit 0 notifications when values are unchanged', () => {
    const store = useUiStore;
    store.getState().setSelectedProjectId('proj_empty');
    store.getState().setSelectedPromptId(null);
    store.getState().setSaveStatus('saved');

    let calls = 0;
    const unsub = store.subscribe(() => {
      calls++;
    });

    try {
      store.getState().setSelectedProjectId('proj_empty');
      store.getState().setSelectedPromptId(null);
      store.getState().setSaveStatus('saved');
      store.getState().setFocusVar(null);
      store.getState().setAssetTab(store.getState().assetTab);
      store.getState().setRightTab(store.getState().rightTab);
      expect(calls).toBe(0);

      // Changing to a genuinely new value still notifies once
      store.getState().setSelectedPromptId('prm_1');
      expect(calls).toBe(1);
    } finally {
      unsub();
    }
  });

  it('App.tsx never places the whole Zustand `ui` store object inside useEffect/useCallback deps', () => {
    const appSource = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    // Match dependency arrays ending with `, ui])` or `[ui])`
    expect(appSource).not.toMatch(/,\s*ui\s*\]\)/);
    expect(appSource).not.toMatch(/\[\s*ui\s*\]\)/);
  });
});
