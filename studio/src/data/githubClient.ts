/**
 * Browser client for the studio server's GitHub repository sync endpoints
 * (`/api/github/status`, `/api/github/repo`, `/api/github/sync`).
 *
 * GitHub credentials live strictly on the studio server (`GITHUB_TOKEN` or
 * local `gh` CLI); tokens never reach the browser.
 */
import type { ProjectGithubLink } from '../projects/projectStore';

export interface GithubStatusResponse {
  authenticated: boolean;
  login?: string;
  name?: string;
  method: 'env' | 'gh-cli' | 'none';
  canCreateRepo: boolean;
  message?: string;
}

export interface GithubRepoCheckResponse {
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

export interface GithubSyncPayload {
  repo: string;
  createIfMissing?: boolean;
  visibility?: 'private' | 'public';
  description?: string;
  branch?: string;
  commitMessage?: string;
  files: { path: string; content: string }[];
}

export interface GithubSyncResponse {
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

export class GithubApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GithubApiError';
  }
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const code = typeof data?.error === 'string' ? data.error : `http-${res.status}`;
    const message = typeof data?.message === 'string' && data.message.trim()
      ? data.message
      : `GitHub request failed (HTTP ${res.status}).`;
    throw new GithubApiError(res.status, code, message);
  }
  return data as T;
}

export async function getGithubStatus(signal?: AbortSignal): Promise<GithubStatusResponse> {
  const res = await fetch('/api/github/status', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  return parseJsonOrThrow<GithubStatusResponse>(res);
}

export async function checkGithubRepo(repo: string, signal?: AbortSignal): Promise<GithubRepoCheckResponse> {
  const qs = new URLSearchParams({ repo: repo.trim() });
  const res = await fetch(`/api/github/repo?${qs.toString()}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  return parseJsonOrThrow<GithubRepoCheckResponse>(res);
}

export async function syncProjectToGithub(payload: GithubSyncPayload, signal?: AbortSignal): Promise<GithubSyncResponse> {
  const res = await fetch('/api/github/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  return parseJsonOrThrow<GithubSyncResponse>(res);
}

/** Converts a successful sync response into the `ProjectGithubLink` persisted on `ProjectMeta`. */
export function toProjectGithubLink(res: GithubSyncResponse): ProjectGithubLink {
  return {
    repo: res.repo,
    url: res.url,
    branch: res.branch,
    visibility: res.visibility,
    lastCommitSha: res.commitSha,
    lastSyncedAt: Date.now(),
  };
}
