import { z } from 'zod';
import {
  CURRENT_SCHEMA_VERSION,
  type Draft,
  type Project,
  type Prompt,
  type PromptVersion,
  PromptVersionSchema,
  type Snippet
} from '../core/schema';

export const ManifestSchema = z.object({
  schemaVersion: z.number().int().min(1),
  workspaceId: z.string().min(1),
  updatedAt: z.string()
});

export type SyncManifest = z.infer<typeof ManifestSchema>;

export const VersionsMapSchema = z.record(z.string(), PromptVersionSchema);
export type VersionsMap = z.infer<typeof VersionsMapSchema>;

export type SyncErrorCode =
  | 'CONFLICT_422'
  | 'SCHEMA_VERSION_UNSUPPORTED'
  | 'AUTH_ERROR'
  | 'REPO_NOT_FOUND'
  | 'NETWORK_ERROR'
  | 'INVALID_REMOTE_DATA';

export class SyncError extends Error {
  readonly code: SyncErrorCode;
  readonly status?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: SyncErrorCode,
    message: string,
    options?: { status?: number; details?: Record<string, unknown>; cause?: unknown }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SyncError';
    this.code = code;
    this.status = options?.status;
    this.details = options?.details;
  }
}

export function isConflict422Error(err: unknown): boolean {
  if (err instanceof SyncError) {
    return err.code === 'CONFLICT_422';
  }
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return (err as { code?: unknown }).code === 'CONFLICT_422';
  }
  return false;
}

export interface RemoteHeadInfo {
  commitSha: string;
  treeSha: string;
  isEmpty: boolean;
  tokenExpiresAt?: string | null;
}

export interface CommitChangesOptions {
  parentCommitSha: string;
  baseTreeSha: string;
  upserts: Record<string, string>;
  deletes: string[];
  message: string;
}

export interface CommitResult {
  commitSha: string;
  treeSha: string;
}

/**
 * Storage-agnostic sync backend interface.
 * Phase 1 uses GitHubAdapter; Phase 2 can swap in SupabaseAdapter without changing SyncEngine.
 */
export interface SyncAdapter {
  getRemoteHead(): Promise<RemoteHeadInfo>;
  getRemoteTree(treeSha: string): Promise<Record<string, string>>;
  fetchBlobs(paths: string[], commitSha: string): Promise<Record<string, string>>;
  initializeEmptyRepo(manifestContent: string): Promise<CommitResult>;
  commitChanges(opts: CommitChangesOptions): Promise<CommitResult>;
}

export interface WorkspaceSnapshot {
  projects: Project[];
  prompts: Prompt[];
  drafts: Draft[];
  snippets: Snippet[];
  versions: PromptVersion[];
}

export interface SyncBaseState {
  workspaceId: string;
  lastCommitSha: string | null;
  fileShas: Record<string, string>;
  fileContents: Record<string, string>;
}

export interface SyncConflict {
  id: string;
  path: string;
  entityKind: 'draft' | 'snippet';
  entityId: string;
  entityName: string;
  localContent: string;
  remoteContent: string;
  baseContent: string | null;
  localText: string;
  remoteText: string;
}

export type SyncConflictResolutionChoice = 'keep-local' | 'keep-remote' | 'manual';

export interface SyncConflictBackup {
  entityKind: 'draft' | 'snippet';
  entityId: string;
  content: string;
  reason: 'sync-conflict-backup';
  createdAt: string;
}

export interface ResolveSyncConflictInput {
  conflict: SyncConflict;
  choice: SyncConflictResolutionChoice;
  manualText?: string;
  now?: Date;
}

export interface ResolveSyncConflictResult {
  path: string;
  entityKind: 'draft' | 'snippet';
  entityId: string;
  resolvedContent: string;
  resolvedEntity: Draft | Snippet;
  backup: SyncConflictBackup;
}

export interface SyncStats {
  fetchedBlobs: number;
  uploadedFiles: number;
  deletedFiles: number;
  pulledFiles: number;
  prunedDeletedEntities: number;
  retries: number;
  committed: boolean;
}

export interface SyncResult {
  workspace: WorkspaceSnapshot;
  baseState: SyncBaseState;
  conflicts: SyncConflict[];
  notices: string[];
  commitSha: string;
  treeSha: string;
  tokenExpiresAt?: string | null;
  stats: SyncStats;
}

export interface SyncOptions {
  now?: Date;
  commitMessage?: string;
  maxRetries?: number;
  pruneRetentionDays?: number;
  lockName?: string;
}

export function createEmptySyncBaseState(workspaceId: string): SyncBaseState {
  return {
    workspaceId,
    lastCommitSha: null,
    fileShas: {},
    fileContents: {}
  };
}

export { CURRENT_SCHEMA_VERSION };
