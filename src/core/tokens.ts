import { tokenizePromptTemplate } from './difyRules';
import type { Snippet, VariableMeta } from './schema';

export interface ExtractedVariable {
  name: string;
  validDify: boolean;
  warning?: string;
  inMain: boolean;
  fromSnippets: string[];
}

export interface ExpansionError {
  type: 'missing' | 'cycle' | 'depth';
  key: string;
  path?: string;
  message: string;
}

export interface AttributedSegment {
  text: string;
  source: string | null;
  tokenType?: 'text' | 'var' | 'dify';
  error?: 'missing' | 'cycle' | 'depth';
}

export interface ExpansionResult {
  flattened: string;
  segments: AttributedSegment[];
  errors: ExpansionError[];
  usedSnippetKeys: string[];
}

export interface ExamplePart {
  text: string;
  substituted?: boolean;
  missingExample?: boolean;
  dify?: boolean;
  varName?: string;
}

/**
 * Lightweight token count heuristic for Chinese + English/code prompts.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.max(1, Math.round(cjk * 0.68 + other * 0.28));
}

export function buildSnippetMap(snippets: Snippet[]): Record<string, Snippet> {
  const map: Record<string, Snippet> = Object.create(null) as Record<string, Snippet>;
  for (const s of snippets) {
    if (!s.deletedAt) {
      map[s.key] = s;
    }
  }
  return map;
}

/**
 * Expand {{@snippet}} recursively (DFS, max depth = 5) with cycle detection and source attribution.
 */
export function expandTemplate(
  text: string,
  snippetsByKey: Record<string, Snippet>,
  maxDepth = 5
): ExpansionResult {
  const errors: ExpansionError[] = [];
  const usedSet = new Set<string>();
  const segments: AttributedSegment[] = [];

  function walk(str: string, stack: string[], activeSource: string | null) {
    const tokens = tokenizePromptTemplate(str);
    for (const tk of tokens) {
      if (tk.type === 'snippet') {
        const key = tk.key;
        const snip = snippetsByKey[key];
        if (!snip) {
          errors.push({ type: 'missing', key, message: `缺少公共片段 {{@${key}}}` });
          segments.push({ text: tk.raw, source: activeSource, error: 'missing' });
          continue;
        }
        if (stack.includes(key)) {
          const path = [...stack, key].join(' → ');
          errors.push({ type: 'cycle', key, path, message: `检测到循环引用：${path}` });
          segments.push({ text: tk.raw, source: activeSource, error: 'cycle' });
          continue;
        }
        if (stack.length >= maxDepth) {
          errors.push({ type: 'depth', key, message: `片段嵌套超过最大 ${maxDepth} 层：{{@${key}}}` });
          segments.push({ text: tk.raw, source: activeSource, error: 'depth' });
          continue;
        }
        usedSet.add(key);
        walk(snip.content, [...stack, key], key);
      } else {
        segments.push({ text: tk.raw, source: activeSource, tokenType: tk.type });
      }
    }
  }

  walk(text || '', [], null);
  return {
    flattened: segments.map((s) => s.text).join(''),
    segments,
    errors,
    usedSnippetKeys: Array.from(usedSet)
  };
}

/**
 * Extract active {{variables}} from main prompt + referenced snippets, explicitly ignoring {{#dify#}}.
 */
export function extractVariablesFromTemplate(
  text: string,
  snippetsByKey: Record<string, Snippet>
): { activeVars: ExtractedVariable[]; difyRefs: string[] } {
  const map = new Map<
    string,
    { name: string; validDify: boolean; warning?: string; inMain: boolean; fromSnippets: Set<string> }
  >();
  const difySet = new Set<string>();

  function scan(str: string, fromSnippet: string | null, stack: string[]) {
    const tokens = tokenizePromptTemplate(str);
    for (const tk of tokens) {
      if (tk.type === 'var') {
        let entry = map.get(tk.name);
        if (!entry) {
          entry = {
            name: tk.name,
            validDify: tk.validDify,
            warning: tk.warning,
            inMain: false,
            fromSnippets: new Set()
          };
          map.set(tk.name, entry);
        }
        if (fromSnippet) entry.fromSnippets.add(fromSnippet);
        else entry.inMain = true;
      } else if (tk.type === 'dify') {
        difySet.add(tk.selector);
      } else if (tk.type === 'snippet') {
        const snip = snippetsByKey[tk.key];
        if (snip && !stack.includes(tk.key) && stack.length < 5) {
          scan(snip.content, tk.key, [...stack, tk.key]);
        }
      }
    }
  }

  scan(text || '', null, []);
  return {
    activeVars: Array.from(map.values()).map((v) => ({
      name: v.name,
      validDify: v.validDify,
      warning: v.warning,
      inMain: v.inMain,
      fromSnippets: Array.from(v.fromSnippets)
    })),
    difyRefs: Array.from(difySet)
  };
}

export function renderWithExamples(
  flattenedText: string,
  varMeta: Record<string, VariableMeta>
): ExamplePart[] {
  const tokens = tokenizePromptTemplate(flattenedText);
  return tokens.map((tk) => {
    if (tk.type === 'var') {
      const meta = Object.prototype.hasOwnProperty.call(varMeta, tk.name) ? varMeta[tk.name] : undefined;
      if (meta && meta.example) {
        return { text: meta.example, substituted: true, varName: tk.name };
      }
      return { text: tk.raw, substituted: false, missingExample: true, varName: tk.name };
    }
    if (tk.type === 'dify') {
      return { text: tk.raw, dify: true };
    }
    return { text: tk.raw };
  });
}

export function formatRelativeTime(isoString: string): string {
  const date = new Date(isoString);
  const diffMs = Date.now() - date.getTime();
  if (Number.isNaN(diffMs)) return '';
  if (diffMs < 60_000) return '刚刚';
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)} 小时前`;
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return `${m}月${d}日`;
}
