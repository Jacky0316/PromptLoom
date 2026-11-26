import { tokenizePromptTemplate } from './difyRules';
import { computeGitBlobSha } from './gitBlobSha';
import type { Prompt, PromptVersion, Snippet, SnippetLockEntry } from './schema';
import {
  buildSnippetMap,
  expandTemplate,
  extractVariablesFromTemplate,
  type ExpansionError
} from './tokens';

export const SNIPPET_KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_-]{0,59}$/;

export interface ReverseRefItem {
  kind: 'prompt' | 'snippet';
  id: string;
  name: string;
  key?: string;
}

export interface VersionDriftItem {
  key: string;
  reason: 'deleted' | 'modified';
}

export interface VariableDiff {
  added: string[];
  removed: string[];
  unchanged: string[];
}

export function validateSnippetKey(key: string): { valid: boolean; error?: string } {
  if (!key) {
    return { valid: false, error: '片段标识不能为空' };
  }
  if (key.length > 60) {
    return { valid: false, error: '片段标识长度不能超过 60 个字符' };
  }
  if (!SNIPPET_KEY_REGEX.test(key)) {
    return {
      valid: false,
      error: '片段标识须以英文字母或下划线开头，仅支持字母、数字、下划线和连字符'
    };
  }
  return { valid: true };
}

/**
 * Simulates saving `newContent` for `snippetKey` and checks for cycles (e.g. A → B → A)
 * or exceeding max nesting depth (default 5), including upstream ancestor chains.
 */
export function detectSnippetSaveErrors(
  snippetKey: string,
  newContent: string,
  projectSnippets: Snippet[],
  maxDepth = 5
): ExpansionError[] {
  const simulatedMap = buildSnippetMap(projectSnippets);
  const existing = simulatedMap[snippetKey];
  const now = new Date().toISOString();

  simulatedMap[snippetKey] = existing
    ? { ...existing, content: newContent }
    : {
        id: `sim_${snippetKey}`,
        projectId: '',
        key: snippetKey,
        description: '',
        content: newContent,
        variables: [],
        schemaVersion: 1,
        createdAt: now,
        updatedAt: now,
        rev: 1,
        deletedAt: null
      };

  const errors: ExpansionError[] = [];
  const seen = new Set<string>();

  const pushUnique = (err: ExpansionError) => {
    const sig = `${err.type}:${err.key}:${err.path ?? ''}`;
    if (!seen.has(sig)) {
      seen.add(sig);
      errors.push(err);
    }
  };

  // 1. Direct expansion from the snippet being saved (catches all cycles involving it + downstream depth > maxDepth)
  const selfResult = expandTemplate(`{{@${snippetKey}}}`, simulatedMap, maxDepth);
  for (const err of selfResult.errors) {
    if (err.type === 'cycle' || err.type === 'depth') {
      pushUnique(err);
    }
  }

  // 2. Check upstream ancestors that transitively reference snippetKey for depth violations
  const referrers = new Map<string, Set<string>>();
  for (const [key, snip] of Object.entries(simulatedMap)) {
    const tokens = tokenizePromptTemplate(snip.content);
    for (const tk of tokens) {
      if (tk.type === 'snippet') {
        let set = referrers.get(tk.key);
        if (!set) {
          set = new Set<string>();
          referrers.set(tk.key, set);
        }
        set.add(key);
      }
    }
  }

  const ancestors = new Set<string>();
  const queue: string[] = [snippetKey];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const parents = referrers.get(current);
    if (!parents) continue;
    for (const parent of parents) {
      if (parent !== snippetKey && !ancestors.has(parent)) {
        ancestors.add(parent);
        queue.push(parent);
      }
    }
  }

  for (const ancKey of ancestors) {
    const ancResult = expandTemplate(`{{@${ancKey}}}`, simulatedMap, maxDepth);
    for (const err of ancResult.errors) {
      if (
        err.type === 'depth' &&
        (ancResult.usedSnippetKeys.includes(snippetKey) || err.key === snippetKey)
      ) {
        pushUnique(err);
      }
    }
  }

  return errors;
}

/**
 * Finds all non-deleted prompts (via draft text) and other non-deleted snippets
 * in the same project referencing {{@snippetKey}}.
 */
export function findReverseReferences(
  snippetKey: string,
  projectId: string,
  prompts: Prompt[],
  draftsByPromptId: Map<string, string>,
  snippets: Snippet[]
): ReverseRefItem[] {
  const results: ReverseRefItem[] = [];

  for (const prompt of prompts) {
    if (prompt.projectId !== projectId || prompt.deletedAt) continue;
    const draftText = draftsByPromptId.get(prompt.id) ?? '';
    const tokens = tokenizePromptTemplate(draftText);
    const hasRef = tokens.some((tk) => tk.type === 'snippet' && tk.key === snippetKey);
    if (hasRef) {
      results.push({
        kind: 'prompt',
        id: prompt.id,
        name: prompt.name
      });
    }
  }

  for (const snippet of snippets) {
    if (snippet.projectId !== projectId || snippet.deletedAt || snippet.key === snippetKey) {
      continue;
    }
    const tokens = tokenizePromptTemplate(snippet.content);
    const hasRef = tokens.some((tk) => tk.type === 'snippet' && tk.key === snippetKey);
    if (hasRef) {
      results.push({
        kind: 'snippet',
        id: snippet.id,
        name: snippet.key,
        key: snippet.key
      });
    }
  }

  return results;
}

/**
 * Exact token-level replacement of {{@oldKey}} -> {{@newKey}}.
 */
export function replaceSnippetTag(text: string, oldKey: string, newKey: string): string {
  if (!text || oldKey === newKey) return text;
  const tokens = tokenizePromptTemplate(text);
  return tokens
    .map((tk) => (tk.type === 'snippet' && tk.key === oldKey ? `{{@${newKey}}}` : tk.raw))
    .join('');
}

/**
 * Expands `draftText` recursively up to 5 layers in the source project and returns all
 * transitively referenced snippets that do not exist (active, by key) in the target project.
 */
export function findMissingSnippetsForMove(
  draftText: string,
  fromProjectSnippets: Snippet[],
  toProjectSnippets: Snippet[]
): Snippet[] {
  const fromMap = buildSnippetMap(fromProjectSnippets);
  const toMap = buildSnippetMap(toProjectSnippets);
  const { usedSnippetKeys } = expandTemplate(draftText, fromMap, 5);

  const missing: Snippet[] = [];
  for (const key of usedSnippetKeys) {
    if (!toMap[key]) {
      const sourceSnippet = fromMap[key];
      if (sourceSnippet) {
        missing.push(sourceSnippet);
      }
    }
  }
  return missing;
}

/**
 * Compares each frozen entry in `version.snippetLock` against the current active project snippets.
 */
export async function detectVersionDrift(
  version: PromptVersion,
  projectSnippets: Snippet[]
): Promise<VersionDriftItem[]> {
  const currentByKey = buildSnippetMap(projectSnippets);
  const drift: VersionDriftItem[] = [];

  for (const [key, lockEntry] of Object.entries(version.snippetLock)) {
    const current = currentByKey[key];
    if (!current) {
      drift.push({ key, reason: 'deleted' });
      continue;
    }
    const currentHash = await computeGitBlobSha(current.content);
    if (currentHash !== lockEntry.hash) {
      drift.push({ key, reason: 'modified' });
    }
  }

  return drift;
}

/**
 * Freezes every transitively referenced snippet (up to 5 layers) with its Git Blob SHA-1 hash.
 */
export async function buildSnippetLock(
  draftText: string,
  projectSnippets: Snippet[]
): Promise<Record<string, SnippetLockEntry>> {
  const snippetsByKey = buildSnippetMap(projectSnippets);
  const { usedSnippetKeys } = expandTemplate(draftText, snippetsByKey, 5);
  const lock: Record<string, SnippetLockEntry> = {};

  for (const key of usedSnippetKeys) {
    const snip = snippetsByKey[key];
    if (!snip) continue;
    lock[key] = {
      id: snip.id,
      key: snip.key,
      content: snip.content,
      hash: await computeGitBlobSha(snip.content)
    };
  }

  return lock;
}

/**
 * Computes added, removed, and unchanged custom variables between `leftText` and `rightText`.
 */
export function computeVariableDiff(
  leftText: string,
  rightText: string,
  snippetsByKey: Record<string, Snippet>
): VariableDiff {
  const leftExtracted = extractVariablesFromTemplate(leftText, snippetsByKey).activeVars;
  const rightExtracted = extractVariablesFromTemplate(rightText, snippetsByKey).activeVars;

  const leftNames = leftExtracted.map((v) => v.name);
  const rightNames = rightExtracted.map((v) => v.name);

  const leftSet = new Set(leftNames);
  const rightSet = new Set(rightNames);

  const added = rightNames.filter((name) => !leftSet.has(name));
  const removed = leftNames.filter((name) => !rightSet.has(name));
  const unchanged = leftNames.filter((name) => rightSet.has(name));

  return { added, removed, unchanged };
}
