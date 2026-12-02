/**
 * Server-side GitHub repository connection, creation, and atomic multi-file sync.
 *
 * Authentication (strictly server-side; tokens never reach the browser):
 *   1. `GITHUB_TOKEN` or `GH_TOKEN` in process env or `.env` / `.env.local`
 *   2. Local `gh auth token` CLI fallback (disabled on Cloud Run `K_SERVICE`)
 *
 * Uses GitHub's REST + Git Data APIs directly via `fetch` so it works cleanly
 * across macOS, Linux, Docker, and Vitest (mockable `fetch`), handles both
 * brand-new empty repositories and existing repositories (preserving unrelated
 * files such as `LICENSE` via `base_tree`), and creates repositories on demand.
 */
import { execFileSync } from 'node:child_process';
import { readEnvVarFromFiles } from './apiKey.ts';

const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const MAX_FILES = 150;
const MAX_TOTAL_CONTENT_BYTES = 14 * 1024 * 1024;
const BLOB_CONCURRENCY = 6;

export class GithubSyncError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GithubSyncError';
  }
}

export interface GithubSyncFile {
  path: string;
  content: string;
}

export interface GithubStatusResult {
  authenticated: boolean;
  login?: string;
  name?: string;
  method: 'env' | 'gh-cli' | 'none';
  canCreateRepo: boolean;
  message?: string;
}

export interface GithubRepoCheckResult {
  exists: boolean;
  owner: string;
  name: string;
  fullName: string;
  url: string;
  private?: boolean;
  defaultBranch?: string;
  description?: string;
  isEmpty?: boolean;
}

export interface GithubSyncRequest {
  repo: string;
  createIfMissing?: boolean;
  visibility?: 'private' | 'public';
  description?: string;
  branch?: string;
  commitMessage?: string;
  files: GithubSyncFile[];
}

export interface GithubSyncResult {
  ok: true;
  created: boolean;
  repo: string;
  url: string;
  branch: string;
  visibility: 'private' | 'public';
  commitSha: string;
  commitUrl: string;
  filesSynced: number;
}

export interface GithubServiceOptions {
  root?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Optional token resolver override (used in unit tests). */
  getToken?: () => { token: string; method: 'env' | 'gh-cli' | 'none' };
  log?: (message: string) => void;
}

const SLUG_RE = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Parses a GitHub repository input such as:
 *   - "https://github.com/PetricaR/stage-proof"
 *   - "https://github.com/PetricaR/stage-proof.git"
 *   - "github.com/PetricaR/stage-proof"
 *   - "PetricaR/stage-proof"
 *   - "stage-proof" (resolved under `fallbackOwner`)
 */
export function parseGithubRepoRef(raw: string, fallbackOwner?: string): { owner: string; name: string; fullName: string; url: string } {
  let s = raw.trim();
  if (!s) {
    throw new GithubSyncError(400, 'bad-request', 'Provide a GitHub repository name or URL (e.g. "PetricaR/stage-proof" or "my-new-repo").');
  }
  s = s
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/^github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');

  const segments = s.split('/').filter(Boolean);
  let owner: string;
  let name: string;
  if (segments.length === 1) {
    if (!fallbackOwner) {
      throw new GithubSyncError(400, 'bad-request', 'Specify "owner/repo" or sign in with GitHub CLI so the owner can be inferred.');
    }
    owner = fallbackOwner;
    name = segments[0];
  } else if (segments.length >= 2) {
    owner = segments[0];
    name = segments[1];
  } else {
    throw new GithubSyncError(400, 'bad-request', `Could not parse GitHub repository "${raw}".`);
  }

  if (!SLUG_RE.test(owner) || !SLUG_RE.test(name) || owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new GithubSyncError(400, 'bad-request', `Invalid GitHub repository "${owner}/${name}". Use letters, numbers, hyphens, dots, or underscores.`);
  }

  const fullName = `${owner}/${name}`;
  return { owner, name, fullName, url: `https://github.com/${fullName}` };
}

export function validateSyncFiles(rawFiles: unknown): GithubSyncFile[] {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw new GithubSyncError(400, 'bad-request', 'Expected a non-empty "files" array to sync.');
  }
  if (rawFiles.length > MAX_FILES) {
    throw new GithubSyncError(400, 'bad-request', `Too many files to sync in one commit (max ${MAX_FILES}).`);
  }
  let totalBytes = 0;
  const seen = new Set<string>();
  const files: GithubSyncFile[] = [];

  for (const entry of rawFiles) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const rawPath = typeof obj.path === 'string' ? obj.path.trim() : '';
    const content = typeof obj.content === 'string' ? obj.content : '';
    if (!rawPath) throw new GithubSyncError(400, 'bad-request', 'Every file must have a non-empty relative path.');
    if (
      rawPath.startsWith('/') ||
      rawPath.includes('\\') ||
      rawPath.includes('\0') ||
      rawPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..') ||
      rawPath === '.git' ||
      rawPath.startsWith('.git/')
    ) {
      throw new GithubSyncError(400, 'bad-request', `Unsafe file path "${rawPath}". Paths must be clean relative POSIX paths.`);
    }
    if (seen.has(rawPath)) continue;
    seen.add(rawPath);
    totalBytes += Buffer.byteLength(content, 'utf8');
    if (totalBytes > MAX_TOTAL_CONTENT_BYTES) {
      throw new GithubSyncError(413, 'too-large', 'Total file bundle exceeds the 14 MB GitHub sync limit.');
    }
    files.push({ path: rawPath, content });
  }
  if (files.length === 0) {
    throw new GithubSyncError(400, 'bad-request', 'No valid files found to sync.');
  }
  return files;
}

function readGhCliToken(env: NodeJS.ProcessEnv): string {
  if (Boolean(env.K_SERVICE)) return '';
  try {
    return execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
  } catch {
    return '';
  }
}

export class GithubSyncService {
  private readonly root: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly doFetch: typeof fetch;
  private readonly customToken?: () => { token: string; method: 'env' | 'gh-cli' | 'none' };

  constructor(opts: GithubServiceOptions = {}) {
    this.root = opts.root ?? process.cwd();
    this.env = opts.env ?? process.env;
    this.doFetch = opts.fetch ?? fetch;
    this.customToken = opts.getToken;
  }

  private resolveToken(): { token: string; method: 'env' | 'gh-cli' | 'none' } {
    if (this.customToken) return this.customToken();
    const fromEnv =
      this.env.GITHUB_TOKEN?.trim() ||
      this.env.GH_TOKEN?.trim() ||
      readEnvVarFromFiles(this.root, ['GITHUB_TOKEN', 'GH_TOKEN']);
    if (fromEnv) return { token: fromEnv, method: 'env' };
    const fromCli = readGhCliToken(this.env);
    if (fromCli) return { token: fromCli, method: 'gh-cli' };
    return { token: '', method: 'none' };
  }

  private async ghJson<T = any>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
    opts: { allowStatuses?: number[] } = {},
  ): Promise<{ status: number; data: T }> {
    const url = `${GITHUB_API}${path}`;
    let res: Response;
    try {
      res = await this.doFetch(url, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': API_VERSION,
          'User-Agent': 'Voice-Whiteboard-Studio',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e) {
      throw new GithubSyncError(
        502,
        'upstream',
        `Could not reach GitHub API (${e instanceof Error ? e.message : String(e)}).`,
      );
    }

    const rawText = await res.text();
    let data: any = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      // non-JSON
    }

    if (res.ok || opts.allowStatuses?.includes(res.status)) {
      return { status: res.status, data: data as T };
    }

    const detail = String(data?.message ?? rawText).slice(0, 300).replaceAll(token, '[token]');
    if (res.status === 401) {
      throw new GithubSyncError(401, 'github-auth', `GitHub rejected the credentials: ${detail}. Run "gh auth login" or update GITHUB_TOKEN.`);
    }
    if (res.status === 403) {
      throw new GithubSyncError(403, 'github-forbidden', `GitHub refused permission: ${detail}. Ensure your token has the "repo" scope.`);
    }
    if (res.status === 422) {
      const firstErr = Array.isArray(data?.errors) ? data.errors[0]?.message : '';
      throw new GithubSyncError(422, 'github-validation', `GitHub rejected the request: ${firstErr || detail}`);
    }
    throw new GithubSyncError(res.status >= 400 && res.status < 500 ? res.status : 502, 'github-error', `GitHub API error (${res.status}): ${detail}`);
  }

  async status(): Promise<GithubStatusResult> {
    const { token, method } = this.resolveToken();
    if (!token) {
      return {
        authenticated: false,
        method: 'none',
        canCreateRepo: false,
        message: 'Sign in with `gh auth login` on this machine or set GITHUB_TOKEN in studio/.env to create and sync GitHub repositories.',
      };
    }
    try {
      const { data } = await this.ghJson<{ login?: string; name?: string }>(token, 'GET', '/user');
      return {
        authenticated: true,
        login: data?.login,
        ...(data?.name ? { name: data.name } : {}),
        method,
        canCreateRepo: true,
      };
    } catch (e) {
      return {
        authenticated: false,
        method,
        canCreateRepo: false,
        message: e instanceof Error ? e.message : String(e),
      };
    }
  }

  async checkRepo(rawRepo: string): Promise<GithubRepoCheckResult> {
    const { token } = this.resolveToken();
    if (!token) {
      throw new GithubSyncError(503, 'github-unauthenticated', 'GitHub is not authenticated on this studio server. Run `gh auth login` or set GITHUB_TOKEN.');
    }
    const { data: user } = await this.ghJson<{ login?: string }>(token, 'GET', '/user');
    const parsed = parseGithubRepoRef(rawRepo, user?.login);
    const res = await this.ghJson<any>(
      token,
      'GET',
      `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.name)}`,
      undefined,
      { allowStatuses: [404] },
    );
    if (res.status === 404) {
      return {
        exists: false,
        owner: parsed.owner,
        name: parsed.name,
        fullName: parsed.fullName,
        url: parsed.url,
      };
    }
    const d = res.data;
    return {
      exists: true,
      owner: d?.owner?.login ?? parsed.owner,
      name: d?.name ?? parsed.name,
      fullName: d?.full_name ?? parsed.fullName,
      url: d?.html_url ?? parsed.url,
      private: Boolean(d?.private),
      defaultBranch: typeof d?.default_branch === 'string' ? d.default_branch : 'main',
      description: typeof d?.description === 'string' ? d.description : '',
      isEmpty: d?.size === 0,
    };
  }

  /**
   * Creates the GitHub repository (if missing and `createIfMissing !== false`)
   * and syncs all provided files in an atomic Git commit, preserving existing
   * files outside the synced paths (e.g. `LICENSE` or custom user code).
   */
  async syncProject(req: GithubSyncRequest): Promise<GithubSyncResult> {
    const { token } = this.resolveToken();
    if (!token) {
      throw new GithubSyncError(503, 'github-unauthenticated', 'GitHub is not authenticated on this studio server. Run `gh auth login` or set GITHUB_TOKEN.');
    }

    const files = validateSyncFiles(req.files);
    const { data: user } = await this.ghJson<{ login: string }>(token, 'GET', '/user');
    const login = user?.login ?? '';
    const ref = parseGithubRepoRef(req.repo, login);
    const visibility: 'private' | 'public' = req.visibility === 'public' ? 'public' : 'private';
    const commitMessage = (req.commitMessage?.trim() || 'Sync project specification, architecture, data & docs from Voice Whiteboard Studio').slice(0, 200);
    const description = (req.description?.trim() || 'Built and synced from Voice Whiteboard Studio').slice(0, 320);

    let created = false;
    let repoVisibility: 'private' | 'public' = visibility;
    let defaultBranch = (req.branch?.trim() || 'main').replace(/^refs\/heads\//, '');
    if (!/^[A-Za-z0-9._/-]{1,80}$/.test(defaultBranch) || defaultBranch.includes('..')) {
      throw new GithubSyncError(400, 'bad-request', `Invalid branch name "${defaultBranch}".`);
    }

    // 1. Check if repo exists; create it if missing and allowed
    const existing = await this.ghJson<any>(
      token,
      'GET',
      `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.name)}`,
      undefined,
      { allowStatuses: [404] },
    );

    let htmlUrl = ref.url;
    let fullName = ref.fullName;

    if (existing.status === 404) {
      if (req.createIfMissing === false) {
        throw new GithubSyncError(404, 'repo-not-found', `GitHub repository "${ref.fullName}" does not exist.`);
      }
      const isPersonal = login && ref.owner.toLowerCase() === login.toLowerCase();
      const createPath = isPersonal ? '/user/repos' : `/orgs/${encodeURIComponent(ref.owner)}/repos`;
      const createdRes = await this.ghJson<any>(token, 'POST', createPath, {
        name: ref.name,
        description,
        private: visibility !== 'public',
        auto_init: false,
      });
      created = true;
      fullName = createdRes.data?.full_name ?? ref.fullName;
      htmlUrl = createdRes.data?.html_url ?? ref.url;
      repoVisibility = createdRes.data?.private === false ? 'public' : 'private';
    } else {
      fullName = existing.data?.full_name ?? ref.fullName;
      htmlUrl = existing.data?.html_url ?? ref.url;
      repoVisibility = existing.data?.private === false ? 'public' : 'private';
      if (!req.branch && typeof existing.data?.default_branch === 'string' && existing.data.default_branch) {
        defaultBranch = existing.data.default_branch;
      }
    }

    const [repoOwner, repoName] = fullName.split('/');
    const base = `/repos/${encodeURIComponent(repoOwner)}/${encodeURIComponent(repoName)}`;

    // 2. Inspect target branch ref (detect completely empty repo vs existing branch)
    const refRes = await this.ghJson<any>(
      token,
      'GET',
      `${base}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
      undefined,
      { allowStatuses: [404, 409] },
    );

    let headSha: string | null = null;
    let headTreeSha: string | null = null;
    let branchExists = false;
    let remainingFiles = files;

    if (refRes.status === 200 && refRes.data?.object?.sha) {
      branchExists = true;
      headSha = String(refRes.data.object.sha);
      const commitRes = await this.ghJson<any>(token, 'GET', `${base}/git/commits/${headSha}`);
      headTreeSha = commitRes.data?.tree?.sha ?? null;
    } else if (refRes.status === 409) {
      // Completely empty repository (0 commits): seed initial commit with README.md (or first file) via Contents API
      const seedIdx = Math.max(0, files.findIndex((f) => f.path.toLowerCase() === 'readme.md'));
      const seedFile = files[seedIdx];
      const seedRes = await this.ghJson<any>(
        token,
        'PUT',
        `${base}/contents/${seedFile.path.split('/').map(encodeURIComponent).join('/')}`,
        {
          message: files.length === 1 ? commitMessage : `Initialize ${repoName} with ${seedFile.path}`,
          content: Buffer.from(seedFile.content, 'utf8').toString('base64'),
          branch: defaultBranch,
        },
      );
      headSha = seedRes.data?.commit?.sha ?? null;
      headTreeSha = seedRes.data?.commit?.tree?.sha ?? null;
      if (headSha && !headTreeSha) {
        const commitRes = await this.ghJson<any>(token, 'GET', `${base}/git/commits/${headSha}`);
        headTreeSha = commitRes.data?.tree?.sha ?? null;
      }
      branchExists = true;
      remainingFiles = files.filter((_, i) => i !== seedIdx);
      if (remainingFiles.length === 0 && headSha) {
        return {
          ok: true,
          created,
          repo: fullName,
          url: htmlUrl,
          branch: defaultBranch,
          visibility: repoVisibility,
          commitSha: headSha,
          commitUrl: `${htmlUrl}/commit/${headSha}`,
          filesSynced: files.length,
        };
      }
    } else {
      // Branch does not exist on a non-empty repo -> fork from default branch or seed if empty
      const repoMeta = existing.status === 200 ? existing.data : null;
      const fallbackBranch = typeof repoMeta?.default_branch === 'string' ? repoMeta.default_branch : 'main';
      const fallbackRef = fallbackBranch !== defaultBranch
        ? await this.ghJson<any>(token, 'GET', `${base}/git/ref/heads/${encodeURIComponent(fallbackBranch)}`, undefined, { allowStatuses: [404, 409] })
        : refRes;
      if (fallbackRef.status === 200 && fallbackRef.data?.object?.sha) {
        headSha = String(fallbackRef.data.object.sha);
        const commitRes = await this.ghJson<any>(token, 'GET', `${base}/git/commits/${headSha}`);
        headTreeSha = commitRes.data?.tree?.sha ?? null;
      } else {
        // Brand new repo returned 404 instead of 409 for git/ref -> initialize via Contents API
        const seedIdx = Math.max(0, files.findIndex((f) => f.path.toLowerCase() === 'readme.md'));
        const seedFile = files[seedIdx];
        const seedRes = await this.ghJson<any>(
          token,
          'PUT',
          `${base}/contents/${seedFile.path.split('/').map(encodeURIComponent).join('/')}`,
          {
            message: files.length === 1 ? commitMessage : `Initialize ${repoName} with ${seedFile.path}`,
            content: Buffer.from(seedFile.content, 'utf8').toString('base64'),
            branch: defaultBranch,
          },
        );
        headSha = seedRes.data?.commit?.sha ?? null;
        headTreeSha = seedRes.data?.commit?.tree?.sha ?? null;
        if (headSha && !headTreeSha) {
          const commitRes = await this.ghJson<any>(token, 'GET', `${base}/git/commits/${headSha}`);
          headTreeSha = commitRes.data?.tree?.sha ?? null;
        }
        branchExists = true;
        remainingFiles = files.filter((_, i) => i !== seedIdx);
        if (remainingFiles.length === 0 && headSha) {
          return {
            ok: true,
            created,
            repo: fullName,
            url: htmlUrl,
            branch: defaultBranch,
            visibility: repoVisibility,
            commitSha: headSha,
            commitUrl: `${htmlUrl}/commit/${headSha}`,
            filesSynced: files.length,
          };
        }
      }
    }

    // 3. Create Git blobs in bounded concurrent batches
    const treeEntries: { path: string; mode: '100644' | '100755'; type: 'blob'; sha: string }[] = [];
    for (let i = 0; i < remainingFiles.length; i += BLOB_CONCURRENCY) {
      const batch = remainingFiles.slice(i, i + BLOB_CONCURRENCY);
      const createdBlobs = await Promise.all(
        batch.map(async (file) => {
          const blob = await this.ghJson<{ sha: string }>(token, 'POST', `${base}/git/blobs`, {
            content: Buffer.from(file.content, 'utf8').toString('base64'),
            encoding: 'base64',
          });
          const executable = file.path.endsWith('.sh');
          return {
            path: file.path,
            mode: (executable ? '100755' : '100644') as '100644' | '100755',
            type: 'blob' as const,
            sha: blob.data.sha,
          };
        }),
      );
      treeEntries.push(...createdBlobs);
    }

    // 4. Create Git tree (preserving unrelated existing files via base_tree)
    const treeRes = await this.ghJson<{ sha: string }>(token, 'POST', `${base}/git/trees`, {
      ...(headTreeSha ? { base_tree: headTreeSha } : {}),
      tree: treeEntries,
    });

    // 5. Create atomic commit
    const newCommitRes = await this.ghJson<{ sha: string }>(token, 'POST', `${base}/git/commits`, {
      message: commitMessage,
      tree: treeRes.data.sha,
      parents: headSha ? [headSha] : [],
    });
    const newSha = newCommitRes.data.sha;

    // 6. Advance (or create) the target branch ref
    if (branchExists) {
      await this.ghJson(token, 'PATCH', `${base}/git/refs/heads/${encodeURIComponent(defaultBranch)}`, {
        sha: newSha,
        force: false,
      });
    } else {
      await this.ghJson(token, 'POST', `${base}/git/refs`, {
        ref: `refs/heads/${defaultBranch}`,
        sha: newSha,
      });
    }

    return {
      ok: true,
      created,
      repo: fullName,
      url: htmlUrl,
      branch: defaultBranch,
      visibility: repoVisibility,
      commitSha: newSha,
      commitUrl: `${htmlUrl}/commit/${newSha}`,
      filesSynced: files.length,
    };
  }
}
