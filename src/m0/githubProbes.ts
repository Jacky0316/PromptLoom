import { Octokit } from '@octokit/core';
import { canonicalJsonStringify, computeGitBlobSha } from '../core/gitBlobSha';

export interface ProbeResult {
  id: string;
  title: string;
  status: 'pass' | 'fail' | 'warn';
  durationMs: number;
  summary: string;
  details: Record<string, unknown>;
}

export async function runBrowserCorsProbe(): Promise<ProbeResult> {
  const start = performance.now();
  try {
    const res = await fetch('https://api.github.com/repos/octocat/Hello-World', {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json'
      }
    });
    const exposed: Record<string, string | null> = {
      'x-ratelimit-limit': res.headers.get('x-ratelimit-limit'),
      'x-ratelimit-remaining': res.headers.get('x-ratelimit-remaining'),
      etag: res.headers.get('etag'),
      'x-github-media-type': res.headers.get('x-github-media-type'),
      'github-authentication-token-expiration': res.headers.get('github-authentication-token-expiration')
    };
    const allReadableHeaders: string[] = [];
    res.headers.forEach((_v, k) => allReadableHeaders.push(k));

    const body = (await res.json()) as { full_name?: string; default_branch?: string };
    const durationMs = Math.round(performance.now() - start);
    return {
      id: 'cors-unauth',
      title: 'M0-1 浏览器直连 api.github.com CORS 实测（公开端点）',
      status: res.ok ? 'pass' : 'warn',
      durationMs,
      summary: `HTTP ${res.status} · 浏览器直接读取 ${body.full_name ?? 'unknown'} 成功，可读响应头 ${allReadableHeaders.length} 个`,
      details: {
        httpStatus: res.status,
        repo: body.full_name,
        defaultBranch: body.default_branch,
        readableHeaders: allReadableHeaders,
        checkedHeaders: exposed
      }
    };
  } catch (err) {
    return {
      id: 'cors-unauth',
      title: 'M0-1 浏览器直连 api.github.com CORS 实测（公开端点）',
      status: 'fail',
      durationMs: Math.round(performance.now() - start),
      summary: `请求失败：${err instanceof Error ? err.message : String(err)}`,
      details: { error: String(err) }
    };
  }
}

export async function runBrowserShaProbe(): Promise<ProbeResult> {
  const start = performance.now();
  try {
    const samples = [
      { label: 'Empty', content: '', gitExpected: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' },
      { label: '中文+Dify', content: '你是售前顾问，{{@brand_tone}}\n{{#sys.query#}}\n' },
      { label: 'Emoji ZWJ', content: '🚀 多字节测试：👨‍👩‍👧‍👦 👩🏻‍💻\n' },
      { label: 'Canonical JSON', content: canonicalJsonStringify({ z: '中文', a: 1, arr: ['🚀', true] }) }
    ];

    const outputs = await Promise.all(
      samples.map(async (s) => {
        const sha = await computeGitBlobSha(s.content);
        const matchesEmpty = s.gitExpected ? sha === s.gitExpected : true;
        return { label: s.label, byteLength: new TextEncoder().encode(s.content).byteLength, sha, ok: matchesEmpty };
      })
    );

    const allOk = outputs.every((o) => o.ok && /^[0-9a-f]{40}$/.test(o.sha));
    return {
      id: 'browser-sha',
      title: 'M0-2 浏览器 WebCrypto Git Blob SHA-1 实测',
      status: allOk ? 'pass' : 'fail',
      durationMs: Math.round(performance.now() - start),
      summary: allOk
        ? `全部 ${outputs.length} 组用例计算成功，空文件 SHA 与 Git 标准 e69de29... 逐字节一致`
        : '存在哈希校验不匹配',
      details: { outputs }
    };
  } catch (err) {
    return {
      id: 'browser-sha',
      title: 'M0-2 浏览器 WebCrypto Git Blob SHA-1 实测',
      status: 'fail',
      durationMs: Math.round(performance.now() - start),
      summary: `WebCrypto 执行异常：${String(err)}`,
      details: { error: String(err) }
    };
  }
}

/**
 * Authenticated live GitHub probe suite (uses in-memory PAT only, NEVER stored).
 * Tests:
 *  - M0-1 auth: github-authentication-token-expiration header visibility in browser JS
 *  - M0-3: Empty repo init via Contents API + Git Data API atomic commit + PATCH ref force=false 422 check
 *  - M0-4: GraphQL batch blob fetch (10 vs 25 vs 50 aliases) latency & rateLimit.cost
 */
export async function runAuthenticatedGithubProbes(opts: {
  pat: string;
  owner: string;
  repo: string;
  branch?: string;
}): Promise<ProbeResult[]> {
  const branch = opts.branch || 'main';
  const octokit = new Octokit({ auth: opts.pat });
  const results: ProbeResult[] = [];

  // Probe C1: Auth & expiration header exposure
  const t1 = performance.now();
  try {
    const res = await octokit.request('GET /repos/{owner}/{repo}', {
      owner: opts.owner,
      repo: opts.repo
    });
    const expHeader = res.headers['github-authentication-token-expiration'] ?? null;
    results.push({
      id: 'auth-header',
      title: 'M0-1 鉴权头与 PAT 到期响应头浏览器可见性',
      status: 'pass',
      durationMs: Math.round(performance.now() - t1),
      summary: expHeader
        ? `成功读取到期响应头：${String(expHeader)}`
        : '接口鉴权成功，但浏览器未读到 github-authentication-token-expiration（可能是无过期 PAT 或 CORS 未暴露）',
      details: {
        httpStatus: res.status,
        private: res.data.private,
        expirationHeader: expHeader,
        visibleHeaders: Object.keys(res.headers)
      }
    });
  } catch (err) {
    results.push({
      id: 'auth-header',
      title: 'M0-1 鉴权头与 PAT 到期响应头浏览器可见性',
      status: 'fail',
      durationMs: Math.round(performance.now() - t1),
      summary: `鉴权探测失败：${err instanceof Error ? err.message : String(err)}`,
      details: { error: String(err) }
    });
    return results;
  }

  // Probe C2 & C3: Empty repo init + Git Data API atomic commit + 422 optimistic concurrency
  const t2 = performance.now();
  try {
    let headCommitSha = '';
    let wasEmpty = false;
    try {
      const refRes = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
        owner: opts.owner,
        repo: opts.repo,
        ref: `heads/${branch}`
      });
      headCommitSha = refRes.data.object.sha;
    } catch (e: unknown) {
      const status = (e as { status?: number })?.status;
      if (status === 409 || status === 404) {
        wasEmpty = true;
        const manifestText = canonicalJsonStringify({ schemaVersion: 1, createdBy: 'promptloom-m0-probe' });
        const initRes = await octokit.request('PUT /repos/{owner}/{repo}/contents/{path}', {
          owner: opts.owner,
          repo: opts.repo,
          path: 'manifest.json',
          message: 'chore(m0): initialize workspace manifest',
          content: btoa(unescape(encodeURIComponent(manifestText))),
          branch
        });
        headCommitSha = initRes.data.commit.sha ?? '';
      } else {
        throw e;
      }
    }

    const probeContent = canonicalJsonStringify({
      m0Probe: true,
      timestamp: new Date().toISOString(),
      zh: '中文与表情 🚀 测试'
    });
    const localSha = await computeGitBlobSha(probeContent);

    const commitInfo = await octokit.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', {
      owner: opts.owner,
      repo: opts.repo,
      commit_sha: headCommitSha
    });

    const treeRes = await octokit.request('POST /repos/{owner}/{repo}/git/trees', {
      owner: opts.owner,
      repo: opts.repo,
      base_tree: commitInfo.data.tree.sha,
      tree: [{ path: '.m0-probe.json', mode: '100644', type: 'blob', content: probeContent }]
    });

    const uploadedBlobSha = treeRes.data.tree.find((t) => t.path === '.m0-probe.json')?.sha ?? '';
    const newCommit = await octokit.request('POST /repos/{owner}/{repo}/git/commits', {
      owner: opts.owner,
      repo: opts.repo,
      message: 'test(m0): atomic tree commit probe',
      tree: treeRes.data.sha,
      parents: [headCommitSha]
    });

    await octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
      owner: opts.owner,
      repo: opts.repo,
      ref: `heads/${branch}`,
      sha: newCommit.data.sha,
      force: false
    });

    // Trigger intentional 422 by creating a second commit pointing to stale parent and PATCHing force=false
    const staleCommit = await octokit.request('POST /repos/{owner}/{repo}/git/commits', {
      owner: opts.owner,
      repo: opts.repo,
      message: 'test(m0): intentional stale parent commit for 422 probe',
      tree: treeRes.data.sha,
      parents: [headCommitSha]
    });

    let got422 = false;
    let conflictStatus: number | undefined;
    try {
      await octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
        owner: opts.owner,
        repo: opts.repo,
        ref: `heads/${branch}`,
        sha: staleCommit.data.sha,
        force: false
      });
    } catch (e: unknown) {
      conflictStatus = (e as { status?: number })?.status;
      got422 = conflictStatus === 422;
    }

    results.push({
      id: 'git-data-422',
      title: 'M0-3 空仓库初始化 + 原子提交 + 远端 Blob SHA 一致 + 422 并发拦截',
      status: localSha === uploadedBlobSha && got422 ? 'pass' : 'warn',
      durationMs: Math.round(performance.now() - t2),
      summary: `空库初始化=${wasEmpty ? '已触发' : '非空库'} · 本地/GitHub SHA 一致=${localSha === uploadedBlobSha} · force=false 并发返回 HTTP ${conflictStatus ?? '未触发'}`,
      details: {
        wasEmpty,
        localSha,
        uploadedBlobSha,
        shaMatch: localSha === uploadedBlobSha,
        conflictStatus,
        got422
      }
    });
  } catch (err) {
    results.push({
      id: 'git-data-422',
      title: 'M0-3 空仓库初始化 + 原子提交 + 422 并发拦截',
      status: 'fail',
      durationMs: Math.round(performance.now() - t2),
      summary: `Git Data API 实测失败：${err instanceof Error ? err.message : String(err)}`,
      details: { error: String(err) }
    });
  }

  // Probe C4: GraphQL batch aliased blob fetch benchmark (10 vs 25 vs 50)
  const t3 = performance.now();
  try {
    const batchMetrics: Array<{ aliases: number; ms: number; cost?: number; remaining?: number; ok: boolean }> = [];
    for (const count of [10, 25, 50]) {
      const bStart = performance.now();
      const fields = Array.from(
        { length: count },
        (_, i) => `b${i}: object(expression: "${branch}:.m0-probe.json") { ... on Blob { oid byteSize text } }`
      ).join('\n');
      const query = `query($owner: String!, $repo: String!) {
        rateLimit { cost remaining }
        repository(owner: $owner, name: $repo) { ${fields} }
      }`;
      const gRes = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: `bearer ${opts.pat}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ query, variables: { owner: opts.owner, repo: opts.repo } })
      });
      const json = (await gRes.json()) as {
        data?: { rateLimit?: { cost: number; remaining: number } };
        errors?: unknown[];
      };
      batchMetrics.push({
        aliases: count,
        ms: Math.round(performance.now() - bStart),
        cost: json.data?.rateLimit?.cost,
        remaining: json.data?.rateLimit?.remaining,
        ok: gRes.ok && !json.errors?.length
      });
    }
    results.push({
      id: 'graphql-batch',
      title: 'M0-4 GraphQL 批量拉取 Blob 压测（10 / 25 / 50 别名）',
      status: batchMetrics.every((m) => m.ok) ? 'pass' : 'warn',
      durationMs: Math.round(performance.now() - t3),
      summary: batchMetrics.map((m) => `${m.aliases}个:${m.ms}ms(cost=${m.cost ?? '?'})`).join(' · '),
      details: { batchMetrics }
    });
  } catch (err) {
    results.push({
      id: 'graphql-batch',
      title: 'M0-4 GraphQL 批量拉取 Blob 压测',
      status: 'fail',
      durationMs: Math.round(performance.now() - t3),
      summary: `GraphQL 请求失败：${err instanceof Error ? err.message : String(err)}`,
      details: { error: String(err) }
    });
  }

  return results;
}
