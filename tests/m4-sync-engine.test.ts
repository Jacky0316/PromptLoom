import { describe, expect, it } from 'vitest';
import { canonicalJsonStringify, computeGitBlobSha } from '../src/core/gitBlobSha';
import {
  CURRENT_SCHEMA_VERSION,
  createSingleTextBody,
  type Draft,
  DraftSchema,
  getPrimaryText,
  type Project,
  ProjectSchema,
  type Prompt,
  PromptSchema,
  type PromptVersion,
  PromptVersionSchema,
  type Snippet,
  SnippetSchema,
  updatePrimaryText
} from '../src/core/schema';
import { GitHubAdapter } from '../src/sync/githubAdapter';
import {
  acknowledgeConflictInBaseState,
  draftPath,
  MANIFEST_PATH,
  projectPath,
  promptMetaPath,
  resolveSyncConflict,
  serializeWorkspaceToFiles,
  snippetPath,
  SyncEngine,
  versionsPath
} from '../src/sync/syncEngine';
import {
  type CommitChangesOptions,
  type CommitResult,
  createEmptySyncBaseState,
  type RemoteHeadInfo,
  type SyncAdapter,
  type SyncBaseState,
  SyncError,
  type WorkspaceSnapshot
} from '../src/sync/syncTypes';

/* ---------------- In-Memory MockGitHubAdapter ---------------- */

interface CommitRecord {
  commitSha: string;
  treeSha: string;
  parentCommitSha: string | null;
  message: string;
}

class MockGitHubAdapter implements SyncAdapter {
  private headCommitSha: string | null = null;
  private commits = new Map<string, CommitRecord>();
  private trees = new Map<string, Record<string, string>>(); // treeSha -> { path: blobSha }
  private blobs = new Map<string, string>(); // blobSha -> utf8 text
  private commitSeq = 0;

  public tokenExpiresAt: string | null = '2027-01-15 00:00:00 UTC';
  public getRemoteHeadCalls = 0;
  public getRemoteTreeCalls = 0;
  public fetchBlobsCalls = 0;
  public fetchedBlobPaths: string[] = [];
  public initCalls = 0;
  public commitCalls = 0;
  public conflict422Count = 0;
  public beforeCommitHook?: (opts: CommitChangesOptions) => Promise<void> | void;

  resetCounters(): void {
    this.getRemoteHeadCalls = 0;
    this.getRemoteTreeCalls = 0;
    this.fetchBlobsCalls = 0;
    this.fetchedBlobPaths = [];
    this.initCalls = 0;
    this.commitCalls = 0;
    this.conflict422Count = 0;
  }

  getCommitCount(): number {
    return this.commits.size;
  }

  getHeadFiles(): Record<string, string> {
    if (!this.headCommitSha) return {};
    const commit = this.commits.get(this.headCommitSha);
    if (!commit) return {};
    const tree = this.trees.get(commit.treeSha) ?? {};
    const out: Record<string, string> = {};
    for (const [path, blobSha] of Object.entries(tree)) {
      const content = this.blobs.get(blobSha);
      if (content !== undefined) {
        out[path] = content;
      }
    }
    return out;
  }

  async injectDirectRemoteCommit(upserts: Record<string, string>, deletes: string[] = [], message = 'remote edit'): Promise<CommitResult> {
    if (!this.headCommitSha) {
      const manifest = upserts[MANIFEST_PATH] ?? canonicalJsonStringify({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        workspaceId: 'ws_default',
        updatedAt: '2026-01-01T00:00:00.000Z'
      });
      const init = await this.initializeEmptyRepo(manifest);
      const rest: Record<string, string> = {};
      for (const [k, v] of Object.entries(upserts)) {
        if (k !== MANIFEST_PATH) rest[k] = v;
      }
      if (Object.keys(rest).length === 0 && deletes.length === 0) {
        return init;
      }
      return this.commitChanges({
        parentCommitSha: init.commitSha,
        baseTreeSha: init.treeSha,
        upserts: rest,
        deletes,
        message
      });
    }
    const head = this.commits.get(this.headCommitSha)!;
    return this.commitChanges({
      parentCommitSha: head.commitSha,
      baseTreeSha: head.treeSha,
      upserts,
      deletes,
      message
    });
  }

  async getRemoteHead(): Promise<RemoteHeadInfo> {
    this.getRemoteHeadCalls += 1;
    if (!this.headCommitSha) {
      return {
        commitSha: '',
        treeSha: '',
        isEmpty: true,
        tokenExpiresAt: this.tokenExpiresAt
      };
    }
    const head = this.commits.get(this.headCommitSha)!;
    return {
      commitSha: head.commitSha,
      treeSha: head.treeSha,
      isEmpty: false,
      tokenExpiresAt: this.tokenExpiresAt
    };
  }

  async getRemoteTree(treeSha: string): Promise<Record<string, string>> {
    this.getRemoteTreeCalls += 1;
    const tree = this.trees.get(treeSha);
    if (!tree) {
      throw new SyncError('NETWORK_ERROR', `Unknown treeSha ${treeSha}`);
    }
    return { ...tree };
  }

  async fetchBlobs(paths: string[], commitSha: string): Promise<Record<string, string>> {
    this.fetchBlobsCalls += 1;
    this.fetchedBlobPaths.push(...paths);
    const commit = this.commits.get(commitSha);
    if (!commit) {
      throw new SyncError('NETWORK_ERROR', `Unknown commitSha ${commitSha}`);
    }
    const tree = this.trees.get(commit.treeSha) ?? {};
    const out: Record<string, string> = {};
    for (const path of paths) {
      const sha = tree[path];
      if (!sha) {
        throw new SyncError('NETWORK_ERROR', `Missing path ${path} in commit ${commitSha}`);
      }
      const text = this.blobs.get(sha);
      if (text === undefined) {
        throw new SyncError('NETWORK_ERROR', `Missing blob ${sha} for ${path}`);
      }
      out[path] = text;
    }
    return out;
  }

  async initializeEmptyRepo(manifestContent: string): Promise<CommitResult> {
    this.initCalls += 1;
    if (this.headCommitSha !== null) {
      this.conflict422Count += 1;
      throw new SyncError('CONFLICT_422', 'Repo already initialized', { status: 422 });
    }
    const manifestSha = await computeGitBlobSha(manifestContent);
    this.blobs.set(manifestSha, manifestContent);

    const tree: Record<string, string> = { [MANIFEST_PATH]: manifestSha };
    const treeSha = await computeGitBlobSha(canonicalJsonStringify(tree));
    this.trees.set(treeSha, tree);

    this.commitSeq += 1;
    const commitSha = await computeGitBlobSha(`commit:${this.commitSeq}:${treeSha}:root`);
    this.commits.set(commitSha, {
      commitSha,
      treeSha,
      parentCommitSha: null,
      message: 'chore(promptloom): initialize workspace manifest'
    });
    this.headCommitSha = commitSha;

    return { commitSha, treeSha };
  }

  async commitChanges(opts: CommitChangesOptions): Promise<CommitResult> {
    if (this.beforeCommitHook) {
      await this.beforeCommitHook(opts);
    }
    this.commitCalls += 1;

    if (this.headCommitSha !== opts.parentCommitSha) {
      this.conflict422Count += 1;
      throw new SyncError('CONFLICT_422', 'Remote branch moved ahead (422 non-fast-forward)', { status: 422 });
    }

    const baseTree = this.trees.get(opts.baseTreeSha);
    if (!baseTree) {
      throw new SyncError('NETWORK_ERROR', `Unknown baseTreeSha ${opts.baseTreeSha}`);
    }

    const nextTree: Record<string, string> = { ...baseTree };
    for (const delPath of opts.deletes) {
      delete nextTree[delPath];
    }
    for (const [path, content] of Object.entries(opts.upserts)) {
      const blobSha = await computeGitBlobSha(content);
      this.blobs.set(blobSha, content);
      nextTree[path] = blobSha;
    }

    const newTreeSha = await computeGitBlobSha(canonicalJsonStringify(nextTree));
    this.trees.set(newTreeSha, nextTree);

    this.commitSeq += 1;
    const newCommitSha = await computeGitBlobSha(`commit:${this.commitSeq}:${newTreeSha}:${opts.parentCommitSha}`);
    this.commits.set(newCommitSha, {
      commitSha: newCommitSha,
      treeSha: newTreeSha,
      parentCommitSha: opts.parentCommitSha,
      message: opts.message
    });
    this.headCommitSha = newCommitSha;

    return { commitSha: newCommitSha, treeSha: newTreeSha };
  }
}

/* ---------------- Fixture Builders ---------------- */

function makeProject(overrides: Partial<Project> & { id: string }): Project {
  return ProjectSchema.parse({
    name: `Project ${overrides.id}`,
    description: '',
    isInbox: false,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rev: 1,
    deletedAt: null,
    ...overrides
  });
}

function makePrompt(overrides: Partial<Prompt> & { id: string; projectId: string }): Prompt {
  return PromptSchema.parse({
    name: `Prompt ${overrides.id}`,
    description: '',
    variables: {},
    liveVersionId: null,
    liveMarkedAt: null,
    nextVersionNo: 1,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rev: 1,
    deletedAt: null,
    ...overrides
  });
}

function makeDraft(promptId: string, content: string, overrides?: Partial<Draft>): Draft {
  return DraftSchema.parse({
    promptId,
    body: createSingleTextBody(content),
    baseVersionId: null,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rev: 1,
    ...overrides
  });
}

function makeSnippet(overrides: Partial<Snippet> & { id: string; projectId: string; key: string }): Snippet {
  return SnippetSchema.parse({
    description: '',
    content: `Snippet content for ${overrides.key}`,
    variables: [],
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rev: 1,
    deletedAt: null,
    ...overrides
  });
}

function makeVersion(
  overrides: Partial<PromptVersion> & { id: string; promptId: string; versionNo: number }
): PromptVersion {
  const content = `Version v${overrides.versionNo} body (${overrides.id})`;
  return PromptVersionSchema.parse({
    note: `v${overrides.versionNo}`,
    body: createSingleTextBody(content),
    variables: {},
    snippetLock: {},
    flattened: content,
    contentHash: `hash_${overrides.id}`,
    rolledBackFrom: null,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  });
}

function cloneWorkspace(ws: WorkspaceSnapshot): WorkspaceSnapshot {
  return structuredClone(ws);
}

function cloneBaseState(base: SyncBaseState): SyncBaseState {
  return structuredClone(base);
}

function createStarterWorkspace(): WorkspaceSnapshot {
  const proj = makeProject({ id: 'proj_1', name: '客服项目', description: '初始描述' });
  const prompt = makePrompt({
    id: 'prompt_1',
    projectId: 'proj_1',
    name: '售前路由',
    description: '初始提示词描述',
    variables: {
      user_tier: {
        label: '客户等级',
        source: 'CRM',
        example: 'enterprise',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    },
    nextVersionNo: 4
  });
  const draft = makeDraft('prompt_1', '你是售前顾问，用户={{user_tier}}，{{@brand_tone}}');
  const snippet = makeSnippet({
    id: 'snip_1',
    projectId: 'proj_1',
    key: 'brand_tone',
    content: '专业、克制的 B 端语气'
  });
  const versions = [
    makeVersion({ id: 'ver_1', promptId: 'prompt_1', versionNo: 1, createdAt: '2026-01-01T00:01:00.000Z' }),
    makeVersion({ id: 'ver_2', promptId: 'prompt_1', versionNo: 2, createdAt: '2026-01-01T00:02:00.000Z' }),
    makeVersion({ id: 'ver_3', promptId: 'prompt_1', versionNo: 3, createdAt: '2026-01-01T00:03:00.000Z' })
  ];
  return {
    projects: [proj],
    prompts: [prompt],
    drafts: [draft],
    snippets: [snippet],
    versions
  };
}

/* ---------------- Tests ---------------- */

describe('M4 SyncEngine: GitHub Flat Repo Three-Way Merge & Concurrency', () => {
  it('Case 1: initializes an empty repo with manifest.json and uploads all workspace entities', async () => {
    const adapter = new MockGitHubAdapter();
    const engine = new SyncEngine(adapter);
    const ws = createStarterWorkspace();
    const base = createEmptySyncBaseState('ws_test_1');

    const res = await engine.sync(ws, base, { now: new Date('2026-01-02T00:00:00.000Z') });

    expect(adapter.initCalls).toBe(1);
    expect(adapter.commitCalls).toBe(1);
    expect(res.conflicts).toEqual([]);
    expect(res.notices).toEqual([]);
    expect(res.stats.committed).toBe(true);
    expect(res.tokenExpiresAt).toBe('2027-01-15 00:00:00 UTC');

    const remoteFiles = adapter.getHeadFiles();
    expect(Object.keys(remoteFiles).sort()).toEqual([
      MANIFEST_PATH,
      projectPath('proj_1'),
      draftPath('prompt_1'),
      promptMetaPath('prompt_1'),
      versionsPath('prompt_1'),
      snippetPath('snip_1')
    ].sort());

    const { shas } = await serializeWorkspaceToFiles(ws, 'ws_test_1', {
      manifestUpdatedAt: '2026-01-02T00:00:00.000Z'
    });
    for (const [path, sha] of Object.entries(shas)) {
      expect(res.baseState.fileShas[path]).toBe(sha);
      expect(await computeGitBlobSha(remoteFiles[path]!)).toBe(sha);
    }
  });

  it('Case 2: zero-change sync performs 0 blob fetches and 0 commits', async () => {
    const adapter = new MockGitHubAdapter();
    const engine = new SyncEngine(adapter);
    const ws = createStarterWorkspace();
    const initRes = await engine.sync(ws, createEmptySyncBaseState('ws_zero'), {
      now: new Date('2026-01-02T00:00:00.000Z')
    });

    adapter.resetCounters();

    const secondRes = await engine.sync(initRes.workspace, initRes.baseState, {
      now: new Date('2026-01-03T00:00:00.000Z')
    });

    expect(adapter.fetchBlobsCalls).toBe(0);
    expect(adapter.fetchedBlobPaths).toEqual([]);
    expect(adapter.commitCalls).toBe(0);
    expect(secondRes.stats.fetchedBlobs).toBe(0);
    expect(secondRes.stats.committed).toBe(false);
    expect(secondRes.commitSha).toBe(initRes.commitSha);
    expect(secondRes.conflicts).toEqual([]);
  });

  it('Case 3: auto-merges prompt metadata (variables by key updatedAt, liveVersionId by liveMarkedAt) & project fields', async () => {
    const adapter = new MockGitHubAdapter();
    const engine = new SyncEngine(adapter);

    const initialWs = createStarterWorkspace();
    const sync0 = await engine.sync(initialWs, createEmptySyncBaseState('ws_meta'), {
      now: new Date('2026-01-02T00:00:00.000Z')
    });

    const devAWs = cloneWorkspace(sync0.workspace);
    const devABase = cloneBaseState(sync0.baseState);
    const devBWs = cloneWorkspace(sync0.workspace);
    const devBBase = cloneBaseState(sync0.baseState);

    // Device B (pushes first):
    // - updates project description
    // - renames prompt at T2, marks ver_3 live at T2 (newer liveMarkedAt!)
    // - adds var_b and updates user_tier at T1 (older)
    devBWs.projects[0]!.description = '远端更新的项目描述';
    devBWs.projects[0]!.updatedAt = '2026-01-02T10:02:00.000Z';
    devBWs.projects[0]!.rev += 1;

    devBWs.prompts[0]!.name = '售前路由（远端改名）';
    devBWs.prompts[0]!.liveVersionId = 'ver_3';
    devBWs.prompts[0]!.liveMarkedAt = '2026-01-02T10:05:00.000Z';
    devBWs.prompts[0]!.variables = {
      user_tier: {
        label: '旧客户等级',
        source: 'Old CRM',
        example: 'pro',
        updatedAt: '2026-01-02T10:01:00.000Z'
      },
      var_b: {
        label: '远端新增变量',
        source: 'Dify',
        example: 'val_b',
        updatedAt: '2026-01-02T10:02:00.000Z'
      }
    };
    devBWs.prompts[0]!.updatedAt = '2026-01-02T10:05:00.000Z';
    devBWs.prompts[0]!.rev += 1;

    await engine.sync(devBWs, devBBase, { now: new Date('2026-01-02T10:06:00.000Z') });

    // Device A (offline, syncs second):
    // - renames project
    // - edits prompt description at T3 (newer prompt.updatedAt!), marks ver_2 live at T1 (OLDER liveMarkedAt!)
    // - updates user_tier at T3 (newer!) and adds var_a
    devAWs.projects[0]!.name = '本地重命名项目';
    devAWs.projects[0]!.updatedAt = '2026-01-02T10:08:00.000Z';
    devAWs.projects[0]!.rev += 1;

    devAWs.prompts[0]!.description = '本地更新的提示词描述';
    devAWs.prompts[0]!.liveVersionId = 'ver_2';
    devAWs.prompts[0]!.liveMarkedAt = '2026-01-02T10:01:00.000Z';
    devAWs.prompts[0]!.variables = {
      user_tier: {
        label: '最新客户等级',
        source: 'New CRM',
        example: 'vip',
        updatedAt: '2026-01-02T10:09:00.000Z'
      },
      var_a: {
        label: '本地新增变量',
        source: 'Manual',
        example: 'val_a',
        updatedAt: '2026-01-02T10:09:00.000Z'
      }
    };
    devAWs.prompts[0]!.updatedAt = '2026-01-02T10:10:00.000Z';
    devAWs.prompts[0]!.rev += 1;

    const mergedRes = await engine.sync(devAWs, devABase, { now: new Date('2026-01-02T10:11:00.000Z') });

    expect(mergedRes.conflicts).toEqual([]);

    // Project: both name (local) and description (remote) preserved
    const mergedProject = mergedRes.workspace.projects.find((p) => p.id === 'proj_1')!;
    expect(mergedProject.name).toBe('本地重命名项目');
    expect(mergedProject.description).toBe('远端更新的项目描述');

    // Prompt: name (remote) + description (local) + liveVersionId (remote ver_3 because liveMarkedAt 10:05 > 10:01)
    const mergedPrompt = mergedRes.workspace.prompts.find((p) => p.id === 'prompt_1')!;
    expect(mergedPrompt.name).toBe('售前路由（远端改名）');
    expect(mergedPrompt.description).toBe('本地更新的提示词描述');
    expect(mergedPrompt.liveVersionId).toBe('ver_3');
    expect(mergedPrompt.liveMarkedAt).toBe('2026-01-02T10:05:00.000Z');

    // Variables: union of keys, newer updatedAt wins for user_tier
    expect(Object.keys(mergedPrompt.variables).sort()).toEqual(['user_tier', 'var_a', 'var_b']);
    expect(mergedPrompt.variables['user_tier']?.label).toBe('最新客户等级');
    expect(mergedPrompt.variables['var_a']?.label).toBe('本地新增变量');
    expect(mergedPrompt.variables['var_b']?.label).toBe('远端新增变量');
  });

  it('Case 4: handles offline duplicate v4 version collision by keeping remote v4 and bumping local to v5 (+ notice & nextVersionNo)', async () => {
    const adapter = new MockGitHubAdapter();
    const engine = new SyncEngine(adapter);

    const sync0 = await engine.sync(createStarterWorkspace(), createEmptySyncBaseState('ws_ver'), {
      now: new Date('2026-01-02T00:00:00.000Z')
    });

    const devAWs = cloneWorkspace(sync0.workspace);
    const devABase = cloneBaseState(sync0.baseState);
    const devBWs = cloneWorkspace(sync0.workspace);
    const devBBase = cloneBaseState(sync0.baseState);

    // Device B publishes v4 and syncs first
    const remoteV4 = makeVersion({
      id: 'ver_remote_4',
      promptId: 'prompt_1',
      versionNo: 4,
      note: '远端发布的 v4',
      createdAt: '2026-01-02T11:00:00.000Z'
    });
    devBWs.versions.push(remoteV4);
    devBWs.prompts[0]!.nextVersionNo = 5;
    devBWs.prompts[0]!.updatedAt = '2026-01-02T11:00:00.000Z';
    await engine.sync(devBWs, devBBase, { now: new Date('2026-01-02T11:01:00.000Z') });

    // Device A publishes v4 AND v5 offline before syncing
    const localV4 = makeVersion({
      id: 'ver_local_4',
      promptId: 'prompt_1',
      versionNo: 4,
      note: '本地离线发布的 v4',
      createdAt: '2026-01-02T11:02:00.000Z'
    });
    const localV5 = makeVersion({
      id: 'ver_local_5',
      promptId: 'prompt_1',
      versionNo: 5,
      note: '本地离线发布的 v5',
      createdAt: '2026-01-02T11:03:00.000Z'
    });
    devAWs.versions.push(localV4, localV5);
    devAWs.prompts[0]!.nextVersionNo = 6;
    devAWs.prompts[0]!.updatedAt = '2026-01-02T11:03:00.000Z';

    const syncA = await engine.sync(devAWs, devABase, { now: new Date('2026-01-02T11:05:00.000Z') });

    expect(syncA.conflicts).toEqual([]);
    expect(syncA.notices.length).toBe(2);
    expect(syncA.notices[0]).toContain('v4');
    expect(syncA.notices[0]).toContain('v5');
    expect(syncA.notices[1]).toContain('v5');
    expect(syncA.notices[1]).toContain('v6');

    const byId = new Map(syncA.workspace.versions.map((v) => [v.id, v]));
    expect(byId.size).toBe(6);
    expect(byId.get('ver_remote_4')?.versionNo).toBe(4);
    expect(byId.get('ver_remote_4')?.note).toBe('远端发布的 v4');
    expect(byId.get('ver_local_4')?.versionNo).toBe(5);
    expect(byId.get('ver_local_4')?.note).toBe('本地离线发布的 v4');
    expect(byId.get('ver_local_5')?.versionNo).toBe(6);

    // Ensure all versionNos are strictly unique 1..6 and nextVersionNo bumped to 7
    const versionNos = syncA.workspace.versions.map((v) => v.versionNo).sort((a, b) => a - b);
    expect(versionNos).toEqual([1, 2, 3, 4, 5, 6]);
    expect(syncA.workspace.prompts[0]!.nextVersionNo).toBe(7);
  });

  it('Case 5: simultaneous draft & snippet edits emit conflicts without blocking other files + resolveSyncConflict creates backups', async () => {
    const adapter = new MockGitHubAdapter();
    const engine = new SyncEngine(adapter);

    const starter = createStarterWorkspace();
    starter.prompts.push(makePrompt({ id: 'prompt_2', projectId: 'proj_1', name: '无冲突提示词' }));
    starter.drafts.push(makeDraft('prompt_2', '无冲突草稿初版'));

    const sync0 = await engine.sync(starter, createEmptySyncBaseState('ws_conflict'), {
      now: new Date('2026-01-02T00:00:00.000Z')
    });

    const devAWs = cloneWorkspace(sync0.workspace);
    const devABase = cloneBaseState(sync0.baseState);
    const devBWs = cloneWorkspace(sync0.workspace);
    const devBBase = cloneBaseState(sync0.baseState);

    // Device B modifies draft of prompt_1, snippet snip_1, AND adds a brand new project proj_remote
    devBWs.drafts[0]!.body = updatePrimaryText(devBWs.drafts[0]!.body, '远端修改的草稿正文');
    devBWs.drafts[0]!.updatedAt = '2026-01-02T12:00:00.000Z';
    devBWs.drafts[0]!.rev += 1;
    devBWs.snippets[0]!.content = '远端修改的片段内容';
    devBWs.snippets[0]!.updatedAt = '2026-01-02T12:00:00.000Z';
    devBWs.snippets[0]!.rev += 1;
    devBWs.projects.push(makeProject({ id: 'proj_remote', name: '远端新建项目', updatedAt: '2026-01-02T12:00:00.000Z' }));

    await engine.sync(devBWs, devBBase, { now: new Date('2026-01-02T12:01:00.000Z') });

    // Device A modifies draft of prompt_1, snippet snip_1, AND edits non-conflicting prompt_2 draft
    devAWs.drafts[0]!.body = updatePrimaryText(devAWs.drafts[0]!.body, '本地修改的草稿正文');
    devAWs.drafts[0]!.updatedAt = '2026-01-02T12:02:00.000Z';
    devAWs.drafts[0]!.rev += 1;
    devAWs.snippets[0]!.content = '本地修改的片段内容';
    devAWs.snippets[0]!.updatedAt = '2026-01-02T12:02:00.000Z';
    devAWs.snippets[0]!.rev += 1;
    devAWs.drafts[1]!.body = updatePrimaryText(devAWs.drafts[1]!.body, '无冲突草稿本地新内容');
    devAWs.drafts[1]!.updatedAt = '2026-01-02T12:02:00.000Z';
    devAWs.drafts[1]!.rev += 1;

    const syncA = await engine.sync(devAWs, devABase, { now: new Date('2026-01-02T12:03:00.000Z') });

    // Both conflicts reported
    expect(syncA.conflicts.length).toBe(2);
    const draftConflict = syncA.conflicts.find((c) => c.entityKind === 'draft')!;
    const snippetConflict = syncA.conflicts.find((c) => c.entityKind === 'snippet')!;
    expect(draftConflict.entityId).toBe('prompt_1');
    expect(draftConflict.localText).toBe('本地修改的草稿正文');
    expect(draftConflict.remoteText).toBe('远端修改的草稿正文');
    expect(draftConflict.baseContent).not.toBeNull();

    expect(snippetConflict.entityId).toBe('snip_1');
    expect(snippetConflict.localText).toBe('本地修改的片段内容');
    expect(snippetConflict.remoteText).toBe('远端修改的片段内容');

    // Conflicting files were NOT overwritten locally OR remotely
    expect(getPrimaryText(syncA.workspace.drafts.find((d) => d.promptId === 'prompt_1')!.body)).toBe('本地修改的草稿正文');
    expect(syncA.workspace.snippets.find((s) => s.id === 'snip_1')!.content).toBe('本地修改的片段内容');

    const remoteFilesAfter = adapter.getHeadFiles();
    const remoteDraftAfter = DraftSchema.parse(JSON.parse(remoteFilesAfter[draftPath('prompt_1')]!));
    const remoteSnippetAfter = SnippetSchema.parse(JSON.parse(remoteFilesAfter[snippetPath('snip_1')]!));
    expect(getPrimaryText(remoteDraftAfter.body)).toBe('远端修改的草稿正文');
    expect(remoteSnippetAfter.content).toBe('远端修改的片段内容');

    // Non-conflicting files DID sync cleanly in BOTH directions!
    expect(syncA.workspace.projects.some((p) => p.id === 'proj_remote')).toBe(true);
    const remotePrompt2Draft = DraftSchema.parse(JSON.parse(remoteFilesAfter[draftPath('prompt_2')]!));
    expect(getPrimaryText(remotePrompt2Draft.body)).toBe('无冲突草稿本地新内容');

    // Resolve draft conflict with 'keep-local' -> backup stores discarded remote content
    const draftResolved = resolveSyncConflict({
      conflict: draftConflict,
      choice: 'keep-local',
      now: new Date('2026-01-02T12:05:00.000Z')
    });
    expect(draftResolved.backup).toEqual({
      entityKind: 'draft',
      entityId: 'prompt_1',
      content: draftConflict.remoteContent,
      reason: 'sync-conflict-backup',
      createdAt: '2026-01-02T12:05:00.000Z'
    });

    // Resolve snippet conflict with 'manual' -> backup stores remote content
    const snippetResolved = resolveSyncConflict({
      conflict: snippetConflict,
      choice: 'manual',
      manualText: '手动合并后的最终片段内容',
      now: new Date('2026-01-02T12:05:00.000Z')
    });
    expect((snippetResolved.resolvedEntity as Snippet).content).toBe('手动合并后的最终片段内容');
    expect(snippetResolved.backup.reason).toBe('sync-conflict-backup');
    expect(snippetResolved.backup.content).toBe(snippetConflict.remoteContent);

    // Also verify 'keep-remote' backs up discarded local content
    const keepRemoteCheck = resolveSyncConflict({
      conflict: draftConflict,
      choice: 'keep-remote',
      now: new Date('2026-01-02T12:05:00.000Z')
    });
    expect(keepRemoteCheck.backup.content).toBe(draftConflict.localContent);
    expect(getPrimaryText((keepRemoteCheck.resolvedEntity as Draft).body)).toBe('远端修改的草稿正文');

    // Apply resolutions + acknowledge in baseState, then sync again -> 0 conflicts and remote gets resolved content!
    const nextWs = cloneWorkspace(syncA.workspace);
    nextWs.drafts = nextWs.drafts.map((d) =>
      d.promptId === 'prompt_1' ? (draftResolved.resolvedEntity as Draft) : d
    );
    nextWs.snippets = nextWs.snippets.map((s) =>
      s.id === 'snip_1' ? (snippetResolved.resolvedEntity as Snippet) : s
    );

    let nextBase = await acknowledgeConflictInBaseState(syncA.baseState, draftConflict);
    nextBase = await acknowledgeConflictInBaseState(nextBase, snippetConflict);

    const syncAfterResolve = await engine.sync(nextWs, nextBase, { now: new Date('2026-01-02T12:06:00.000Z') });
    expect(syncAfterResolve.conflicts).toEqual([]);
    const finalRemoteFiles = adapter.getHeadFiles();
    expect(getPrimaryText(DraftSchema.parse(JSON.parse(finalRemoteFiles[draftPath('prompt_1')]!)).body)).toBe(
      '本地修改的草稿正文'
    );
    expect(SnippetSchema.parse(JSON.parse(finalRemoteFiles[snippetPath('snip_1')]!)).content).toBe(
      '手动合并后的最终片段内容'
    );
  });

  it('Case 6: schemaVersion gate rejects newer remote schemaVersion without mutating or pushing', async () => {
    const adapter = new MockGitHubAdapter();
    const engine = new SyncEngine(adapter);

    await adapter.injectDirectRemoteCommit({
      [MANIFEST_PATH]: canonicalJsonStringify({
        schemaVersion: CURRENT_SCHEMA_VERSION + 1,
        workspaceId: 'ws_future',
        updatedAt: '2026-06-01T00:00:00.000Z'
      })
    });

    const commitsBefore = adapter.getCommitCount();
    const ws = createStarterWorkspace();

    await expect(
      engine.sync(ws, createEmptySyncBaseState('ws_future'), { now: new Date('2026-06-02T00:00:00.000Z') })
    ).rejects.toMatchObject({
      name: 'SyncError',
      code: 'SCHEMA_VERSION_UNSUPPORTED'
    });

    expect(adapter.getCommitCount()).toBe(commitsBefore);
  });

  it('Case 7: 50 rounds of simulated dual-device concurrent pushes with injected 422 retries and 0 lost updates', async () => {
    const adapter = new MockGitHubAdapter();
    const engine = new SyncEngine(adapter);

    // Seed workspace with 2 prompts & 2 snippets so Device A and Device B can push concurrently
    const seedWs: WorkspaceSnapshot = {
      projects: [makeProject({ id: 'proj_shared', name: '共享项目' })],
      prompts: [
        makePrompt({ id: 'prompt_shared', projectId: 'proj_shared', name: '共享提示词', nextVersionNo: 1 }),
        makePrompt({ id: 'prompt_a', projectId: 'proj_shared', name: 'A专用提示词', nextVersionNo: 1 }),
        makePrompt({ id: 'prompt_b', projectId: 'proj_shared', name: 'B专用提示词', nextVersionNo: 1 })
      ],
      drafts: [
        makeDraft('prompt_a', 'A 初始草稿'),
        makeDraft('prompt_b', 'B 初始草稿')
      ],
      snippets: [
        makeSnippet({ id: 'snip_a', projectId: 'proj_shared', key: 'snip_a', content: 'A 初始片段' }),
        makeSnippet({ id: 'snip_b', projectId: 'proj_shared', key: 'snip_b', content: 'B 初始片段' })
      ],
      versions: []
    };

    const init = await engine.sync(seedWs, createEmptySyncBaseState('ws_stress'), {
      now: new Date('2026-02-01T00:00:00.000Z')
    });

    let devAWs = cloneWorkspace(init.workspace);
    let devABase = cloneBaseState(init.baseState);
    let devBWs = cloneWorkspace(init.workspace);
    let devBBase = cloneBaseState(init.baseState);

    const expectedVarKeys = new Set<string>();
    const expectedVersionIds = new Set<string>();
    const expectedProjectIds = new Set<string>(['proj_shared']);

    let injected422Triggers = 0;

    for (let round = 1; round <= 50; round++) {
      const tsA = new Date(Date.UTC(2026, 1, 1, 0, round, 10)).toISOString();
      const tsB = new Date(Date.UTC(2026, 1, 1, 0, round, 20)).toISOString();

      // Device A mutations: adds variable var_a_<round>, updates draft_a, publishes version on prompt_shared every 2 rounds
      const sharedPromptA = devAWs.prompts.find((p) => p.id === 'prompt_shared')!;
      const varKeyA = `var_a_${round}`;
      sharedPromptA.variables[varKeyA] = { label: `A-${round}`, source: 'A', example: `${round}`, updatedAt: tsA };
      sharedPromptA.updatedAt = tsA;
      sharedPromptA.rev += 1;
      expectedVarKeys.add(varKeyA);

      const draftA = devAWs.drafts.find((d) => d.promptId === 'prompt_a')!;
      draftA.body = updatePrimaryText(draftA.body, `A draft round ${round}`);
      draftA.updatedAt = tsA;
      draftA.rev += 1;

      if (round % 2 === 0) {
        const verIdA = `ver_a_${round}`;
        devAWs.versions.push(
          makeVersion({
            id: verIdA,
            promptId: 'prompt_shared',
            versionNo: sharedPromptA.nextVersionNo,
            note: `A round ${round}`,
            createdAt: tsA
          })
        );
        sharedPromptA.nextVersionNo += 1;
        expectedVersionIds.add(verIdA);
      }

      if (round % 10 === 0) {
        const projId = `proj_a_${round}`;
        devAWs.projects.push(makeProject({ id: projId, name: `A项目${round}`, updatedAt: tsA }));
        expectedProjectIds.add(projId);
      }

      // Device B mutations: adds variable var_b_<round>, updates draft_b & snip_b, publishes version on prompt_shared every 2 rounds (colliding versionNo!)
      const sharedPromptB = devBWs.prompts.find((p) => p.id === 'prompt_shared')!;
      const varKeyB = `var_b_${round}`;
      sharedPromptB.variables[varKeyB] = { label: `B-${round}`, source: 'B', example: `${round}`, updatedAt: tsB };
      sharedPromptB.updatedAt = tsB;
      sharedPromptB.rev += 1;
      expectedVarKeys.add(varKeyB);

      const draftB = devBWs.drafts.find((d) => d.promptId === 'prompt_b')!;
      draftB.body = updatePrimaryText(draftB.body, `B draft round ${round}`);
      draftB.updatedAt = tsB;
      draftB.rev += 1;

      const snipB = devBWs.snippets.find((s) => s.id === 'snip_b')!;
      snipB.content = `B snippet round ${round}`;
      snipB.updatedAt = tsB;
      snipB.rev += 1;

      if (round % 2 === 0) {
        const verIdB = `ver_b_${round}`;
        devBWs.versions.push(
          makeVersion({
            id: verIdB,
            promptId: 'prompt_shared',
            versionNo: sharedPromptB.nextVersionNo,
            note: `B round ${round}`,
            createdAt: tsB
          })
        );
        sharedPromptB.nextVersionNo += 1;
        expectedVersionIds.add(verIdB);
      }

      // On every 3rd round, inject a real mid-flight concurrent push right before Device A's commit to force a 422 retry!
      if (round % 3 === 0) {
        let alreadyInjectedThisRound = false;
        adapter.beforeCommitHook = async () => {
          if (alreadyInjectedThisRound) return;
          alreadyInjectedThisRound = true;
          injected422Triggers += 1;
          adapter.beforeCommitHook = undefined;
          // Device B races and commits first right before Device A patches ref!
          const resB = await engine.sync(devBWs, devBBase, {
            now: new Date(tsB),
            lockName: 'promptloom-sync-dev-b'
          });
          devBWs = resB.workspace;
          devBBase = resB.baseState;
        };

        const resA = await engine.sync(devAWs, devABase, {
          now: new Date(tsA),
          lockName: 'promptloom-sync-dev-a'
        });
        expect(resA.conflicts).toEqual([]);
        expect(resA.stats.retries).toBeGreaterThanOrEqual(1);
        devAWs = resA.workspace;
        devABase = resA.baseState;
      } else {
        // Alternate push order
        if (round % 2 === 0) {
          const resA = await engine.sync(devAWs, devABase, {
            now: new Date(tsA),
            lockName: 'promptloom-sync-dev-a'
          });
          expect(resA.conflicts).toEqual([]);
          devAWs = resA.workspace;
          devABase = resA.baseState;

          const resB = await engine.sync(devBWs, devBBase, {
            now: new Date(tsB),
            lockName: 'promptloom-sync-dev-b'
          });
          expect(resB.conflicts).toEqual([]);
          devBWs = resB.workspace;
          devBBase = resB.baseState;
        } else {
          const resB = await engine.sync(devBWs, devBBase, {
            now: new Date(tsB),
            lockName: 'promptloom-sync-dev-b'
          });
          expect(resB.conflicts).toEqual([]);
          devBWs = resB.workspace;
          devBBase = resB.baseState;

          const resA = await engine.sync(devAWs, devABase, {
            now: new Date(tsA),
            lockName: 'promptloom-sync-dev-a'
          });
          expect(resA.conflicts).toEqual([]);
          devAWs = resA.workspace;
          devABase = resA.baseState;
        }
      }
    }

    // Final convergence sync for both devices
    const finalA = await engine.sync(devAWs, devABase, {
      now: new Date('2026-02-02T00:00:00.000Z'),
      lockName: 'promptloom-sync-dev-a'
    });
    const finalB = await engine.sync(devBWs, devBBase, {
      now: new Date('2026-02-02T00:00:01.000Z'),
      lockName: 'promptloom-sync-dev-b'
    });

    expect(injected422Triggers).toBeGreaterThanOrEqual(16);
    expect(adapter.conflict422Count).toBeGreaterThanOrEqual(16);
    expect(finalA.conflicts).toEqual([]);
    expect(finalB.conflicts).toEqual([]);

    // Verify 0 lost updates across all 50 rounds!
    const sharedFinal = finalB.workspace.prompts.find((p) => p.id === 'prompt_shared')!;
    expect(Object.keys(sharedFinal.variables).length).toBe(expectedVarKeys.size);
    for (const key of expectedVarKeys) {
      expect(sharedFinal.variables[key]).toBeDefined();
    }

    const finalVersionIds = new Set(finalB.workspace.versions.map((v) => v.id));
    expect(finalVersionIds.size).toBe(expectedVersionIds.size);
    for (const vid of expectedVersionIds) {
      expect(finalVersionIds.has(vid)).toBe(true);
    }

    // All version numbers strictly unique 1..N
    const versionNos = finalB.workspace.versions.map((v) => v.versionNo).sort((a, b) => a - b);
    expect(versionNos).toEqual(Array.from({ length: expectedVersionIds.size }, (_, i) => i + 1));
    expect(sharedFinal.nextVersionNo).toBe(expectedVersionIds.size + 1);

    // Projects & latest drafts/snippets intact
    expect(new Set(finalB.workspace.projects.map((p) => p.id))).toEqual(expectedProjectIds);
    expect(getPrimaryText(finalB.workspace.drafts.find((d) => d.promptId === 'prompt_a')!.body)).toBe('A draft round 50');
    expect(getPrimaryText(finalB.workspace.drafts.find((d) => d.promptId === 'prompt_b')!.body)).toBe('B draft round 50');
    expect(finalB.workspace.snippets.find((s) => s.id === 'snip_b')!.content).toBe('B snippet round 50');

    // Both devices converged to byte-identical entity files
    const serA = await serializeWorkspaceToFiles(finalA.workspace, 'ws_stress', {
      manifestUpdatedAt: '2026-02-02T00:00:00.000Z'
    });
    const serB = await serializeWorkspaceToFiles(finalB.workspace, 'ws_stress', {
      manifestUpdatedAt: '2026-02-02T00:00:00.000Z'
    });
    expect(serA.shas).toEqual(serB.shas);
  });

  it('Case 8: prunes soft-deleted items older than 30 days locally and remotely while keeping recent deletes & restored items', async () => {
    const adapter = new MockGitHubAdapter();
    const engine = new SyncEngine(adapter);

    const ws: WorkspaceSnapshot = {
      projects: [
        makeProject({ id: 'proj_keep', name: '保留项目' }),
        makeProject({
          id: 'proj_old_del',
          name: '超过30天删除项目',
          deletedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }),
        makeProject({
          id: 'proj_recent_del',
          name: '10天前删除项目',
          deletedAt: '2026-01-26T00:00:00.000Z',
          updatedAt: '2026-01-26T00:00:00.000Z'
        })
      ],
      prompts: [
        makePrompt({
          id: 'prompt_old_del',
          projectId: 'proj_keep',
          name: '超过30天删除提示词',
          deletedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }),
        makePrompt({
          id: 'prompt_restored',
          projectId: 'proj_keep',
          name: '将被远端恢复的提示词',
          deletedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        })
      ],
      drafts: [
        makeDraft('prompt_old_del', '将随过期提示词一起清理的草稿'),
        makeDraft('prompt_restored', '恢复提示词的草稿')
      ],
      snippets: [
        makeSnippet({
          id: 'snip_old_del',
          projectId: 'proj_keep',
          key: 'old_snip',
          deletedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }),
        makeSnippet({
          id: 'snip_recent_del',
          projectId: 'proj_keep',
          key: 'recent_snip',
          deletedAt: '2026-01-28T00:00:00.000Z',
          updatedAt: '2026-01-28T00:00:00.000Z'
        })
      ],
      versions: [
        makeVersion({ id: 'ver_old_del', promptId: 'prompt_old_del', versionNo: 1 })
      ]
    };

    // First sync on Jan 29 (within 30 days -> nothing pruned yet)
    const syncJan29 = await engine.sync(ws, createEmptySyncBaseState('ws_prune'), {
      now: new Date('2026-01-29T00:00:00.000Z')
    });
    expect(syncJan29.stats.prunedDeletedEntities).toBe(0);
    expect(adapter.getHeadFiles()[promptMetaPath('prompt_old_del')]).toBeDefined();
    expect(adapter.getHeadFiles()[draftPath('prompt_old_del')]).toBeDefined();
    expect(adapter.getHeadFiles()[versionsPath('prompt_old_del')]).toBeDefined();

    // Before the Feb 5 sync, remote restores `prompt_restored` (sets deletedAt: null)
    const restoredPrompt = makePrompt({
      id: 'prompt_restored',
      projectId: 'proj_keep',
      name: '将被远端恢复的提示词',
      deletedAt: null,
      updatedAt: '2026-02-04T12:00:00.000Z',
      rev: 2
    });
    await adapter.injectDirectRemoteCommit({
      [promptMetaPath('prompt_restored')]: canonicalJsonStringify(restoredPrompt)
    });

    // Now sync on Feb 5 (35 days after Jan 1, only 10 days after Jan 26)
    const syncFeb5 = await engine.sync(syncJan29.workspace, syncJan29.baseState, {
      now: new Date('2026-02-05T00:00:00.000Z')
    });

    // 3 expired entities pruned: proj_old_del, prompt_old_del, snip_old_del
    expect(syncFeb5.stats.prunedDeletedEntities).toBe(3);

    // Expired entities & associated draft/versions removed locally
    expect(syncFeb5.workspace.projects.map((p) => p.id).sort()).toEqual(['proj_keep', 'proj_recent_del']);
    expect(syncFeb5.workspace.prompts.map((p) => p.id)).toEqual(['prompt_restored']);
    expect(syncFeb5.workspace.prompts[0]!.deletedAt).toBeNull();
    expect(syncFeb5.workspace.drafts.map((d) => d.promptId)).toEqual(['prompt_restored']);
    expect(syncFeb5.workspace.versions).toEqual([]);
    expect(syncFeb5.workspace.snippets.map((s) => s.id)).toEqual(['snip_recent_del']);

    // Expired files deleted from remote tree too (including prompt_old_del's draft.json & versions.json)
    const remoteAfterPrune = adapter.getHeadFiles();
    expect(remoteAfterPrune[projectPath('proj_old_del')]).toBeUndefined();
    expect(remoteAfterPrune[promptMetaPath('prompt_old_del')]).toBeUndefined();
    expect(remoteAfterPrune[draftPath('prompt_old_del')]).toBeUndefined();
    expect(remoteAfterPrune[versionsPath('prompt_old_del')]).toBeUndefined();
    expect(remoteAfterPrune[snippetPath('snip_old_del')]).toBeUndefined();

    // Recent soft-deletes and restored prompt remain intact on remote
    expect(remoteAfterPrune[projectPath('proj_recent_del')]).toBeDefined();
    expect(remoteAfterPrune[snippetPath('snip_recent_del')]).toBeDefined();
    expect(remoteAfterPrune[promptMetaPath('prompt_restored')]).toBeDefined();
  });

  it('GitHubAdapter: chunks GraphQL fetchBlobs at 20 aliases, falls back to REST on partial GraphQL errors, and captures token expiration header', async () => {
    const graphqlBatchSizes: number[] = [];
    const restFallbackPaths: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === 'https://api.github.com/graphql') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          variables: Record<string, string>;
        };
        const exprEntries = Object.entries(body.variables).filter(([k]) => k.startsWith('e'));
        graphqlBatchSizes.push(exprEntries.length);

        const repoObj: Record<string, { oid: string; text: string; isBinary: boolean } | null> = {};
        for (const [k, expr] of exprEntries) {
          const idx = k.slice(1);
          const path = expr.split(':').slice(1).join(':');
          // Simulate partial GraphQL failure for path #21 (idx in second batch)
          if (path === 'snippets/s21.json') {
            repoObj[`b${idx}`] = null;
          } else {
            repoObj[`b${idx}`] = { oid: 'abc', text: `content:${path}`, isBinary: false };
          }
        }

        return new Response(
          JSON.stringify({
            data: { repository: repoObj },
            errors: [{ message: 'partial error on s21' }]
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'github-authentication-token-expiration': '2026-12-31 23:59:59 UTC'
            }
          }
        );
      }

      if (decodeURIComponent(url).includes('/contents/snippets/s21.json')) {
        restFallbackPaths.push('snippets/s21.json');
        const encoded = Buffer.from('rest-fallback:snippets/s21.json', 'utf8').toString('base64');
        return new Response(
          JSON.stringify({
            type: 'file',
            encoding: 'base64',
            content: encoded,
            sha: 'deadbeef'
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        );
      }

      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    };

    const gh = new GitHubAdapter({
      pat: 'ghp_test_token',
      owner: 'octocat',
      repo: 'promptloom-vault',
      branch: 'main',
      fetchImpl: mockFetch
    });

    const paths = Array.from({ length: 25 }, (_, i) => `snippets/s${i + 1}.json`);
    const blobs = await gh.fetchBlobs(paths, 'commit_sha_123');

    expect(graphqlBatchSizes).toEqual([20, 5]);
    expect(restFallbackPaths).toEqual(['snippets/s21.json']);
    expect(Object.keys(blobs).length).toBe(25);
    expect(blobs['snippets/s1.json']).toBe('content:snippets/s1.json');
    expect(blobs['snippets/s21.json']).toBe('rest-fallback:snippets/s21.json');
    expect(gh.tokenExpiresAt).toBe('2026-12-31 23:59:59 UTC');
  });
});
