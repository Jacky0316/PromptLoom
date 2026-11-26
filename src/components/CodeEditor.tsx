import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import {
  createPromptLoomEditorExtensions,
  externalSyncAnnotation,
  setFocusVarEffect,
  type SnippetOption
} from '../editor/promptLoomCm6';

interface CodeEditorProps {
  docKey: string;
  value: string;
  snippets: SnippetOption[];
  focusVar: string | null;
  onChange: (next: string) => void;
}

export function CodeEditor({ docKey, value, snippets, focusVar, onChange }: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const snippetsRef = useRef<SnippetOption[]>(snippets);
  const onChangeRef = useRef(onChange);
  const lastDocKeyRef = useRef<string>(docKey);

  snippetsRef.current = snippets;
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: value,
      extensions: createPromptLoomEditorExtensions({
        getSnippets: () => snippetsRef.current,
        onChange: (next) => onChangeRef.current(next)
      })
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    lastDocKeyRef.current = docKey;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Recreate editor state cleanly when switching to a different prompt
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  // Sync external updates (e.g., programmatic restore/reset) without disrupting typing
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        annotations: externalSyncAnnotation.of(true)
      });
    }
  }, [value]);

  // Trigger highlight update when hovering a variable card in right panel
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setFocusVarEffect.of(focusVar) });
  }, [focusVar]);

  return <div ref={hostRef} id="cm6MainEditor" className="h-full w-full overflow-hidden" />;
}
