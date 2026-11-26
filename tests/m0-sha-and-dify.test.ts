import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { canonicalJsonStringify, computeGitBlobSha } from '../src/core/gitBlobSha';
import { tokenizePromptTemplate, validateDifyVarName } from '../src/core/difyRules';

function gitHashObject(input: string): string {
  return execFileSync('git', ['hash-object', '--stdin'], {
    input: Buffer.from(input, 'utf8'),
    encoding: 'utf8'
  }).trim();
}

describe('M0 Verification #2: WebCrypto Git Blob SHA-1 vs real git hash-object', () => {
  const cases: Array<[string, string]> = [
    ['empty string', ''],
    ['plain ASCII', 'hello promptloom\n'],
    ['Chinese & punctuation', '你是星云 SaaS 的资深售前顾问，请严格按规范作答！\n'],
    ['4-byte Emoji & ZWJ', '🚀 测试多字节字符：👨‍👩‍👧‍👦 👩🏻‍💻 ✅ ⚠️\n'],
    ['Dify & Snippet template', '{{@brand_tone}}\n用户={{user_tier}}\n{{#sys.query#}}\n{{#context#}}\n'],
    ['CRLF preserved as exact bytes', 'line1\r\nline2\r\n'],
    ['20,000+ Chinese chars prompt', '这是一段用于测试大体积提示词哈希一致性的长文本。'.repeat(1000) + '\n'],
    [
      'Canonical JSON object',
      canonicalJsonStringify({
        zKey: '最后',
        aKey: 1,
        nested: { b: '🚀', a: ['中文', true, null] }
      })
    ]
  ];

  for (const [label, content] of cases) {
    it(`matches git hash-object byte-for-byte: ${label}`, async () => {
      const webCryptoSha = await computeGitBlobSha(content);
      const gitSha = gitHashObject(content);
      expect(webCryptoSha).toBe(gitSha);
      expect(webCryptoSha).toMatch(/^[0-9a-f]{40}$/);
    });
  }

  it('canonicalJsonStringify produces identical SHA regardless of key insertion order', async () => {
    const a = canonicalJsonStringify({ b: 2, a: { y: '值', x: 1 } });
    const b = canonicalJsonStringify({ a: { x: 1, y: '值' }, b: 2 });
    expect(a).toBe(b);
    expect(await computeGitBlobSha(a)).toBe(await computeGitBlobSha(b));
  });
});

describe('M0 Verification #6: Dify variable naming & workflow {{#...#}} rules', () => {
  it('tokenizes {{var}}, {{@snippet}}, and Dify {{#...#}} cleanly without false positives', () => {
    const sample =
      '客户：{{user_tier}}，非法变量：{{客户-名称}}，片段：{{@brand_tone}}，系统：{{#sys.query#}}，知识库：{{#context#}}，节点：{{#1711528914102.output.text#}}';
    const tokens = tokenizePromptTemplate(sample);

    const vars = tokens.filter((t) => t.type === 'var');
    const snippets = tokens.filter((t) => t.type === 'snippet');
    const dify = tokens.filter((t) => t.type === 'dify');

    expect(vars.map((v) => v.name)).toEqual(['user_tier', '客户-名称']);
    expect(vars[0]?.validDify).toBe(true);
    expect(vars[1]?.validDify).toBe(false);

    expect(snippets.map((s) => s.key)).toEqual(['brand_tone']);
    expect(dify.map((d) => d.selector)).toEqual(['sys.query', 'context', '1711528914102.output.text']);
    expect(dify.every((d) => d.validWorkflowRef)).toBe(true);
  });

  it('enforces Dify custom variable naming constraints', () => {
    expect(validateDifyVarName('product_line').valid).toBe(true);
    expect(validateDifyVarName('_internal_2').valid).toBe(true);
    expect(validateDifyVarName('1invalid').valid).toBe(false);
    expect(validateDifyVarName('user-tier').valid).toBe(false);
    expect(validateDifyVarName('客户等级').valid).toBe(false);
    expect(validateDifyVarName('a'.repeat(49)).valid).toBe(false);
  });
});
