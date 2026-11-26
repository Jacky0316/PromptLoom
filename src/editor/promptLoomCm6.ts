import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult
} from '@codemirror/autocomplete';
import { MergeView } from '@codemirror/merge';
import { EditorState, type Extension, RangeSetBuilder } from '@codemirror/state';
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

const varMark = Decoration.mark({ class: 'cm-pl-var' });
const varWarnMark = Decoration.mark({ class: 'cm-pl-var cm-pl-var-warn' });
const snippetMark = Decoration.mark({ class: 'cm-pl-snippet' });
const snippetErrMark = Decoration.mark({ class: 'cm-pl-snippet-err' });
const difyMark = Decoration.mark({ class: 'cm-pl-dify' });

function buildDecorations(view: EditorView, validSnippetKeys: ReadonlySet<string>): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    const slice = view.state.doc.sliceString(from, to);
    const tokens = tokenizePromptTemplate(slice);
    for (const tk of tokens) {
      if (tk.type === 'text') continue;
      const absFrom = from + tk.from;
      const absTo = from + tk.to;
      if (tk.type === 'var') {
        builder.add(absFrom, absTo, tk.validDify ? varMark : varWarnMark);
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
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, getSnippetKeys());
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = buildDecorations(update.view, getSnippetKeys());
        }
      }
    },
    { decorations: (v) => v.decorations }
  );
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
    fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, "PingFang SC", monospace',
    backgroundColor: 'transparent',
    height: '100%'
  },
  '.cm-scroller': {
    lineHeight: '1.78',
    overflow: 'auto'
  },
  '.cm-content': {
    padding: '16px 18px 36px'
  },
  '.cm-gutters': {
    backgroundColor: '#F7FAFE',
    color: '#848DA8',
    borderRight: '1px solid #E2E8F0',
    paddingRight: '4px'
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 10px'
  },
  '.cm-pl-var': {
    backgroundColor: 'rgba(124, 58, 237, 0.10)',
    color: '#6D28D9',
    borderRadius: '4px',
    padding: '1px 3px'
  },
  '.cm-pl-var-warn': {
    textDecoration: 'wavy underline #D97706'
  },
  '.cm-pl-snippet': {
    backgroundColor: 'rgba(37, 99, 235, 0.10)',
    color: '#1D4ED8',
    fontWeight: '600',
    borderRadius: '4px',
    padding: '1px 3px'
  },
  '.cm-pl-snippet-err': {
    backgroundColor: 'rgba(220, 38, 38, 0.12)',
    color: '#DC2626',
    borderRadius: '4px',
    padding: '1px 3px',
    textDecoration: 'wavy underline #DC2626'
  },
  '.cm-pl-dify': {
    backgroundColor: 'rgba(217, 119, 6, 0.12)',
    color: '#B45309',
    borderRadius: '4px',
    padding: '1px 3px'
  },
  '.cm-tooltip.cm-tooltip-autocomplete': {
    border: '1px solid #DCE7F5',
    borderRadius: '8px',
    boxShadow: '0 10px 28px rgba(15, 23, 42, 0.12)',
    backgroundColor: '#FFFFFF',
    overflow: 'hidden'
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'rgba(37, 99, 235, 0.10)',
    color: '#1D4ED8'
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
        if (u.docChanged) cb(u.state.doc.toString());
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
