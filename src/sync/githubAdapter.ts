import { Octokit } from '@octokit/core';
import {
  type CommitChangesOptions,
  type CommitResult,
  type RemoteHeadInfo,
  type SyncAdapter,
  SyncError
} from './syncTypes';

export interface GitHubAdapterConfig {
  pat: string;
  owner: string;
  repo: string;
  branch?: string;
  graphqlBatchSize?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_BRANCH = 'main';
const DEFAULT_GRAPHQL_BATCH_SIZE = 20;
const GRAPHQL_ENDPOINT = 'https://api.github.com/graphql';

function utf8ToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return globalThis.btoa(binary);
}

function base64ToUtf8(input: string): string {
  const clean = input.replace(/\s+/g, '');
  const binary = globalThis.atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function getHttpStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function extractExpirationHeader(headers: Record<string, unknown> | Headers | undefined): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get('github-authentication-token-expiration');
  }
  const raw = (headers as Record<string, unknown>)['github-authentication-token-expiration'];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

export class GitHubAdapter implements SyncAdapter {
  private readonly octokit: Octokit;
  private readonly pat: string;
  private readonly owner: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly graphqlBatchSize: number;
  private readonly fetchImpl: typeof fetch;
  private lastKnownBlobShas: Record<string, string> = {};
  private lastTokenExpiresAt: string | null = null;

  constructor(config: GitHubAdapterConfig) {
    this.pat = config.pat;
    this.owner = config.owner;
    this.repo = config.repo;
    this.branch = config.branch?.trim() || DEFAULT_BRANCH;
    this.graphqlBatchSize = Math.max(1, Math.min(20, config.graphqlBatchSize ?? DEFAULT_GRAPHQL_BATCH_SIZE));
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.octokit = new Octokit({
      auth: this.pat,
      request: {
        fetch: this.fetchImpl
      }
    });
  }

  get tokenExpiresAt(): string | null {
    return this.lastTokenExpiresAt;
  }

  private captureExpiration(headers: Record<string, unknown> | Headers | undefined): string | null {
    const exp = extractExpirationHeader(headers);
    if (exp !== null) {
      this.lastTokenExpiresAt = exp;
    }
    return this.lastTokenExpiresAt;
  }

  async getRemoteHead(): Promise<RemoteHeadInfo> {
    try {
      const refRes = await this.octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
        owner: this.owner,
        repo: this.repo,
        ref: `heads/${this.branch}`
      });
      const tokenExpiresAt = this.captureExpiration(refRes.headers);
      const commitSha = refRes.data.object.sha;

      const commitRes = await this.octokit.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', {
        owner: this.owner,
        repo: this.repo,
        commit_sha: commitSha
      });
      this.captureExpiration(commitRes.headers);

      return {
        commitSha,
        treeSha: commitRes.data.tree.sha,
        isEmpty: false,
        tokenExpiresAt: this.lastTokenExpiresAt ?? tokenExpiresAt
      };
    } catch (err) {
      const status = getHttpStatus(err);
      if (status === 401 || status === 403) {
        throw new SyncError('AUTH_ERROR', 'GitHub authentication failed or PAT lacks repository permissions.', {
          status,
          cause: err
        });
      }

      if (status === 409 || status === 404) {
        // Confirm whether the repo is genuinely empty vs missing a non-default branch name
        try {
          const repoRes = await this.octokit.request('GET /repos/{owner}/{repo}', {
            owner: this.owner,
            repo: this.repo
          });
          const tokenExpiresAt = this.captureExpiration(repoRes.headers);
          if (status === 404) {
            const branchesRes = await this.octokit.request('GET /repos/{owner}/{repo}/branches', {
              owner: this.owner,
              repo: this.repo,
              per_page: 1
            });
            this.captureExpiration(branchesRes.headers);
            if (branchesRes.data.length > 0) {
              throw new SyncError(
                'REPO_NOT_FOUND',
                `仓库非空，但分支 "${this.branch}" 不存在（默认分支为 "${repoRes.data.default_branch}"），请在设置中调整分支名`,
                { status: 404 }
              );
            }
          }
          return {
            commitSha: '',
            treeSha: '',
            isEmpty: true,
            tokenExpiresAt: this.lastTokenExpiresAt ?? tokenExpiresAt
          };
        } catch (repoErr) {
          if (repoErr instanceof SyncError) throw repoErr;
          const repoStatus = getHttpStatus(repoErr);
          if (repoStatus === 401 || repoStatus === 403) {
            throw new SyncError('AUTH_ERROR', 'GitHub authentication failed or PAT lacks repository permissions.', {
              status: repoStatus,
              cause: repoErr
            });
          }
          if (repoStatus === 404) {
            throw new SyncError(
              'REPO_NOT_FOUND',
              `GitHub repository ${this.owner}/${this.repo} was not found or is inaccessible.`,
              { status: 404, cause: repoErr }
            );
          }
          throw new SyncError('NETWORK_ERROR', 'Failed to verify GitHub repository status.', {
            status: repoStatus,
            cause: repoErr
          });
        }
      }

      throw new SyncError('NETWORK_ERROR', 'Failed to read remote Git HEAD from GitHub.', {
        status,
        cause: err
      });
    }
  }

  async getRemoteTree(treeSha: string): Promise<Record<string, string>> {
    try {
      const res = await this.octokit.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
        owner: this.owner,
        repo: this.repo,
        tree_sha: treeSha,
        recursive: '1'
      });
      this.captureExpiration(res.headers);

      const treeMap: Record<string, string> = {};
      for (const entry of res.data.tree) {
        if (entry.type === 'blob' && entry.path && entry.sha) {
          treeMap[entry.path] = entry.sha;
        }
      }
      this.lastKnownBlobShas = treeMap;
      return treeMap;
    } catch (err) {
      const status = getHttpStatus(err);
      if (status === 401 || status === 403) {
        throw new SyncError('AUTH_ERROR', 'GitHub authentication failed while listing remote tree.', {
          status,
          cause: err
        });
      }
      throw new SyncError('NETWORK_ERROR', 'Failed to fetch remote Git tree from GitHub.', {
        status,
        cause: err
      });
    }
  }

  async fetchBlobs(paths: string[], commitSha: string): Promise<Record<string, string>> {
    const uniquePaths = Array.from(new Set(paths));
    if (uniquePaths.length === 0) {
      return {};
    }

    const result: Record<string, string> = {};
    const fallbackPaths: string[] = [];

    // Fetch in chunked GraphQL batches (max 20 aliased objects per query)
    for (let offset = 0; offset < uniquePaths.length; offset += this.graphqlBatchSize) {
      const batch = uniquePaths.slice(offset, offset + this.graphqlBatchSize);
      const batchResult = await this.fetchBlobBatchGraphQL(batch, commitSha);
      for (const path of batch) {
        const text = batchResult[path];
        if (text !== undefined) {
          result[path] = text;
        } else {
          fallbackPaths.push(path);
        }
      }
    }

    // REST fallback for any paths that GraphQL returned null/partial errors on
    for (const path of fallbackPaths) {
      result[path] = await this.fetchSingleBlobRest(path, commitSha);
    }

    return result;
  }

  private async fetchBlobBatchGraphQL(paths: string[], commitSha: string): Promise<Record<string, string>> {
    const varDecls = paths.map((_, idx) => `$e${idx}: String!`).join(', ');
    const aliasFields = paths
      .map((_, idx) => `b${idx}: object(expression: $e${idx}) { ... on Blob { oid text isBinary } }`)
      .join('\n');

    const query = `query($owner: String!, $repo: String!, ${varDecls}) {
  repository(owner: $owner, name: $repo) {
    ${aliasFields}
  }
}`;

    const variables: Record<string, string> = {
      owner: this.owner,
      repo: this.repo
    };
    for (let i = 0; i < paths.length; i++) {
      variables[`e${i}`] = `${commitSha}:${paths[i]!}`;
    }

    try {
      const res = await this.fetchImpl(GRAPHQL_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `bearer ${this.pat}`,
          'Content-Type': 'application/json',
          Accept: 'application/vnd.github+json'
        },
        body: JSON.stringify({ query, variables })
      });

      this.captureExpiration(res.headers);

      if (res.status === 401 || res.status === 403) {
        throw new SyncError('AUTH_ERROR', 'GitHub GraphQL authentication failed.', { status: res.status });
      }
      if (!res.ok) {
        return {};
      }

      const json = (await res.json()) as {
        data?: {
          repository?: Record<string, { oid?: string; text?: string | null; isBinary?: boolean } | null> | null;
        };
        errors?: unknown[];
      };

      const repoData = json.data?.repository;
      if (!repoData) {
        return {};
      }

      const fetched: Record<string, string> = {};
      for (let i = 0; i < paths.length; i++) {
        const path = paths[i]!;
        const blob = repoData[`b${i}`];
        if (blob && typeof blob.text === 'string' && !blob.isBinary) {
          fetched[path] = blob.text;
        }
      }
      return fetched;
    } catch (err) {
      if (err instanceof SyncError) {
        throw err;
      }
      // Let caller fall back to REST per-blob retrieval
      return {};
    }
  }

  private async fetchSingleBlobRest(path: string, commitSha: string): Promise<string> {
    const knownSha = this.lastKnownBlobShas[path];
    if (knownSha) {
      try {
        const blobRes = await this.octokit.request('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', {
          owner: this.owner,
          repo: this.repo,
          file_sha: knownSha
        });
        this.captureExpiration(blobRes.headers);
        if (blobRes.data.encoding === 'base64') {
          return base64ToUtf8(blobRes.data.content);
        }
        return blobRes.data.content;
      } catch (err) {
        const status = getHttpStatus(err);
        if (status === 401 || status === 403) {
          throw new SyncError('AUTH_ERROR', 'GitHub authentication failed during REST blob fallback.', {
            status,
            cause: err
          });
        }
        // Fall through to Contents API fallback
      }
    }

    try {
      const contentRes = await this.octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
        owner: this.owner,
        repo: this.repo,
        path,
        ref: commitSha
      });
      this.captureExpiration(contentRes.headers);

      const data = contentRes.data;
      if (Array.isArray(data) || data.type !== 'file') {
        throw new SyncError('INVALID_REMOTE_DATA', `Expected file blob at ${path}`);
      }
      if (typeof data.content === 'string' && data.content.length > 0) {
        return data.encoding === 'base64' ? base64ToUtf8(data.content) : data.content;
      }
      if (data.sha) {
        const blobRes = await this.octokit.request('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', {
          owner: this.owner,
          repo: this.repo,
          file_sha: data.sha
        });
        this.captureExpiration(blobRes.headers);
        return blobRes.data.encoding === 'base64' ? base64ToUtf8(blobRes.data.content) : blobRes.data.content;
      }
      return '';
    } catch (err) {
      if (err instanceof SyncError) throw err;
      const status = getHttpStatus(err);
      if (status === 401 || status === 403) {
        throw new SyncError('AUTH_ERROR', 'GitHub authentication failed while fetching file content.', {
          status,
          cause: err
        });
      }
      throw new SyncError('NETWORK_ERROR', `Failed to fetch remote blob for ${path}`, {
        status,
        cause: err
      });
    }
  }

  async initializeEmptyRepo(manifestContent: string): Promise<CommitResult> {
    try {
      const initRes = await this.octokit.request('PUT /repos/{owner}/{repo}/contents/{path}', {
        owner: this.owner,
        repo: this.repo,
        path: 'manifest.json',
        message: 'chore(promptloom): initialize workspace manifest',
        content: utf8ToBase64(manifestContent),
        branch: this.branch
      });
      this.captureExpiration(initRes.headers);

      const commitSha = initRes.data.commit.sha;
      if (!commitSha) {
        throw new SyncError('INVALID_REMOTE_DATA', 'GitHub did not return commit SHA after manifest initialization.');
      }

      let treeSha = initRes.data.commit.tree?.sha;
      if (!treeSha) {
        const commitRes = await this.octokit.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', {
          owner: this.owner,
          repo: this.repo,
          commit_sha: commitSha
        });
        this.captureExpiration(commitRes.headers);
        treeSha = commitRes.data.tree.sha;
      }

      return { commitSha, treeSha };
    } catch (err) {
      if (err instanceof SyncError) throw err;
      const status = getHttpStatus(err);
      if (status === 422 || status === 409) {
        throw new SyncError('CONFLICT_422', 'Repository was concurrently initialized by another client.', {
          status,
          cause: err
        });
      }
      if (status === 401 || status === 403) {
        throw new SyncError('AUTH_ERROR', 'GitHub authentication failed while initializing repository.', {
          status,
          cause: err
        });
      }
      throw new SyncError('NETWORK_ERROR', 'Failed to initialize empty GitHub repository.', {
        status,
        cause: err
      });
    }
  }

  async commitChanges(opts: CommitChangesOptions): Promise<CommitResult> {
    const treeEntries: Array<
      | { path: string; mode: '100644'; type: 'blob'; content: string }
      | { path: string; mode: '100644'; type: 'blob'; sha: null }
    > = [];

    for (const [path, content] of Object.entries(opts.upserts)) {
      treeEntries.push({
        path,
        mode: '100644',
        type: 'blob',
        content
      });
    }

    for (const path of opts.deletes) {
      treeEntries.push({
        path,
        mode: '100644',
        type: 'blob',
        sha: null
      });
    }

    try {
      const treeRes = await this.octokit.request('POST /repos/{owner}/{repo}/git/trees', {
        owner: this.owner,
        repo: this.repo,
        base_tree: opts.baseTreeSha,
        tree: treeEntries
      });
      this.captureExpiration(treeRes.headers);

      const newTreeSha = treeRes.data.sha;

      const commitRes = await this.octokit.request('POST /repos/{owner}/{repo}/git/commits', {
        owner: this.owner,
        repo: this.repo,
        message: opts.message,
        tree: newTreeSha,
        parents: [opts.parentCommitSha]
      });
      this.captureExpiration(commitRes.headers);

      const newCommitSha = commitRes.data.sha;

      await this.octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', {
        owner: this.owner,
        repo: this.repo,
        ref: `heads/${this.branch}`,
        sha: newCommitSha,
        force: false
      });

      return {
        commitSha: newCommitSha,
        treeSha: newTreeSha
      };
    } catch (err) {
      if (err instanceof SyncError) throw err;
      const status = getHttpStatus(err);
      if (status === 422) {
        throw new SyncError(
          'CONFLICT_422',
          'Remote branch moved ahead (HTTP 422 non-fast-forward). Retrying with latest remote state.',
          { status: 422, cause: err }
        );
      }
      if (status === 401 || status === 403) {
        throw new SyncError('AUTH_ERROR', 'GitHub authentication failed while committing changes.', {
          status,
          cause: err
        });
      }
      throw new SyncError('NETWORK_ERROR', 'Failed to commit sync changes to GitHub.', {
        status,
        cause: err
      });
    }
  }
}
