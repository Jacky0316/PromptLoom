import { describe, expect, it } from 'vitest';
import { canonicalJsonStringify, computeGitBlobSha } from '../src/core/gitBlobSha';
import {
  exportWorkspaceSnapshot,
  mergeImportIdempotent,
  parseWorkspaceImport,
  type WorkspaceData
} from '../src/core/portability';
import {
  CURRENT_SCHEMA_VERSION,
  createSingleTextBody,
  type Draft,
  type Project,
  type Prompt,
  type PromptVersion,
  type Snippet
} from '../src/core/schema';
import {
  buildSnippetLock,
  computeVariableDiff,
  detectSnippetSaveErrors,
  detectVersionDrift,
  findMissingSnippetsForMove,
  findReverseReferences,
  replaceSnippetTag,
  validateSnippetKey
} from '../src/core/snippetEngine';
import { buildSnippetMap } from '../src/core/tokens';

const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';
const T3 = '2026-01-03T00:00:00.000Z';

function makeProject(overrides: Partial<Project> & { id: string; name: string }): Project {
  return {
    description: '',
    isInbox: false,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: T1,
    updatedAt: T1,
    rev: 1,
    deletedAt: null,
    ...overrides
  };
}

function makePrompt(
  overrides: Partial<Prompt> & { id: string; projectId: string; name: string }
): Prompt {
  return {
    description: '',
    variables: {},
    liveVersionId: null,
    liveMarkedAt: null,
    nextVersionNo: 1,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: T1,
    updatedAt: T1,
    rev: 1,
    deletedAt: null,
    ...overrides
  };
}

function makeDraft(overrides: Partial<Draft> & { promptId: string; content?: string }): Draft {
  const { content = '', ...rest } = overrides;
  return {
    body: createSingleTextBody(content),
    baseVersionId: null,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: T1,
    updatedAt: T1,
    rev: 1,
    ...rest
  };
}

function makeSnippet(
  overrides: Partial<Snippet> & { id: string; projectId: string; key: string; content: string }
): Snippet {
  return {
    description: '',
    variables: [],
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: T1,
    updatedAt: T1,
    rev: 1,
    deletedAt: null,
    ...overrides
  };
}

function makeVersion(
  overrides: Partial<PromptVersion> & { id: string; promptId: string; versionNo: number }
): PromptVersion {
  return {
    note: '',
    body: createSingleTextBody('body'),
    variables: {},
    snippetLock: {},
    flattened: 'body',
    contentHash: '0'.repeat(40),
    rolledBackFrom: null,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: T1,
    ...overrides
  };
}

describe('M2 Snippet Engine', () => {
  describe('validateSnippetKey', () => {
    it('accepts valid snippet keys', () => {
      expect(validateSnippetKey('brand_tone')).toEqual({ valid: true });
      expect(validateSnippetKey('_private-1')).toEqual({ valid: true });
      expect(validateSnippetKey('A')).toEqual({ valid: true });
      expect(validateSnippetKey('a'.repeat(60))).toEqual({ valid: true });
    });

    it('rejects empty, overly long, or invalid snippet keys', () => {
      expect(validateSnippetKey('').valid).toBe(false);
      expect(validateSnippetKey('1starts_with_digit').valid).toBe(false);
      expect(validateSnippetKey('-starts-with-hyphen').valid).toBe(false);
      expect(validateSnippetKey('has space').valid).toBe(false);
      expect(validateSnippetKey('中文标识').valid).toBe(false);
      expect(validateSnippetKey('a'.repeat(61)).valid).toBe(false);
    });
  });

  describe('detectSnippetSaveErrors', () => {
    it('detects direct and indirect cycle paths (A → B → A)', () => {
      const snipA = makeSnippet({ id: 's_a', projectId: 'p1', key: 'A', content: 'old A' });
      const snipB = makeSnippet({ id: 's_b', projectId: 'p1', key: 'B', content: 'Hello {{@A}}' });

      const errors = detectSnippetSaveErrors('A', 'Use {{@B}}', [snipA, snipB]);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.type).toBe('cycle');
      expect(errors[0]?.path).toBe('A → B → A');

      const selfErrors = detectSnippetSaveErrors('A', 'Self {{@A}}', [snipA]);
      expect(selfErrors).toHaveLength(1);
      expect(selfErrors[0]?.type).toBe('cycle');
      expect(selfErrors[0]?.path).toBe('A → A');
    });

    it('allows depth 5 and blocks depth 6 (both downstream and upstream)', () => {
      const chain5: Snippet[] = [
        makeSnippet({ id: 's1', projectId: 'p1', key: 'L1', content: '{{@L2}}' }),
        makeSnippet({ id: 's2', projectId: 'p1', key: 'L2', content: '{{@L3}}' }),
        makeSnippet({ id: 's3', projectId: 'p1', key: 'L3', content: '{{@L4}}' }),
        makeSnippet({ id: 's4', projectId: 'p1', key: 'L4', content: '{{@L5}}' }),
        makeSnippet({ id: 's5', projectId: 'p1', key: 'L5', content: 'leaf' }),
        makeSnippet({ id: 's6', projectId: 'p1', key: 'L6', content: 'deep leaf' })
      ];

      // Saving L1 -> L2 -> L3 -> L4 -> L5 (exact depth 5) is allowed
      expect(detectSnippetSaveErrors('L1', '{{@L2}}', chain5, 5)).toEqual([]);

      // Editing L5 to reference L6 makes L1 -> L2 -> L3 -> L4 -> L5 -> L6 (depth 6) -> blocked
      const upstreamDepthErrors = detectSnippetSaveErrors('L5', '{{@L6}}', chain5, 5);
      expect(upstreamDepthErrors.some((e) => e.type === 'depth' && e.key === 'L6')).toBe(true);

      // Editing L0 to reference L1 when L1..L5 already exist -> L0 -> L1 -> L2 -> L3 -> L4 -> L5 (depth 6) -> blocked
      const downstreamDepthErrors = detectSnippetSaveErrors('L0', '{{@L1}}', chain5, 5);
      expect(downstreamDepthErrors.some((e) => e.type === 'depth' && e.key === 'L5')).toBe(true);
    });

    it('ignores missing snippet references when checking save errors', () => {
      const errors = detectSnippetSaveErrors('A', 'Ref {{@not_created_yet}}', []);
      expect(errors).toEqual([]);
    });
  });

  describe('findReverseReferences', () => {
    it('finds all active prompts and other snippets in the same project referencing {{@key}}', () => {
      const prompts: Prompt[] = [
        makePrompt({ id: 'pr1', projectId: 'p1', name: '售前话术' }),
        makePrompt({ id: 'pr2', projectId: 'p1', name: '仅同名子串' }),
        makePrompt({ id: 'pr3', projectId: 'p1', name: '已删除提示词', deletedAt: T2 }),
        makePrompt({ id: 'pr4', projectId: 'p2', name: '其他项目提示词' })
      ];
      const drafts = new Map<string, string>([
        ['pr1', '规范：{{@tone}}，用户={{user_name}}'],
        ['pr2', '不匹配：{{@tone_extra}} {{tone}} {{#tone#}}'],
        ['pr3', '{{@tone}}'],
        ['pr4', '{{@tone}}']
      ]);
      const snippets: Snippet[] = [
        makeSnippet({ id: 's1', projectId: 'p1', key: 'tone', content: '礼貌专业 {{@tone}}' }),
        makeSnippet({ id: 's2', projectId: 'p1', key: 'wrapper', content: '前缀 {{@tone}}' }),
        makeSnippet({
          id: 's3',
          projectId: 'p1',
          key: 'deleted_wrapper',
          content: '{{@tone}}',
          deletedAt: T2
        }),
        makeSnippet({ id: 's4', projectId: 'p2', key: 'other_proj_snip', content: '{{@tone}}' })
      ];

      const refs = findReverseReferences('tone', 'p1', prompts, drafts, snippets);
      expect(refs).toEqual([
        { kind: 'prompt', id: 'pr1', name: '售前话术' },
        { kind: 'snippet', id: 's2', name: 'wrapper', key: 'wrapper' }
      ]);
    });
  });

  describe('replaceSnippetTag', () => {
    it('replaces exact {{@oldKey}} tokens without touching similar keys, vars, or Dify refs', () => {
      const input =
        '开头 {{@brand}} 中间 {{@brand_v2}} 变量 {{brand}} 系统 {{#brand#}} 再次 {{@brand}}';
      const output = replaceSnippetTag(input, 'brand', 'company_brand');
      expect(output).toBe(
        '开头 {{@company_brand}} 中间 {{@brand_v2}} 变量 {{brand}} 系统 {{#brand#}} 再次 {{@company_brand}}'
      );
    });

    it('returns text unchanged when oldKey equals newKey or text is empty', () => {
      expect(replaceSnippetTag('{{@a}}', 'a', 'a')).toBe('{{@a}}');
      expect(replaceSnippetTag('', 'a', 'b')).toBe('');
    });
  });

  describe('findMissingSnippetsForMove', () => {
    it('collects all transitive missing snippets up to 5 layers on project move', () => {
      const fromSnippets: Snippet[] = [
        makeSnippet({ id: 'f1', projectId: 'p1', key: 'root', content: 'R {{@mid}}' }),
        makeSnippet({ id: 'f2', projectId: 'p1', key: 'mid', content: 'M {{@leaf}} {{@shared}}' }),
        makeSnippet({ id: 'f3', projectId: 'p1', key: 'leaf', content: 'L {{@deep4}}' }),
        makeSnippet({ id: 'f4', projectId: 'p1', key: 'deep4', content: 'D4 {{@deep5}}' }),
        makeSnippet({ id: 'f5', projectId: 'p1', key: 'deep5', content: 'D5 {{@deep6}}' }),
        makeSnippet({ id: 'f6', projectId: 'p1', key: 'deep6', content: 'D6 beyond 5' }),
        makeSnippet({ id: 'f7', projectId: 'p1', key: 'shared', content: 'Shared' }),
        makeSnippet({ id: 'f8', projectId: 'p1', key: 'unused', content: 'Unused' })
      ];

      const toSnippets: Snippet[] = [
        makeSnippet({ id: 't1', projectId: 'p2', key: 'shared', content: 'Already in target' }),
        makeSnippet({
          id: 't2',
          projectId: 'p2',
          key: 'leaf',
          content: 'Soft-deleted in target',
          deletedAt: T2
        })
      ];

      const missing = findMissingSnippetsForMove('Start {{@root}}', fromSnippets, toSnippets);
      expect(missing.map((s) => s.key)).toEqual(['root', 'mid', 'leaf', 'deep4', 'deep5']);
    });
  });

  describe('buildSnippetLock & detectVersionDrift', () => {
    it('freezes transitive snippets with SHA-1 and detects modified and deleted drift', async () => {
      const sTone = makeSnippet({
        id: 's1',
        projectId: 'p1',
        key: 'tone',
        content: '保持专业 {{@signoff}}'
      });
      const sSignoff = makeSnippet({
        id: 's2',
        projectId: 'p1',
        key: 'signoff',
        content: '此致敬礼'
      });
      const sUnused = makeSnippet({
        id: 's3',
        projectId: 'p1',
        key: 'unused',
        content: '不会锁定'
      });

      const lock = await buildSnippetLock('主提示词 {{@tone}}', [sTone, sSignoff, sUnused]);
      expect(Object.keys(lock).sort()).toEqual(['signoff', 'tone']);
      expect(lock.tone?.hash).toBe(await computeGitBlobSha(sTone.content));
      expect(lock.signoff?.hash).toBe(await computeGitBlobSha(sSignoff.content));

      const version = makeVersion({
        id: 'v1',
        promptId: 'pr1',
        versionNo: 1,
        snippetLock: lock
      });

      // Unchanged -> zero drift
      expect(await detectVersionDrift(version, [sTone, sSignoff])).toEqual([]);

      // Modify tone, soft-delete signoff -> detect both reasons
      const modifiedTone = { ...sTone, content: '保持热情 {{@signoff}}' };
      const deletedSignoff = { ...sSignoff, deletedAt: T2 };
      const drift = await detectVersionDrift(version, [modifiedTone, deletedSignoff]);
      expect(drift).toEqual([
        { key: 'tone', reason: 'modified' },
        { key: 'signoff', reason: 'deleted' }
      ]);

      // Completely missing snippet also reports 'deleted'
      const driftMissing = await detectVersionDrift(version, [sTone]);
      expect(driftMissing).toEqual([{ key: 'signoff', reason: 'deleted' }]);
    });
  });

  describe('computeVariableDiff', () => {
    it('diffs variables across main prompt and snippets while ignoring Dify {{#...#}} refs', () => {
      const snippetsByKey = buildSnippetMap([
        makeSnippet({
          id: 's1',
          projectId: 'p1',
          key: 'ctx',
          content: '行业={{industry}}，参考={{#context#}}'
        }),
        makeSnippet({
          id: 's2',
          projectId: 'p1',
          key: 'cta',
          content: '联系={{sales_rep}}'
        })
      ]);

      const left = '你好 {{customer}}，{{@ctx}}，旧字段={{legacy_flag}} {{#sys.query#}}';
      const right = '你好 {{customer}}，{{@ctx}}，新字段={{plan_tier}} {{@cta}} {{#sys.query#}}';

      const diff = computeVariableDiff(left, right, snippetsByKey);
      expect(diff).toEqual({
        added: ['plan_tier', 'sales_rep'],
        removed: ['legacy_flag'],
        unchanged: ['customer', 'industry']
      });
    });
  });
});

describe('M3 Workspace Portability', () => {
  const sampleData: WorkspaceData = {
    projects: [makeProject({ id: 'p1', name: '收件箱', isInbox: true, updatedAt: T1, rev: 1 })],
    prompts: [makePrompt({ id: 'pr1', projectId: 'p1', name: '客服回复', updatedAt: T1, rev: 1 })],
    drafts: [makeDraft({ promptId: 'pr1', content: '草稿 v1', updatedAt: T1, rev: 1 })],
    snippets: [
      makeSnippet({
        id: 's1',
        projectId: 'p1',
        key: 'tone',
        content: '友好专业',
        updatedAt: T1,
        rev: 1
      })
    ],
    versions: [makeVersion({ id: 'v1', promptId: 'pr1', versionNo: 1, flattened: '版本 1' })]
  };

  it('exports canonical JSON and parses it back cleanly', () => {
    const exported = exportWorkspaceSnapshot({
      ...sampleData,
      exportedAt: T1
    });

    expect(exported.endsWith('\n')).toBe(true);
    const parsed = parseWorkspaceImport(exported);
    expect(parsed.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(parsed.exportedAt).toBe(T1);
    expect(parsed.projects).toHaveLength(1);
    expect(parsed.versions).toHaveLength(1);
  });

  it('throws clear Chinese errors on malformed JSON or schema violations', () => {
    expect(() => parseWorkspaceImport('{bad json')).toThrow(/不是有效的 JSON/);
    expect(() => parseWorkspaceImport(JSON.stringify({ schemaVersion: 'bad' }))).toThrow(
      /格式校验不通过/
    );
  });

  it('merges by newer updatedAt / higher rev and guarantees idempotent double-import with zero duplicates', () => {
    const existing: WorkspaceData = {
      projects: [
        makeProject({ id: 'p1', name: '本地旧名称', updatedAt: T1, rev: 1 }),
        makeProject({ id: 'p2', name: '本地更新项目', updatedAt: T3, rev: 2 })
      ],
      prompts: [
        makePrompt({ id: 'pr1', projectId: 'p1', name: '同时间低 rev', updatedAt: T2, rev: 1 })
      ],
      drafts: [
        makeDraft({ promptId: 'pr1', content: '本地较新草稿', updatedAt: T3, rev: 2 })
      ],
      snippets: [
        makeSnippet({
          id: 's1',
          projectId: 'p1',
          key: 'tone',
          content: '旧片段',
          updatedAt: T1,
          rev: 1
        })
      ],
      versions: [makeVersion({ id: 'v1', promptId: 'pr1', versionNo: 1, flattened: 'v1' })]
    };

    const incomingJson = exportWorkspaceSnapshot({
      exportedAt: T3,
      projects: [
        makeProject({ id: 'p1', name: '导入新名称', updatedAt: T2, rev: 2 }),
        makeProject({ id: 'p2', name: '导入旧名称', updatedAt: T1, rev: 1 }),
        makeProject({ id: 'p3', name: '新增项目', updatedAt: T2, rev: 1 })
      ],
      prompts: [
        makePrompt({ id: 'pr1', projectId: 'p1', name: '同时间高 rev', updatedAt: T2, rev: 3 })
      ],
      drafts: [
        makeDraft({ promptId: 'pr1', content: '导入旧草稿', updatedAt: T1, rev: 1 }),
        makeDraft({ promptId: 'pr2', content: '新草稿', updatedAt: T2, rev: 1 })
      ],
      snippets: [
        makeSnippet({
          id: 's1',
          projectId: 'p1',
          key: 'tone',
          content: '新片段',
          updatedAt: T2,
          rev: 2
        })
      ],
      versions: [
        makeVersion({ id: 'v1', promptId: 'pr1', versionNo: 1, flattened: 'should-not-overwrite' }),
        makeVersion({ id: 'v2', promptId: 'pr1', versionNo: 2, flattened: 'v2' })
      ]
    });

    const parsedIncoming = parseWorkspaceImport(incomingJson);
    const firstMerge = mergeImportIdempotent(existing, parsedIncoming);

    // Check merge conflict resolution rules
    expect(firstMerge.projects.find((p) => p.id === 'p1')?.name).toBe('导入新名称');
    expect(firstMerge.projects.find((p) => p.id === 'p2')?.name).toBe('本地更新项目');
    expect(firstMerge.projects.find((p) => p.id === 'p3')?.name).toBe('新增项目');
    expect(firstMerge.prompts.find((p) => p.id === 'pr1')?.name).toBe('同时间高 rev');
    expect(firstMerge.drafts.find((d) => d.promptId === 'pr1')?.body.segments[0]?.content).toBe(
      '本地较新草稿'
    );
    expect(firstMerge.drafts.find((d) => d.promptId === 'pr2')?.body.segments[0]?.content).toBe(
      '新草稿'
    );
    expect(firstMerge.snippets.find((s) => s.id === 's1')?.content).toBe('新片段');
    // Versions are immutable union by id
    expect(firstMerge.versions.map((v) => v.id)).toEqual(['v1', 'v2']);
    expect(firstMerge.versions.find((v) => v.id === 'v1')?.flattened).toBe('v1');

    // Double import of the exact same JSON must produce zero duplicates and identical output
    const secondMerge = mergeImportIdempotent(firstMerge, parseWorkspaceImport(incomingJson));
    expect(secondMerge).toEqual(firstMerge);
    expect(canonicalJsonStringify(secondMerge)).toBe(canonicalJsonStringify(firstMerge));
    expect(secondMerge.projects).toHaveLength(3);
    expect(secondMerge.prompts).toHaveLength(1);
    expect(secondMerge.drafts).toHaveLength(2);
    expect(secondMerge.snippets).toHaveLength(1);
    expect(secondMerge.versions).toHaveLength(2);
  });
});
