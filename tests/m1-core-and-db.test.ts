import { describe, expect, it } from 'vitest';
import {
  createSingleTextBody,
  getPrimaryText,
  PromptSchema,
  type Snippet,
  updatePrimaryText
} from '../src/core/schema';
import {
  buildSnippetMap,
  estimateTokens,
  expandTemplate,
  extractVariablesFromTemplate,
  renderWithExamples
} from '../src/core/tokens';
import { generateUuidV7 } from '../src/core/uuidv7';

function makeSnippet(key: string, content: string): Snippet {
  const now = new Date().toISOString();
  return {
    id: generateUuidV7(),
    projectId: 'proj_1',
    key,
    description: '',
    content,
    variables: [],
    schemaVersion: 1,
    createdAt: now,
    updatedAt: now,
    rev: 1,
    deletedAt: null
  };
}

describe('M1 Core: UUIDv7 & Schema helpers', () => {
  it('generates valid, monotonically sortable UUIDv7 strings', () => {
    const ids = Array.from({ length: 20 }, () => generateUuidV7());
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    const sorted = [...ids].sort();
    expect(ids).toEqual(sorted);
  });

  it('maintains PromptBody segments[] abstraction for single-text editing', () => {
    const body = createSingleTextBody('hello {{name}}');
    expect(body.format).toBe('single');
    expect(getPrimaryText(body)).toBe('hello {{name}}');
    const updated = updatePrimaryText(body, 'updated');
    expect(getPrimaryText(updated)).toBe('updated');
    expect(updated.segments).toHaveLength(1);
  });

  it('validates PromptSchema with Zod defaults', () => {
    const now = new Date().toISOString();
    const parsed = PromptSchema.parse({
      id: generateUuidV7(),
      projectId: 'proj_1',
      name: '测试提示词',
      createdAt: now,
      updatedAt: now
    });
    expect(parsed.nextVersionNo).toBe(1);
    expect(parsed.deletedAt).toBeNull();
    expect(parsed.variables).toEqual({});
  });
});

describe('M1 Core: Variable extraction, nested expansion & Token estimation', () => {
  it('extracts variables from prompt and nested snippets while ignoring Dify {{#...#}} refs', () => {
    const snippets = buildSnippetMap([
      makeSnippet('tone', '语气要求：面向 {{audience}} 保持专业\n{{@footer}}'),
      makeSnippet('footer', '联系 {{support_email}}')
    ]);
    const text = '产品：{{product_line}}\n{{@tone}}\n知识库：{{#context#}}\n提问：{{#sys.query#}}';

    const { activeVars, difyRefs } = extractVariablesFromTemplate(text, snippets);
    expect(activeVars.map((v) => v.name)).toEqual(['product_line', 'audience', 'support_email']);
    expect(activeVars[1]?.fromSnippets).toEqual(['tone']);
    expect(activeVars[2]?.fromSnippets).toEqual(['footer']);
    expect(difyRefs).toEqual(['context', 'sys.query']);
  });

  it('expands 5 nested layers and blocks 6th layer & cycles', () => {
    const chain = buildSnippetMap([
      makeSnippet('s1', '1:{{@s2}}'),
      makeSnippet('s2', '2:{{@s3}}'),
      makeSnippet('s3', '3:{{@s4}}'),
      makeSnippet('s4', '4:{{@s5}}'),
      makeSnippet('s5', '5:end'),
      makeSnippet('s6', '6:{{@s1}}')
    ]);
    const ok5 = expandTemplate('{{@s1}}', chain, 5);
    expect(ok5.errors).toHaveLength(0);
    expect(ok5.flattened).toBe('1:2:3:4:5:end');

    const tooDeep = expandTemplate('{{@s6}}', chain, 5);
    expect(tooDeep.errors.some((e) => e.type === 'depth')).toBe(true);

    const cyclic = buildSnippetMap([
      makeSnippet('a', 'A->{{@b}}'),
      makeSnippet('b', 'B->{{@a}}')
    ]);
    const cycRes = expandTemplate('{{@a}}', cyclic, 5);
    expect(cycRes.errors.some((e) => e.type === 'cycle' && e.path === 'a → b → a')).toBe(true);
  });

  it('substitutes variable examples and estimates tokens accurately', () => {
    const now = new Date().toISOString();
    const parts = renderWithExamples('你好 {{name}}，问题：{{#sys.query#}}', {
      name: { label: '姓名', source: '', example: '张经理', updatedAt: now }
    });
    expect(parts.map((p) => p.text).join('')).toBe('你好 张经理，问题：{{#sys.query#}}');
    expect(estimateTokens('你是星云 SaaS 售前顾问')).toBeGreaterThan(5);
    expect(estimateTokens('')).toBe(0);
  });
});
