import { canonicalJsonStringify, computeGitBlobSha } from '../core/gitBlobSha';
import {
  CURRENT_SCHEMA_VERSION,
  type Draft,
  DraftSchema,
  getPrimaryText,
  type Project,
  ProjectSchema,
  type Prompt,
  PromptSchema,
  type PromptVersion,
  type Snippet,
  SnippetSchema,
  updatePrimaryText,
  type VariableMeta
} from '../core/schema';
import {
  isConflict422Error,
  ManifestSchema,
  type ResolveSyncConflictInput,
  type ResolveSyncConflictResult,
  type SyncAdapter,
  type SyncBaseState,
  type SyncConflict,
  SyncError,
  type SyncManifest,
  type SyncOptions,
  type SyncResult,
  type SyncStats,
  type VersionsMap,
  VersionsMapSchema,
  type WorkspaceSnapshot
} from './syncTypes';

export const MANIFEST_PATH = 'manifest.json';
export const DEFAULT_SYNC_LOCK_NAME = 'promptloom-sync';
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_PRUNE_RETENTION_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type ParsedSyncPath =
  | { kind: 'manifest' }
  | { kind: 'project'; id: string }
  | { kind: 'snippet'; id: string }
  | { kind: 'prompt'; id: string }
  | { kind: 'draft'; id: string }
  | { kind: 'versions'; id: string };

export function projectPath(projectId: string): string {
  return `projects/${projectId}.json`;
}

export function snippetPath(snippetId: string): string {
  return `snippets/${snippetId}.json`;
}

export function promptMetaPath(promptId: string): string {
  return `prompts/${promptId}/prompt.json`;
}

export function draftPath(promptId: string): string {
  return `prompts/${promptId}/draft.json`;
}

export function versionsPath(promptId: string): string {
  return `prompts/${promptId}/versions.json`;
}

export function parseSyncPath(path: string): ParsedSyncPath | null {
  if (path === MANIFEST_PATH) {
    return { kind: 'manifest' };
  }
  const projectMatch = /^projects\/([^/]+)\.json$/.exec(path);
  if (projectMatch?.[1]) {
    return { kind: 'project', id: projectMatch[1] };
  }
  const snippetMatch = /^snippets\/([^/]+)\.json$/.exec(path);
  if (snippetMatch?.[1]) {
    return { kind: 'snippet', id: snippetMatch[1] };
  }
  const promptMatch = /^prompts\/([^/]+)\/prompt\.json$/.exec(path);
  if (promptMatch?.[1]) {
    return { kind: 'prompt', id: promptMatch[1] };
  }
  const draftMatch = /^prompts\/([^/]+)\/draft\.json$/.exec(path);
  if (draftMatch?.[1]) {
    return { kind: 'draft', id: draftMatch[1] };
  }
  const versionsMatch = /^prompts\/([^/]+)\/versions\.json$/.exec(path);
  if (versionsMatch?.[1]) {
    return { kind: 'versions', id: versionsMatch[1] };
  }
  return null;
}

/* ---------------- Concurrency Lock ---------------- */

const inProcessLocks = new Map<string, Promise<void>>();

async function withInProcessLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessLocks.get(lockName) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  inProcessLocks.set(lockName, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (inProcessLocks.get(lockName) === tail) {
      inProcessLocks.delete(lockName);
    }
  }
}

async function withSyncLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
  const nav = globalThis.navigator as
    | (Navigator & {
        locks?: {
          request: <R>(name: string, callback: () => Promise<R> | R) => Promise<R>;
        };
      })
    | undefined;

  if (nav?.locks && typeof nav.locks.request === 'function') {
    return nav.locks.request(lockName, () => fn());
  }
  return withInProcessLock(lockName, fn);
}

/* ---------------- Time & Parsing Helpers ---------------- */

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/**
 * Returns > 0 if a is newer than b, < 0 if a is older than b, 0 if equal.
 */
function compareIso(a: string | null | undefined, b: string | null | undefined): number {
  const msA = parseTimestampMs(a);
  const msB = parseTimestampMs(b);
  if (msA !== msB) return msA - msB;
  const strA = a ?? '';
  const strB = b ?? '';
  if (strA === strB) return 0;
  return strA > strB ? 1 : -1;
}

function minIso(a: string, b: string): string {
  return compareIso(a, b) <= 0 ? a : b;
}

function maxIso(a: string, b: string): string {
  return compareIso(a, b) >= 0 ? a : b;
}

function computeWorkspaceLatestIso(workspace: WorkspaceSnapshot): string {
  let latest = '';
  const check = (iso: string | undefined) => {
    if (!iso) return;
    if (!latest || compareIso(iso, latest) > 0) {
      latest = iso;
    }
  };
  for (const p of workspace.projects) check(p.updatedAt);
  for (const p of workspace.prompts) check(p.updatedAt);
  for (const d of workspace.drafts) check(d.updatedAt);
  for (const s of workspace.snippets) check(s.updatedAt);
  for (const v of workspace.versions) check(v.createdAt);
  return latest || new Date(0).toISOString();
}

function parseJsonStrict<T>(raw: string, label: string, parseFn: (data: unknown) => T): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SyncError('INVALID_REMOTE_DATA', `Failed to parse JSON for ${label}`, { cause: err });
  }
  try {
    return parseFn(parsed);
  } catch (err) {
    throw new SyncError('INVALID_REMOTE_DATA', `Schema validation failed for ${label}`, { cause: err });
  }
}

function parseManifest(raw: string): SyncManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SyncError('INVALID_REMOTE_DATA', 'Failed to parse remote manifest.json', { cause: err });
  }

  if (typeof parsed === 'object' && parsed !== null && 'schemaVersion' in parsed) {
    const version = (parsed as { schemaVersion?: unknown }).schemaVersion;
    if (typeof version === 'number' && Number.isInteger(version) && version > CURRENT_SCHEMA_VERSION) {
      throw new SyncError(
        'SCHEMA_VERSION_UNSUPPORTED',
        `Remote workspace schemaVersion (${version}) is newer than supported version (${CURRENT_SCHEMA_VERSION}). Please upgrade PromptLoom before syncing.`,
        { details: { remoteSchemaVersion: version, currentSchemaVersion: CURRENT_SCHEMA_VERSION } }
      );
    }
  }

  const manifest = parseJsonStrict(raw, MANIFEST_PATH, (data) => ManifestSchema.parse(data));
  if (manifest.schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new SyncError(
      'SCHEMA_VERSION_UNSUPPORTED',
      `Remote workspace schemaVersion (${manifest.schemaVersion}) is newer than supported version (${CURRENT_SCHEMA_VERSION}). Please upgrade PromptLoom before syncing.`,
      { details: { remoteSchemaVersion: manifest.schemaVersion, currentSchemaVersion: CURRENT_SCHEMA_VERSION } }
    );
  }
  return manifest;
}

function isExpiredSoftDelete(deletedAt: string | null, nowMs: number, retentionMs: number): boolean {
  if (!deletedAt) return false;
  const deletedMs = parseTimestampMs(deletedAt);
  if (!Number.isFinite(deletedMs)) return false;
  return nowMs - deletedMs > retentionMs;
}

/* ---------------- Serialization ---------------- */

export async function serializeWorkspaceToFiles(
  workspace: WorkspaceSnapshot,
  workspaceId: string,
  options?: { manifestUpdatedAt?: string }
): Promise<{ files: Record<string, string>; shas: Record<string, string> }> {
  const files: Record<string, string> = {};

  const manifest: SyncManifest = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    workspaceId,
    updatedAt: options?.manifestUpdatedAt ?? computeWorkspaceLatestIso(workspace)
  };
  files[MANIFEST_PATH] = canonicalJsonStringify(manifest);

  for (const project of workspace.projects) {
    files[projectPath(project.id)] = canonicalJsonStringify(project);
  }

  for (const snippet of workspace.snippets) {
    files[snippetPath(snippet.id)] = canonicalJsonStringify(snippet);
  }

  for (const prompt of workspace.prompts) {
    files[promptMetaPath(prompt.id)] = canonicalJsonStringify(prompt);
  }

  for (const draft of workspace.drafts) {
    files[draftPath(draft.promptId)] = canonicalJsonStringify(draft);
  }

  const versionsByPrompt = new Map<string, VersionsMap>();
  for (const version of workspace.versions) {
    let map = versionsByPrompt.get(version.promptId);
    if (!map) {
      map = {};
      versionsByPrompt.set(version.promptId, map);
    }
    map[version.id] = version;
  }

  for (const [promptId, versionMap] of versionsByPrompt.entries()) {
    if (Object.keys(versionMap).length > 0) {
      files[versionsPath(promptId)] = canonicalJsonStringify(versionMap);
    }
  }

  const shas: Record<string, string> = {};
  const entries = Object.entries(files);
  const shaValues = await Promise.all(entries.map(([, content]) => computeGitBlobSha(content)));
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const sha = shaValues[i];
    if (entry && sha) {
      shas[entry[0]] = sha;
    }
  }

  return { files, shas };
}

/* ---------------- Field-Level Auto-Merge ---------------- */

function pickFieldThreeWay<T>(
  localVal: T,
  remoteVal: T,
  baseVal: T | undefined,
  hasBase: boolean,
  localUpdatedAt: string,
  remoteUpdatedAt: string
): T {
  if (localVal === remoteVal) {
    return localVal;
  }
  if (hasBase) {
    const localChanged = localVal !== baseVal;
    const remoteChanged = remoteVal !== baseVal;
    if (localChanged && !remoteChanged) return localVal;
    if (remoteChanged && !localChanged) return remoteVal;
  }
  return compareIso(localUpdatedAt, remoteUpdatedAt) > 0 ? localVal : remoteVal;
}

export function mergeProject(local: Project, remote: Project, base: Project | null): Project {
  const hasBase = base !== null;
  const merged: Project = {
    id: local.id,
    name: pickFieldThreeWay(local.name, remote.name, base?.name, hasBase, local.updatedAt, remote.updatedAt),
    description: pickFieldThreeWay(
      local.description,
      remote.description,
      base?.description,
      hasBase,
      local.updatedAt,
      remote.updatedAt
    ),
    isInbox: local.isInbox || remote.isInbox,
    schemaVersion: Math.max(local.schemaVersion, remote.schemaVersion, CURRENT_SCHEMA_VERSION),
    createdAt: minIso(local.createdAt, remote.createdAt),
    updatedAt: maxIso(local.updatedAt, remote.updatedAt),
    rev: Math.max(local.rev, remote.rev),
    deletedAt: pickFieldThreeWay(
      local.deletedAt,
      remote.deletedAt,
      base?.deletedAt,
      hasBase,
      local.updatedAt,
      remote.updatedAt
    )
  };

  if (merged.isInbox) {
    merged.deletedAt = null;
  }

  const differsFromLocal = canonicalJsonStringify({ ...merged, rev: local.rev }) !== canonicalJsonStringify(local);
  const differsFromRemote = canonicalJsonStringify({ ...merged, rev: remote.rev }) !== canonicalJsonStringify(remote);
  if (differsFromLocal && differsFromRemote) {
    merged.rev = Math.max(local.rev, remote.rev) + 1;
  }

  return ProjectSchema.parse(merged);
}

function mergeVariables(
  localVars: Record<string, VariableMeta>,
  remoteVars: Record<string, VariableMeta>,
  baseVars: Record<string, VariableMeta> | null,
  localUpdatedAt: string,
  remoteUpdatedAt: string
): Record<string, VariableMeta> {
  const result: Record<string, VariableMeta> = {};
  const allKeys = new Set<string>([
    ...Object.keys(baseVars ?? {}),
    ...Object.keys(localVars),
    ...Object.keys(remoteVars)
  ]);

  for (const key of allKeys) {
    const lVar = localVars[key];
    const rVar = remoteVars[key];
    const bVar = baseVars?.[key];

    if (lVar && rVar) {
      result[key] = compareIso(lVar.updatedAt, rVar.updatedAt) > 0 ? lVar : rVar;
    } else if (lVar && !rVar) {
      if (bVar) {
        // Remote deleted this variable; keep local only if local updated it after remote's update
        if (compareIso(lVar.updatedAt, bVar.updatedAt) > 0 && compareIso(lVar.updatedAt, remoteUpdatedAt) > 0) {
          result[key] = lVar;
        }
      } else {
        // Added locally
        result[key] = lVar;
      }
    } else if (!lVar && rVar) {
      if (bVar) {
        // Local deleted this variable; keep remote only if remote updated it after local's update
        if (compareIso(rVar.updatedAt, bVar.updatedAt) > 0 && compareIso(rVar.updatedAt, localUpdatedAt) > 0) {
          result[key] = rVar;
        }
      } else {
        // Added remotely
        result[key] = rVar;
      }
    }
  }

  return result;
}

function pickLiveVersion(
  local: Prompt,
  remote: Prompt,
  base: Prompt | null
): { liveVersionId: string | null; liveMarkedAt: string | null } {
  if (local.liveVersionId === remote.liveVersionId && local.liveMarkedAt === remote.liveMarkedAt) {
    return { liveVersionId: local.liveVersionId, liveMarkedAt: local.liveMarkedAt };
  }

  if (base !== null) {
    const localChanged = local.liveVersionId !== base.liveVersionId || local.liveMarkedAt !== base.liveMarkedAt;
    const remoteChanged = remote.liveVersionId !== base.liveVersionId || remote.liveMarkedAt !== base.liveMarkedAt;
    if (localChanged && !remoteChanged) {
      return { liveVersionId: local.liveVersionId, liveMarkedAt: local.liveMarkedAt };
    }
    if (remoteChanged && !localChanged) {
      return { liveVersionId: remote.liveVersionId, liveMarkedAt: remote.liveMarkedAt };
    }
  }

  if (local.liveMarkedAt && remote.liveMarkedAt) {
    return compareIso(local.liveMarkedAt, remote.liveMarkedAt) > 0
      ? { liveVersionId: local.liveVersionId, liveMarkedAt: local.liveMarkedAt }
      : { liveVersionId: remote.liveVersionId, liveMarkedAt: remote.liveMarkedAt };
  }

  if (local.liveMarkedAt && !remote.liveMarkedAt) {
    // If remote explicitly cleared liveVersionId later than local marked it
    if (base !== null && base.liveVersionId !== null && compareIso(remote.updatedAt, local.liveMarkedAt) > 0) {
      return { liveVersionId: remote.liveVersionId, liveMarkedAt: remote.liveMarkedAt };
    }
    return { liveVersionId: local.liveVersionId, liveMarkedAt: local.liveMarkedAt };
  }

  if (!local.liveMarkedAt && remote.liveMarkedAt) {
    if (base !== null && base.liveVersionId !== null && compareIso(local.updatedAt, remote.liveMarkedAt) > 0) {
      return { liveVersionId: local.liveVersionId, liveMarkedAt: local.liveMarkedAt };
    }
    return { liveVersionId: remote.liveVersionId, liveMarkedAt: remote.liveMarkedAt };
  }

  return compareIso(local.updatedAt, remote.updatedAt) > 0
    ? { liveVersionId: local.liveVersionId, liveMarkedAt: local.liveMarkedAt }
    : { liveVersionId: remote.liveVersionId, liveMarkedAt: remote.liveMarkedAt };
}

export function mergePrompt(local: Prompt, remote: Prompt, base: Prompt | null): Prompt {
  const hasBase = base !== null;
  const live = pickLiveVersion(local, remote, base);
  const modelHint = pickFieldThreeWay(
    local.modelHint,
    remote.modelHint,
    base?.modelHint,
    hasBase,
    local.updatedAt,
    remote.updatedAt
  );

  const merged: Prompt = {
    id: local.id,
    projectId: pickFieldThreeWay(
      local.projectId,
      remote.projectId,
      base?.projectId,
      hasBase,
      local.updatedAt,
      remote.updatedAt
    ),
    name: pickFieldThreeWay(local.name, remote.name, base?.name, hasBase, local.updatedAt, remote.updatedAt),
    description: pickFieldThreeWay(
      local.description,
      remote.description,
      base?.description,
      hasBase,
      local.updatedAt,
      remote.updatedAt
    ),
    variables: mergeVariables(local.variables, remote.variables, base?.variables ?? null, local.updatedAt, remote.updatedAt),
    liveVersionId: live.liveVersionId,
    liveMarkedAt: live.liveMarkedAt,
    nextVersionNo: Math.max(local.nextVersionNo, remote.nextVersionNo),
    ...(modelHint !== undefined ? { modelHint } : {}),
    schemaVersion: Math.max(local.schemaVersion, remote.schemaVersion, CURRENT_SCHEMA_VERSION),
    createdAt: minIso(local.createdAt, remote.createdAt),
    updatedAt: maxIso(local.updatedAt, remote.updatedAt),
    rev: Math.max(local.rev, remote.rev),
    deletedAt: pickFieldThreeWay(
      local.deletedAt,
      remote.deletedAt,
      base?.deletedAt,
      hasBase,
      local.updatedAt,
      remote.updatedAt
    )
  };

  const differsFromLocal = canonicalJsonStringify({ ...merged, rev: local.rev }) !== canonicalJsonStringify(local);
  const differsFromRemote = canonicalJsonStringify({ ...merged, rev: remote.rev }) !== canonicalJsonStringify(remote);
  if (differsFromLocal && differsFromRemote) {
    merged.rev = Math.max(local.rev, remote.rev) + 1;
  }

  return PromptSchema.parse(merged);
}

/* ---------------- Strict Union Merge for versions.json ---------------- */

export interface MergeVersionsResult {
  merged: VersionsMap;
  maxVersionNo: number;
  notices: string[];
  bumpedVersionIds: Array<{ id: string; fromVersionNo: number; toVersionNo: number }>;
}

/**
 * Strict union by versionId:
 * - Existing remote versions are immutable and NEVER overwritten.
 * - Unpushed local versions whose versionNo collides with a different remote versionId
 *   are automatically bumped to maxVersionNo + 1 in ascending versionNo order.
 */
export function mergeVersionsMap(
  localVersions: VersionsMap,
  remoteVersions: VersionsMap,
  promptName: string
): MergeVersionsResult {
  const merged: VersionsMap = {};
  const usedVersionNos = new Set<number>();
  let maxVersionNo = 0;

  // 1. Keep all remote versions verbatim (immutable)
  for (const [id, remoteVer] of Object.entries(remoteVersions)) {
    merged[id] = remoteVer;
    usedVersionNos.add(remoteVer.versionNo);
    if (remoteVer.versionNo > maxVersionNo) {
      maxVersionNo = remoteVer.versionNo;
    }
  }

  // 2. Collect unpushed local versions (those not already on remote by versionId)
  const unpushedLocal = Object.values(localVersions)
    .filter((lv) => !(lv.id in merged))
    .sort((a, b) => {
      if (a.versionNo !== b.versionNo) return a.versionNo - b.versionNo;
      const cmp = compareIso(a.createdAt, b.createdAt);
      if (cmp !== 0) return cmp;
      return a.id.localeCompare(b.id);
    });

  const notices: string[] = [];
  const bumpedVersionIds: Array<{ id: string; fromVersionNo: number; toVersionNo: number }> = [];

  for (const lv of unpushedLocal) {
    if (usedVersionNos.has(lv.versionNo)) {
      const fromVersionNo = lv.versionNo;
      const toVersionNo = maxVersionNo + 1;
      maxVersionNo = toVersionNo;
      usedVersionNos.add(toVersionNo);
      merged[lv.id] = {
        ...lv,
        versionNo: toVersionNo
      };
      bumpedVersionIds.push({ id: lv.id, fromVersionNo, toVersionNo });
      notices.push(
        `提示词「${promptName}」存在离线版本号冲突：远端已占用 v${fromVersionNo}，已自动将本地离线版本顺延为 v${toVersionNo}。`
      );
    } else {
      merged[lv.id] = lv;
      usedVersionNos.add(lv.versionNo);
      if (lv.versionNo > maxVersionNo) {
        maxVersionNo = lv.versionNo;
      }
    }
  }

  return { merged, maxVersionNo, notices, bumpedVersionIds };
}

/* ---------------- Conflict Resolution Helper ---------------- */

export function resolveSyncConflict(input: ResolveSyncConflictInput): ResolveSyncConflictResult {
  const { conflict, choice, manualText } = input;
  const nowIso = (input.now ?? new Date()).toISOString();

  if (conflict.entityKind === 'draft') {
    const localDraft = parseJsonStrict(conflict.localContent, conflict.path, (d) => DraftSchema.parse(d));
    const remoteDraft = parseJsonStrict(conflict.remoteContent, conflict.path, (d) => DraftSchema.parse(d));

    if (choice === 'keep-remote') {
      return {
        path: conflict.path,
        entityKind: 'draft',
        entityId: conflict.entityId,
        resolvedContent: canonicalJsonStringify(remoteDraft),
        resolvedEntity: remoteDraft,
        backup: {
          entityKind: 'draft',
          entityId: conflict.entityId,
          content: conflict.localContent,
          reason: 'sync-conflict-backup',
          createdAt: nowIso
        }
      };
    }

    if (choice === 'keep-local') {
      const resolvedEntity: Draft = DraftSchema.parse({
        ...localDraft,
        updatedAt: nowIso,
        rev: Math.max(localDraft.rev, remoteDraft.rev) + 1
      });
      return {
        path: conflict.path,
        entityKind: 'draft',
        entityId: conflict.entityId,
        resolvedContent: canonicalJsonStringify(resolvedEntity),
        resolvedEntity,
        backup: {
          entityKind: 'draft',
          entityId: conflict.entityId,
          content: conflict.remoteContent,
          reason: 'sync-conflict-backup',
          createdAt: nowIso
        }
      };
    }

    if (manualText === undefined) {
      throw new Error('manualText is required when choice is "manual"');
    }

    const resolvedEntity: Draft = DraftSchema.parse({
      ...localDraft,
      body: updatePrimaryText(localDraft.body, manualText),
      updatedAt: nowIso,
      rev: Math.max(localDraft.rev, remoteDraft.rev) + 1
    });
    return {
      path: conflict.path,
      entityKind: 'draft',
      entityId: conflict.entityId,
      resolvedContent: canonicalJsonStringify(resolvedEntity),
      resolvedEntity,
      backup: {
        entityKind: 'draft',
        entityId: conflict.entityId,
        content: conflict.remoteContent,
        reason: 'sync-conflict-backup',
        createdAt: nowIso
      }
    };
  }

  // Snippet conflict
  const localSnippet = parseJsonStrict(conflict.localContent, conflict.path, (d) => SnippetSchema.parse(d));
  const remoteSnippet = parseJsonStrict(conflict.remoteContent, conflict.path, (d) => SnippetSchema.parse(d));

  if (choice === 'keep-remote') {
    return {
      path: conflict.path,
      entityKind: 'snippet',
      entityId: conflict.entityId,
      resolvedContent: canonicalJsonStringify(remoteSnippet),
      resolvedEntity: remoteSnippet,
      backup: {
        entityKind: 'snippet',
        entityId: conflict.entityId,
        content: conflict.localContent,
        reason: 'sync-conflict-backup',
        createdAt: nowIso
      }
    };
  }

  if (choice === 'keep-local') {
    const resolvedEntity: Snippet = SnippetSchema.parse({
      ...localSnippet,
      updatedAt: nowIso,
      rev: Math.max(localSnippet.rev, remoteSnippet.rev) + 1
    });
    return {
      path: conflict.path,
      entityKind: 'snippet',
      entityId: conflict.entityId,
      resolvedContent: canonicalJsonStringify(resolvedEntity),
      resolvedEntity,
      backup: {
        entityKind: 'snippet',
        entityId: conflict.entityId,
        content: conflict.remoteContent,
        reason: 'sync-conflict-backup',
        createdAt: nowIso
      }
    };
  }

  if (manualText === undefined) {
    throw new Error('manualText is required when choice is "manual"');
  }

  const resolvedEntity: Snippet = SnippetSchema.parse({
    ...localSnippet,
    content: manualText,
    updatedAt: nowIso,
    rev: Math.max(localSnippet.rev, remoteSnippet.rev) + 1
  });
  return {
    path: conflict.path,
    entityKind: 'snippet',
    entityId: conflict.entityId,
    resolvedContent: canonicalJsonStringify(resolvedEntity),
    resolvedEntity,
    backup: {
      entityKind: 'snippet',
      entityId: conflict.entityId,
      content: conflict.remoteContent,
      reason: 'sync-conflict-backup',
      createdAt: nowIso
    }
  };
}

/**
 * Marks a resolved conflict's remote version as acknowledged in SyncBaseState
 * so the subsequent sync pushes the user's chosen resolution without re-emitting the conflict.
 */
export async function acknowledgeConflictInBaseState(
  baseState: SyncBaseState,
  conflict: SyncConflict
): Promise<SyncBaseState> {
  const remoteSha = await computeGitBlobSha(conflict.remoteContent);
  return {
    ...baseState,
    fileShas: {
      ...baseState.fileShas,
      [conflict.path]: remoteSha
    },
    fileContents: {
      ...baseState.fileContents,
      [conflict.path]: conflict.remoteContent
    }
  };
}

/* ---------------- SyncEngine ---------------- */

export class SyncEngine {
  private readonly adapter: SyncAdapter;

  constructor(adapter: SyncAdapter) {
    this.adapter = adapter;
  }

  async sync(
    workspace: WorkspaceSnapshot,
    baseState: SyncBaseState,
    options?: SyncOptions
  ): Promise<SyncResult> {
    const lockName = options?.lockName ?? DEFAULT_SYNC_LOCK_NAME;
    return withSyncLock(lockName, () => this.syncUnlocked(workspace, baseState, options));
  }

  private async syncUnlocked(
    workspace: WorkspaceSnapshot,
    baseState: SyncBaseState,
    options?: SyncOptions
  ): Promise<SyncResult> {
    const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
    const now = options?.now ?? new Date();
    const pruneRetentionDays = options?.pruneRetentionDays ?? DEFAULT_PRUNE_RETENTION_DAYS;
    const commitMessage = options?.commitMessage ?? 'chore(promptloom): sync workspace';

    const cumulative = { fetchedBlobs: 0 };

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const result = await this.runSingleAttempt(workspace, baseState, {
          now,
          pruneRetentionDays,
          commitMessage,
          retries: attempt,
          cumulative
        });
        result.stats.fetchedBlobs = cumulative.fetchedBlobs;
        return result;
      } catch (err) {
        if (isConflict422Error(err) && attempt < maxRetries) {
          continue;
        }
        throw err;
      }
    }

    throw new SyncError('CONFLICT_422', `Sync failed after ${maxRetries} retries due to concurrent remote updates.`);
  }

  private async runSingleAttempt(
    inputWorkspace: WorkspaceSnapshot,
    baseState: SyncBaseState,
    params: {
      now: Date;
      pruneRetentionDays: number;
      commitMessage: string;
      retries: number;
      cumulative: { fetchedBlobs: number };
    }
  ): Promise<SyncResult> {
    const { now, pruneRetentionDays, commitMessage, retries, cumulative } = params;
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const retentionMs = pruneRetentionDays * MS_PER_DAY;
    const workspaceId = baseState.workspaceId;

    const stats: SyncStats = {
      fetchedBlobs: 0,
      uploadedFiles: 0,
      deletedFiles: 0,
      pulledFiles: 0,
      prunedDeletedEntities: 0,
      retries,
      committed: false
    };

    const head = await this.adapter.getRemoteHead();

    // Case 1: Remote repository is completely empty -> initialize manifest & push local workspace
    if (head.isEmpty) {
      const prunedWorkspace = this.pruneWorkspaceSnapshot(inputWorkspace, nowMs, retentionMs);
      stats.prunedDeletedEntities = prunedWorkspace.prunedCount;

      const manifestContent = canonicalJsonStringify({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        workspaceId,
        updatedAt: nowIso
      } satisfies SyncManifest);

      const initRes = await this.adapter.initializeEmptyRepo(manifestContent);
      const manifestSha = await computeGitBlobSha(manifestContent);

      const { files: localFiles, shas: localShas } = await serializeWorkspaceToFiles(
        prunedWorkspace.workspace,
        workspaceId,
        { manifestUpdatedAt: nowIso }
      );

      const entityUpserts: Record<string, string> = {};
      for (const [path, content] of Object.entries(localFiles)) {
        if (path !== MANIFEST_PATH) {
          entityUpserts[path] = content;
        }
      }

      let finalCommitSha = initRes.commitSha;
      let finalTreeSha = initRes.treeSha;

      if (Object.keys(entityUpserts).length > 0) {
        const commitRes = await this.adapter.commitChanges({
          parentCommitSha: initRes.commitSha,
          baseTreeSha: initRes.treeSha,
          upserts: entityUpserts,
          deletes: [],
          message: commitMessage
        });
        finalCommitSha = commitRes.commitSha;
        finalTreeSha = commitRes.treeSha;
        stats.uploadedFiles = Object.keys(entityUpserts).length + 1;
        stats.committed = true;
      } else {
        stats.uploadedFiles = 1;
        stats.committed = true;
      }

      const nextBaseState: SyncBaseState = {
        workspaceId,
        lastCommitSha: finalCommitSha,
        fileShas: { ...localShas, [MANIFEST_PATH]: manifestSha },
        fileContents: { ...localFiles, [MANIFEST_PATH]: manifestContent }
      };

      return {
        workspace: prunedWorkspace.workspace,
        baseState: nextBaseState,
        conflicts: [],
        notices: [],
        commitSha: finalCommitSha,
        treeSha: finalTreeSha,
        tokenExpiresAt: head.tokenExpiresAt,
        stats
      };
    }

    // Case 2: Non-empty remote repo -> read remote tree & compare SHAs
    const remoteTree = await this.adapter.getRemoteTree(head.treeSha);
    const { files: localFiles, shas: localShas } = await serializeWorkspaceToFiles(inputWorkspace, workspaceId);

    // Step 2a: Collect paths that need fetching (ONLY when remoteSha !== baseSha && remoteSha !== localSha)
    const pathsToFetch: string[] = [];

    const remoteManifestSha = remoteTree[MANIFEST_PATH];
    const baseManifestSha = baseState.fileShas[MANIFEST_PATH];
    const cachedManifest = baseState.fileContents[MANIFEST_PATH];

    if (remoteManifestSha) {
      if (remoteManifestSha === baseManifestSha && cachedManifest !== undefined) {
        // Validate cached manifest without fetching
        parseManifest(cachedManifest);
      } else {
        pathsToFetch.push(MANIFEST_PATH);
      }
    }

    const allEntityPaths = new Set<string>();
    for (const p of Object.keys(localFiles)) {
      if (p !== MANIFEST_PATH && parseSyncPath(p) !== null) allEntityPaths.add(p);
    }
    for (const p of Object.keys(baseState.fileShas)) {
      if (p !== MANIFEST_PATH && parseSyncPath(p) !== null) allEntityPaths.add(p);
    }
    for (const p of Object.keys(remoteTree)) {
      if (p !== MANIFEST_PATH && parseSyncPath(p) !== null) allEntityPaths.add(p);
    }

    for (const path of allEntityPaths) {
      const remoteSha = remoteTree[path];
      const baseSha = baseState.fileShas[path];
      const localSha = localShas[path];

      if (remoteSha !== undefined && remoteSha !== baseSha && remoteSha !== localSha) {
        pathsToFetch.push(path);
      }
    }

    const fetchedBlobs =
      pathsToFetch.length > 0 ? await this.adapter.fetchBlobs(pathsToFetch, head.commitSha) : {};
    stats.fetchedBlobs = pathsToFetch.length;
    cumulative.fetchedBlobs += pathsToFetch.length;

    // Step 2b: Enforce schemaVersion gate on fetched manifest.json
    let activeWorkspaceId = workspaceId;
    if (remoteManifestSha) {
      const manifestRaw =
        remoteManifestSha === baseManifestSha && cachedManifest !== undefined
          ? cachedManifest
          : fetchedBlobs[MANIFEST_PATH];
      if (manifestRaw !== undefined) {
        const remoteManifest = parseManifest(manifestRaw);
        activeWorkspaceId = remoteManifest.workspaceId || workspaceId;
      }
    }

    // Step 2c: Three-way merge per entity file
    const mergedProjects = new Map<string, Project>();
    const mergedPrompts = new Map<string, Prompt>();
    const mergedDrafts = new Map<string, Draft>();
    const mergedSnippets = new Map<string, Snippet>();
    const mergedVersionsByPrompt = new Map<string, VersionsMap>();

    const conflicts: SyncConflict[] = [];
    const conflictPaths = new Set<string>();
    const notices: string[] = [];

    // Seed maps with parsed local entities for name lookups
    const localPromptNameById = new Map<string, string>();
    for (const p of inputWorkspace.prompts) {
      localPromptNameById.set(p.id, p.name);
    }

    // Helper to resolve any entity path order: process projects, prompts, snippets, drafts, then versions
    const sortedPaths = Array.from(allEntityPaths).sort((a, b) => {
      const order = (p: string): number => {
        const parsed = parseSyncPath(p);
        switch (parsed?.kind) {
          case 'project':
            return 1;
          case 'prompt':
            return 2;
          case 'snippet':
            return 3;
          case 'draft':
            return 4;
          case 'versions':
            return 5;
          default:
            return 9;
        }
      };
      const diff = order(a) - order(b);
      return diff !== 0 ? diff : a.localeCompare(b);
    });

    for (const path of sortedPaths) {
      const parsed = parseSyncPath(path);
      if (!parsed || parsed.kind === 'manifest') continue;

      const localSha = localShas[path];
      const baseSha = baseState.fileShas[path];
      const remoteSha = remoteTree[path];

      const localRaw = localFiles[path];
      const baseRaw = baseState.fileContents[path];
      const remoteRaw = fetchedBlobs[path];

      // Determine 3-way state
      const localExists = localSha !== undefined && localRaw !== undefined;
      const remoteExists = remoteSha !== undefined;
      const baseExists = baseSha !== undefined;

      // Helper to store an entity from raw JSON
      const storeFromRaw = (raw: string) => {
        switch (parsed.kind) {
          case 'project':
            mergedProjects.set(parsed.id, parseJsonStrict(raw, path, (d) => ProjectSchema.parse(d)));
            break;
          case 'prompt':
            mergedPrompts.set(parsed.id, parseJsonStrict(raw, path, (d) => PromptSchema.parse(d)));
            break;
          case 'snippet':
            mergedSnippets.set(parsed.id, parseJsonStrict(raw, path, (d) => SnippetSchema.parse(d)));
            break;
          case 'draft':
            mergedDrafts.set(parsed.id, parseJsonStrict(raw, path, (d) => DraftSchema.parse(d)));
            break;
          case 'versions':
            mergedVersionsByPrompt.set(parsed.id, parseJsonStrict(raw, path, (d) => VersionsMapSchema.parse(d)));
            break;
        }
      };

      // Case A: Both absent
      if (!localExists && !remoteExists) {
        continue;
      }

      // Case B: Local and remote are byte-identical
      if (localExists && remoteExists && localSha === remoteSha) {
        storeFromRaw(localRaw);
        continue;
      }

      // Case C: Remote unchanged from base (or both absent remotely) -> local wins (edit or delete)
      if (remoteSha === baseSha) {
        if (localExists) {
          storeFromRaw(localRaw);
        }
        // If !localExists, local deleted it -> omitted from merged workspace
        continue;
      }

      // Case D: Local unchanged from base -> remote wins (edit, add, or delete)
      if (localSha === baseSha) {
        if (remoteExists) {
          if (remoteRaw === undefined) {
            throw new SyncError('INVALID_REMOTE_DATA', `Missing fetched blob content for ${path}`);
          }
          storeFromRaw(remoteRaw);
          stats.pulledFiles += 1;
        }
        // If !remoteExists, remote deleted it -> omitted from merged workspace
        continue;
      }

      // Case E: Local exists, remote was deleted (base existed, local modified since base) -> keep local
      if (localExists && !remoteExists) {
        storeFromRaw(localRaw);
        continue;
      }

      // Case F: Remote exists, local was deleted (base existed, remote modified since base) -> restore remote
      if (!localExists && remoteExists) {
        if (remoteRaw === undefined) {
          throw new SyncError('INVALID_REMOTE_DATA', `Missing fetched blob content for ${path}`);
        }
        storeFromRaw(remoteRaw);
        stats.pulledFiles += 1;
        continue;
      }

      // Case G: Both local and remote exist, both changed since base (or both newly created) and differ!
      if (!localExists || !remoteExists || remoteRaw === undefined) {
        throw new SyncError('INVALID_REMOTE_DATA', `Incomplete blob data while merging ${path}`);
      }

      switch (parsed.kind) {
        case 'project': {
          const localObj = parseJsonStrict(localRaw, path, (d) => ProjectSchema.parse(d));
          const remoteObj = parseJsonStrict(remoteRaw, path, (d) => ProjectSchema.parse(d));
          const baseObj =
            baseExists && baseRaw !== undefined ? parseJsonStrict(baseRaw, path, (d) => ProjectSchema.parse(d)) : null;
          mergedProjects.set(parsed.id, mergeProject(localObj, remoteObj, baseObj));
          stats.pulledFiles += 1;
          break;
        }

        case 'prompt': {
          const localObj = parseJsonStrict(localRaw, path, (d) => PromptSchema.parse(d));
          const remoteObj = parseJsonStrict(remoteRaw, path, (d) => PromptSchema.parse(d));
          const baseObj =
            baseExists && baseRaw !== undefined ? parseJsonStrict(baseRaw, path, (d) => PromptSchema.parse(d)) : null;
          mergedPrompts.set(parsed.id, mergePrompt(localObj, remoteObj, baseObj));
          stats.pulledFiles += 1;
          break;
        }

        case 'versions': {
          const localMap = parseJsonStrict(localRaw, path, (d) => VersionsMapSchema.parse(d));
          const remoteMap = parseJsonStrict(remoteRaw, path, (d) => VersionsMapSchema.parse(d));
          const promptName =
            mergedPrompts.get(parsed.id)?.name ?? localPromptNameById.get(parsed.id) ?? parsed.id;
          const versionMerge = mergeVersionsMap(localMap, remoteMap, promptName);
          mergedVersionsByPrompt.set(parsed.id, versionMerge.merged);
          notices.push(...versionMerge.notices);
          stats.pulledFiles += 1;
          break;
        }

        case 'draft': {
          const localDraft = parseJsonStrict(localRaw, path, (d) => DraftSchema.parse(d));
          const remoteDraft = parseJsonStrict(remoteRaw, path, (d) => DraftSchema.parse(d));
          const promptName =
            mergedPrompts.get(parsed.id)?.name ?? localPromptNameById.get(parsed.id) ?? parsed.id;

          // Keep local version in merged workspace; do NOT overwrite local or remote!
          mergedDrafts.set(parsed.id, localDraft);
          conflictPaths.add(path);
          conflicts.push({
            id: `draft:${parsed.id}:${remoteSha.slice(0, 8)}`,
            path,
            entityKind: 'draft',
            entityId: parsed.id,
            entityName: promptName,
            localContent: localRaw,
            remoteContent: remoteRaw,
            baseContent: baseRaw ?? null,
            localText: getPrimaryText(localDraft.body),
            remoteText: getPrimaryText(remoteDraft.body)
          });
          break;
        }

        case 'snippet': {
          const localSnippet = parseJsonStrict(localRaw, path, (d) => SnippetSchema.parse(d));
          const remoteSnippet = parseJsonStrict(remoteRaw, path, (d) => SnippetSchema.parse(d));

          // Keep local version in merged workspace; do NOT overwrite local or remote!
          mergedSnippets.set(parsed.id, localSnippet);
          conflictPaths.add(path);
          conflicts.push({
            id: `snippet:${parsed.id}:${remoteSha.slice(0, 8)}`,
            path,
            entityKind: 'snippet',
            entityId: parsed.id,
            entityName: localSnippet.key || remoteSnippet.key,
            localContent: localRaw,
            remoteContent: remoteRaw,
            baseContent: baseRaw ?? null,
            localText: localSnippet.content,
            remoteText: remoteSnippet.content
          });
          break;
        }
      }
    }

    // Step 2d: Ensure prompt.nextVersionNo stays ahead of all merged versions (including bumped versions)
    for (const [promptId, vMap] of mergedVersionsByPrompt.entries()) {
      const prompt = mergedPrompts.get(promptId);
      if (!prompt) continue;
      let maxVersionNo = 0;
      for (const v of Object.values(vMap)) {
        if (v.versionNo > maxVersionNo) {
          maxVersionNo = v.versionNo;
        }
      }
      if (maxVersionNo >= prompt.nextVersionNo) {
        mergedPrompts.set(promptId, {
          ...prompt,
          nextVersionNo: maxVersionNo + 1
        });
      }
    }

    // Step 2e: Post-merge 30-day soft-delete pruning
    const prunedPromptIds = new Set<string>();
    for (const [projectId, project] of Array.from(mergedProjects.entries())) {
      if (!project.isInbox && isExpiredSoftDelete(project.deletedAt, nowMs, retentionMs)) {
        mergedProjects.delete(projectId);
        stats.prunedDeletedEntities += 1;
      }
    }

    for (const [promptId, prompt] of Array.from(mergedPrompts.entries())) {
      if (isExpiredSoftDelete(prompt.deletedAt, nowMs, retentionMs)) {
        mergedPrompts.delete(promptId);
        mergedDrafts.delete(promptId);
        mergedVersionsByPrompt.delete(promptId);
        prunedPromptIds.add(promptId);
        stats.prunedDeletedEntities += 1;
      }
    }

    for (const [snippetId, snippet] of Array.from(mergedSnippets.entries())) {
      if (isExpiredSoftDelete(snippet.deletedAt, nowMs, retentionMs)) {
        mergedSnippets.delete(snippetId);
        stats.prunedDeletedEntities += 1;
      }
    }

    // Remove conflicts for any entity that was pruned
    const activeConflicts = conflicts.filter((c) => {
      if (c.entityKind === 'draft' && prunedPromptIds.has(c.entityId)) {
        conflictPaths.delete(c.path);
        return false;
      }
      if (c.entityKind === 'snippet' && !mergedSnippets.has(c.entityId)) {
        conflictPaths.delete(c.path);
        return false;
      }
      return true;
    });

    // Build merged WorkspaceSnapshot
    const mergedVersions: PromptVersion[] = [];
    for (const vMap of mergedVersionsByPrompt.values()) {
      for (const v of Object.values(vMap)) {
        mergedVersions.push(v);
      }
    }

    const mergedWorkspace: WorkspaceSnapshot = {
      projects: Array.from(mergedProjects.values()),
      prompts: Array.from(mergedPrompts.values()),
      drafts: Array.from(mergedDrafts.values()),
      snippets: Array.from(mergedSnippets.values()),
      versions: mergedVersions
    };

    // Step 2f: Compute upserts and deletes against remoteTree (skipping conflicting paths!)
    const { files: mergedFiles, shas: mergedShas } = await serializeWorkspaceToFiles(
      mergedWorkspace,
      activeWorkspaceId
    );

    const upserts: Record<string, string> = {};
    const deletes: string[] = [];

    for (const [path, content] of Object.entries(mergedFiles)) {
      if (path === MANIFEST_PATH) continue;
      if (conflictPaths.has(path)) continue;
      const desiredSha = mergedShas[path];
      if (desiredSha !== remoteTree[path]) {
        upserts[path] = content;
      }
    }

    for (const remotePath of Object.keys(remoteTree)) {
      if (remotePath === MANIFEST_PATH) continue;
      if (parseSyncPath(remotePath) === null) continue; // Do not delete unknown repo files
      if (conflictPaths.has(remotePath)) continue;
      if (!(remotePath in mergedFiles)) {
        deletes.push(remotePath);
      }
    }

    let finalCommitSha = head.commitSha;
    let finalTreeSha = head.treeSha;

    const hasEntityChanges = Object.keys(upserts).length > 0 || deletes.length > 0;
    const needsManifestInit = !remoteManifestSha;

    let finalManifestContent =
      (remoteManifestSha === baseManifestSha ? cachedManifest : fetchedBlobs[MANIFEST_PATH]) ??
      mergedFiles[MANIFEST_PATH]!;
    let finalManifestSha = remoteManifestSha ?? (await computeGitBlobSha(finalManifestContent));

    if (hasEntityChanges || needsManifestInit) {
      finalManifestContent = canonicalJsonStringify({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        workspaceId: activeWorkspaceId,
        updatedAt: nowIso
      } satisfies SyncManifest);
      finalManifestSha = await computeGitBlobSha(finalManifestContent);
      upserts[MANIFEST_PATH] = finalManifestContent;

      const commitRes = await this.adapter.commitChanges({
        parentCommitSha: head.commitSha,
        baseTreeSha: head.treeSha,
        upserts,
        deletes,
        message: commitMessage
      });
      finalCommitSha = commitRes.commitSha;
      finalTreeSha = commitRes.treeSha;
      stats.uploadedFiles = Object.keys(upserts).length;
      stats.deletedFiles = deletes.length;
      stats.committed = true;
    }

    // Step 2g: Construct next SyncBaseState
    // Non-conflicting paths advance to their synced SHA/content;
    // conflicting paths KEEP their old base SHA/content so the conflict remains tracked until resolved!
    const nextFileShas: Record<string, string> = {};
    const nextFileContents: Record<string, string> = {};

    nextFileShas[MANIFEST_PATH] = finalManifestSha;
    nextFileContents[MANIFEST_PATH] = finalManifestContent;

    for (const [path, content] of Object.entries(mergedFiles)) {
      if (path === MANIFEST_PATH) continue;
      if (conflictPaths.has(path)) {
        if (baseState.fileShas[path] !== undefined) {
          nextFileShas[path] = baseState.fileShas[path]!;
        }
        if (baseState.fileContents[path] !== undefined) {
          nextFileContents[path] = baseState.fileContents[path]!;
        }
        continue;
      }
      const sha = mergedShas[path];
      if (sha !== undefined) {
        nextFileShas[path] = sha;
        nextFileContents[path] = content;
      }
    }

    const nextBaseState: SyncBaseState = {
      workspaceId: activeWorkspaceId,
      lastCommitSha: finalCommitSha,
      fileShas: nextFileShas,
      fileContents: nextFileContents
    };

    return {
      workspace: mergedWorkspace,
      baseState: nextBaseState,
      conflicts: activeConflicts,
      notices,
      commitSha: finalCommitSha,
      treeSha: finalTreeSha,
      tokenExpiresAt: head.tokenExpiresAt,
      stats
    };
  }

  private pruneWorkspaceSnapshot(
    workspace: WorkspaceSnapshot,
    nowMs: number,
    retentionMs: number
  ): { workspace: WorkspaceSnapshot; prunedCount: number } {
    let prunedCount = 0;

    const projects = workspace.projects.filter((p) => {
      if (!p.isInbox && isExpiredSoftDelete(p.deletedAt, nowMs, retentionMs)) {
        prunedCount += 1;
        return false;
      }
      return true;
    });

    const prunedPromptIds = new Set<string>();
    const prompts = workspace.prompts.filter((p) => {
      if (isExpiredSoftDelete(p.deletedAt, nowMs, retentionMs)) {
        prunedPromptIds.add(p.id);
        prunedCount += 1;
        return false;
      }
      return true;
    });

    const drafts = workspace.drafts.filter((d) => !prunedPromptIds.has(d.promptId));
    const versions = workspace.versions.filter((v) => !prunedPromptIds.has(v.promptId));

    const snippets = workspace.snippets.filter((s) => {
      if (isExpiredSoftDelete(s.deletedAt, nowMs, retentionMs)) {
        prunedCount += 1;
        return false;
      }
      return true;
    });

    return {
      workspace: { projects, prompts, drafts, snippets, versions },
      prunedCount
    };
  }
}
