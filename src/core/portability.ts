import { z } from 'zod';
import { canonicalJsonStringify } from './gitBlobSha';
import {
  CURRENT_SCHEMA_VERSION,
  DraftSchema,
  ProjectSchema,
  PromptSchema,
  PromptVersionSchema,
  SnippetSchema,
  type Draft,
  type Project,
  type Prompt,
  type PromptVersion,
  type Snippet
} from './schema';

export const WorkspaceExportSchema = z.object({
  schemaVersion: z.number().int(),
  exportedAt: z.string(),
  projects: z.array(ProjectSchema),
  prompts: z.array(PromptSchema),
  drafts: z.array(DraftSchema),
  snippets: z.array(SnippetSchema),
  versions: z.array(PromptVersionSchema)
});

export type WorkspaceExport = z.infer<typeof WorkspaceExportSchema>;

export interface WorkspaceData {
  projects: Project[];
  prompts: Prompt[];
  drafts: Draft[];
  snippets: Snippet[];
  versions: PromptVersion[];
}

export interface WorkspaceExportInput extends WorkspaceData {
  schemaVersion?: number;
  exportedAt?: string;
}

export function exportWorkspaceSnapshot(data: WorkspaceExportInput): string {
  const payload = WorkspaceExportSchema.parse({
    schemaVersion: data.schemaVersion ?? CURRENT_SCHEMA_VERSION,
    exportedAt: data.exportedAt ?? new Date().toISOString(),
    projects: data.projects,
    prompts: data.prompts,
    drafts: data.drafts,
    snippets: data.snippets,
    versions: data.versions
  });

  return canonicalJsonStringify(payload);
}

export function parseWorkspaceImport(jsonText: string): WorkspaceExport {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : '无法解析 JSON';
    throw new Error(`导入失败：文件不是有效的 JSON 格式（${detail}）`);
  }

  const parsed = WorkspaceExportSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 5)
      .map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : '根节点';
        return `${path}: ${issue.message}`;
      })
      .join('；');
    throw new Error(`导入失败：工作区快照格式校验不通过（${details}）`);
  }

  if (parsed.data.schemaVersion < 1 || parsed.data.schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `导入失败：快照数据结构版本 v${parsed.data.schemaVersion} 高于当前客户端支持版本 v${CURRENT_SCHEMA_VERSION}，请升级后再导入`
    );
  }

  return parsed.data;
}

function shouldPreferIncoming<T extends { updatedAt: string; rev: number }>(
  current: T,
  candidate: T
): boolean {
  const curTime = Date.parse(current.updatedAt);
  const incTime = Date.parse(candidate.updatedAt);

  if (!Number.isNaN(curTime) && !Number.isNaN(incTime)) {
    if (incTime !== curTime) {
      return incTime > curTime;
    }
  } else if (candidate.updatedAt !== current.updatedAt) {
    return candidate.updatedAt > current.updatedAt;
  }

  return candidate.rev > current.rev;
}

function mergeMutableByKey<T extends { updatedAt: string; rev: number }>(
  existingItems: readonly T[],
  incomingItems: readonly T[],
  getKey: (item: T) => string
): T[] {
  const map = new Map<string, T>();

  for (const item of existingItems) {
    const key = getKey(item);
    const prev = map.get(key);
    if (!prev || shouldPreferIncoming(prev, item)) {
      map.set(key, item);
    }
  }

  for (const item of incomingItems) {
    const key = getKey(item);
    const prev = map.get(key);
    if (!prev || shouldPreferIncoming(prev, item)) {
      map.set(key, item);
    }
  }

  return Array.from(map.values());
}

function mergeImmutableById<T extends { id: string }>(
  existingItems: readonly T[],
  incomingItems: readonly T[]
): T[] {
  const map = new Map<string, T>();

  for (const item of existingItems) {
    if (!map.has(item.id)) {
      map.set(item.id, item);
    }
  }

  for (const item of incomingItems) {
    if (!map.has(item.id)) {
      map.set(item.id, item);
    }
  }

  return Array.from(map.values());
}

/**
 * Pure idempotent merge of workspace entities:
 * - Projects, prompts, snippets: merge by `id`, keeping newer `updatedAt` (tie-break by higher `rev`).
 * - Drafts: merge by `promptId`, keeping newer `updatedAt` (tie-break by higher `rev`).
 * - Versions (immutable): strict union by `id`.
 */
export function mergeImportIdempotent(
  existing: WorkspaceData,
  incoming: WorkspaceData
): WorkspaceData {
  const mergedVersions = mergeImmutableById(existing.versions, incoming.versions);
  const maxVersionByPrompt = new Map<string, number>();
  for (const v of mergedVersions) {
    const prev = maxVersionByPrompt.get(v.promptId) ?? 0;
    if (v.versionNo > prev) maxVersionByPrompt.set(v.promptId, v.versionNo);
  }

  const mergedPrompts = mergeMutableByKey(existing.prompts, incoming.prompts, (p) => p.id).map(
    (p) => {
      const maxVer = maxVersionByPrompt.get(p.id) ?? 0;
      return p.nextVersionNo <= maxVer ? { ...p, nextVersionNo: maxVer + 1 } : p;
    }
  );

  return {
    projects: mergeMutableByKey(existing.projects, incoming.projects, (p) => p.id),
    prompts: mergedPrompts,
    drafts: mergeMutableByKey(existing.drafts, incoming.drafts, (d) => d.promptId),
    snippets: mergeMutableByKey(existing.snippets, incoming.snippets, (s) => s.id),
    versions: mergedVersions
  };
}
