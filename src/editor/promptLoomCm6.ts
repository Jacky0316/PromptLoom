import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult
} from '@codemirror/autocomplete';
import { MergeView } from '@codemirror/merge';
import {
  Annotation,
  EditorState,
  type Extension,
  RangeSetBuilder,
  StateEffect,
  StateField
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  lineNumbers,
  ViewPlugin,
  type ViewUpdate
} from '@codemirror/view';
import { tokenizePromptTemplate } from '../core/difyRules';

export interface SnippetOption {
  key: string;
  description: string;
}

export const setFocusVarEffect = StateEffect.define<string | null>();
export const externalSyncAnnotation = Annotation.define<boolean>();

const focusVarField = StateField.define<string | null>({
  create: () => null,
  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setFocusVarEffect)) return eff.value;
    }
    return value;
  }
});

const varMark = Decoration.mark({ class: 'cm-pl-var' });
const varFocusMark = Decoration.mark({ class: 'cm-pl-var cm-pl-var-focus' });
const varWarnMark = Decoration.mark({ class: 'cm-pl-var cm-pl-var-warn' });
const snippetMark = Decoration.mark({ class: 'cm-pl-snippet' });
const snippetErrMark = Decoration.mark({ class: 'cm-pl-snippet-err' });
const difyMark = Decoration.mark({ class: 'cm-pl-dify' });

function buildDecorations(view: EditorView, validSnippetKeys: ReadonlySet<string>): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const focusVar = view.state.field(focusVarField, false) ?? null;

  for (const { from, to } of view.visibleRanges) {
    const slice = view.state.doc.sliceString(from, to);
    const tokens = tokenizePromptTemplate(slice);
    for (const tk of tokens) {
      if (tk.type === 'text') continue;
      const absFrom = from + tk.from;
      const absTo = from + tk.to;
      if (tk.type === 'var') {
        if (focusVar && tk.name === focusVar) {
          builder.add(absFrom, absTo, varFocusMark);
        } else {
          builder.add(absFrom, absTo, tk.validDify ? varMark : varWarnMark);
        }
      } else if (tk.type === 'snippet') {
        const exists = validSnippetKeys.has(tk.key);
        builder.add(absFrom, absTo, exists ? snippetMark : snippetErrMark);
      } else if (tk.type === 'dify') {
        builder.add(absFrom, absTo, difyMark);
      }
    }
  }
  return builder.finish();
}

export function promptLoomHighlightExtension(getSnippetKeys: () => ReadonlySet<string>): Extension {
  return [
    focusVarField,
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = buildDecorations(view, getSnippetKeys());
        }
        update(update: ViewUpdate) {
          const focusChanged = update.transactions.some((tr) =>
            tr.effects.some((e) => e.is(setFocusVarEffect))
          );
          if (update.docChanged || update.viewportChanged || focusChanged) {
            this.decorations = buildDecorations(update.view, getSnippetKeys());
          }
        }
      },
      { decorations: (v) => v.decorations }
    )
  ];
}

export function promptLoomSnippetCompletion(getSnippets: () => SnippetOption[]): Extension {
  const source = (context: CompletionContext): CompletionResult | null => {
    const match = context.matchBefore(/\{\{@[a-zA-Z0-9_-]*/);
    if (!match) return null;
    if (match.from === match.to && !context.explicit) return null;

    const options: Completion[] = getSnippets().map((s) => ({
      label: `{{@${s.key}}}`,
      detail: s.description,
      type: 'keyword',
      apply: (view, _completion, from, to) => {
        const nextTwo = view.state.doc.sliceString(to, to + 2);
        const replaceTo = nextTwo === '}}' ? to + 2 : to;
        const insert = `{{@${s.key}}}`;
        view.dispatch({
          changes: { from, to: replaceTo, insert },
          selection: { anchor: from + insert.length }
        });
      }
    }));

    return {
      from: match.from,
      options,
      validFor: /^\{\{@[a-zA-Z0-9_-]*$/
    };
  };

  return autocompletion({
    override: [source],
    activateOnTyping: true,
    icons: false
  });
}

export const promptLoomTheme = EditorView.theme({
  '&': {
    fontSize: '13.5px',
    fontFamily: '"JetBrains Mono", "Cascadia Code", "SFMono-Regular", Consolas, "PingFang SC", monospace',
    backgroundColor: 'var(--bg-canvas)',
    color: 'var(--text-primary)',
    height: '100%'
  },
  '&.cm-focused': {
    outline: 'none'
  },
  '.cm-scroller': {
    lineHeight: '1.78',
    overflow: 'auto'
  },
  '.cm-content': {
    padding: '18px 20px 48px',
    caretColor: 'var(--accent)'
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)'
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--selection-bg)'
  },
  '.cm-gutters': {
    backgroundColor: 'var(--gutter-bg)',
    color: 'var(--text-muted)',
    borderRight: '1px solid var(--border-soft)',
    paddingRight: '4px'
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 10px',
    fontSize: '12px'
  },
  '.cm-pl-var': {
    backgroundColor: 'var(--tok-var-bg)',
    color: 'var(--tok-var-text)',
    borderRadius: '4px',
    padding: '1px 3px'
  },
  '.cm-pl-var-focus': {
    outline: '2px solid var(--tok-var-text)'
  },
  '.cm-pl-var-warn': {
    textDecoration: 'wavy underline var(--draft-dot)'
  },
  '.cm-pl-snippet': {
    backgroundColor: 'var(--tok-snip-bg)',
    color: 'var(--tok-snip-text)',
    fontWeight: '600',
    borderRadius: '4px',
    padding: '1px 3px'
  },
  '.cm-pl-snippet-err': {
    backgroundColor: 'var(--tok-err-bg)',
    color: 'var(--tok-err-text)',
    borderRadius: '4px',
    padding: '1px 3px',
    textDecoration: 'wavy underline var(--tok-err-text)'
  },
  '.cm-pl-dify': {
    backgroundColor: 'var(--tok-dify-bg)',
    color: 'var(--tok-dify-text)',
    borderRadius: '4px',
    padding: '1px 3px'
  },
  '.cm-tooltip.cm-tooltip-autocomplete': {
    border: '1px solid var(--border)',
    borderRadius: '8px',
    boxShadow: 'var(--shadow-md)',
    backgroundColor: 'var(--bg-elevated)',
    color: 'var(--text-primary)',
    overflow: 'hidden'
  },
  '.cm-tooltip-autocomplete ul li': {
    padding: '5px 10px'
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--bg-active)',
    color: 'var(--accent)'
  }
});

export function createPromptLoomEditorExtensions(opts: {
  getSnippets: () => SnippetOption[];
  onChange?: (value: string) => void;
}): Extension[] {
  const getKeys = () => new Set(opts.getSnippets().map((s) => s.key));
  const exts: Extension[] = [
    lineNumbers(),
    EditorView.lineWrapping,
    promptLoomTheme,
    promptLoomHighlightExtension(getKeys),
    promptLoomSnippetCompletion(opts.getSnippets)
  ];
  if (opts.onChange) {
    const cb = opts.onChange;
    exts.push(
      EditorView.updateListener.of((u) => {
        if (!u.docChanged) return;
        const isExternalOnly =
          u.transactions.length > 0 &&
          u.transactions.every((tr) => tr.annotation(externalSyncAnnotation) === true);
        if (!isExternalOnly) {
          cb(u.state.doc.toString());
        }
      })
    );
  }
  return exts;
}

export function createPromptLoomMergeView(opts: {
  parent: HTMLElement;
  docA: string;
  docB: string;
  getSnippetKeys: () => ReadonlySet<string>;
}): MergeView {
  const sharedExts: Extension[] = [
    lineNumbers(),
    EditorView.lineWrapping,
    EditorState.readOnly.of(true),
    promptLoomTheme,
    promptLoomHighlightExtension(opts.getSnippetKeys)
  ];

  return new MergeView({
    parent: opts.parent,
    a: { doc: opts.docA, extensions: sharedExts },
    b: { doc: opts.docB, extensions: sharedExts },
    gutter: true,
    highlightChanges: true
  });
}
