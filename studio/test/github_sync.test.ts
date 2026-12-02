import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleToolCall, type ToolContext } from '../src/agent/dispatcher';
import * as liveConfig from '../src/agent/liveConfig';
import { GithubSyncError, GithubSyncService, parseGithubRepoRef, validateSyncFiles } from '../server/githubSync';
import { liveTokenMiddleware, type LiveTokenOptions } from '../server/liveToken';
import { setProjectScope } from '../src/data/projectScope';
import { Workspace } from '../src/engine/workspace';
import { parseMarkdownResearch } from '../src/projects/markdownParser';
import { projectFromFile, projectToFile } from '../src/projects/projectFile';
import { buildProjectRepoFiles, suggestedGithubRepoSlug } from '../src/projects/projectRepoBundle';
import { openProjectStore, type ProjectBuildSpec, type ProjectGithubLink, type ProjectMeta } from '../src/projects/projectStore';
import { buildProjectFromResearch } from '../src/projects/researchProjectBuilder';
import { buildFallbackResearchBlueprint } from '../src/projects/researchTypes';

const TEST_TOKEN = 'ghp_SecretTestTokenValue1234567890abcd';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('GitHub repo ref parsing & file validation', () => {
  it('parses full URLs, .git URLs, SSH URLs, owner/repo, and bare repo names', () => {
    expect(parseGithubRepoRef('https://github.com/PetricaR/stage-proof')).toEqual({
      owner: 'PetricaR',
      name: 'stage-proof',
      fullName: 'PetricaR/stage-proof',
      url: 'https://github.com/PetricaR/stage-proof',
    });
    expect(parseGithubRepoRef('https://github.com/PetricaR/stage-proof.git')).toEqual({
      owner: 'PetricaR',
      name: 'stage-proof',
      fullName: 'PetricaR/stage-proof',
      url: 'https://github.com/PetricaR/stage-proof',
    });
    expect(parseGithubRepoRef('git@github.com:PetricaR/stage-proof.git')).toEqual({
      owner: 'PetricaR',
      name: 'stage-proof',
      fullName: 'PetricaR/stage-proof',
      url: 'https://github.com/PetricaR/stage-proof',
    });
    expect(parseGithubRepoRef('PetricaR/stage-proof')).toEqual({
      owner: 'PetricaR',
      name: 'stage-proof',
      fullName: 'PetricaR/stage-proof',
      url: 'https://github.com/PetricaR/stage-proof',
    });
    expect(parseGithubRepoRef('my-new-repo', 'PetricaR')).toEqual({
      owner: 'PetricaR',
      name: 'my-new-repo',
      fullName: 'PetricaR/my-new-repo',
      url: 'https://github.com/PetricaR/my-new-repo',
    });
  });

  it('rejects missing owner for bare names and rejects invalid paths', () => {
    expect(() => parseGithubRepoRef('my-new-repo')).toThrow(GithubSyncError);
    expect(() => parseGithubRepoRef('../evil/repo')).toThrow(GithubSyncError);
    expect(() => parseGithubRepoRef('   ')).toThrow(GithubSyncError);
  });

  it('validates sync file lists and blocks path traversal or .git writes', () => {
    const valid = validateSyncFiles([
      { path: 'README.md', content: '# Hi' },
      { path: 'spec/PROJECT_BUILD_SPEC.md', content: 'spec' },
    ]);
    expect(valid).toHaveLength(2);

    expect(() => validateSyncFiles([])).toThrow(GithubSyncError);
    expect(() => validateSyncFiles([{ path: '../secrets.txt', content: 'x' }])).toThrow(GithubSyncError);
    expect(() => validateSyncFiles([{ path: '/abs/path.txt', content: 'x' }])).toThrow(GithubSyncError);
    expect(() => validateSyncFiles([{ path: '.git/config', content: 'x' }])).toThrow(GithubSyncError);
    expect(
      validateSyncFiles([
        { path: 'README.md', content: 'a' },
        { path: 'README.md', content: 'b' },
      ]),
    ).toEqual([{ path: 'README.md', content: 'a' }]);
  });
});

describe('GithubSyncService (auto-create new repo & atomic multi-file sync)', () => {
  it('auto-creates a brand-new repository, initializes an empty branch, and commits all files', async () => {
    const calls: { method: string; url: string; body?: any }[] = [];
    let repoCreated = false;
    let initialized = false;
    let blobSeq = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url === 'https://api.github.com/user' && method === 'GET') {
        return jsonResponse({ login: 'PetricaR', name: 'Petrica' });
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof-new' && method === 'GET') {
        if (!repoCreated) return jsonResponse({ message: 'Not Found' }, 404);
        return jsonResponse({
          full_name: 'PetricaR/stage-proof-new',
          html_url: 'https://github.com/PetricaR/stage-proof-new',
          private: true,
          default_branch: 'main',
          size: initialized ? 4 : 0,
        });
      }
      if (url === 'https://api.github.com/user/repos' && method === 'POST') {
        repoCreated = true;
        return jsonResponse(
          {
            full_name: 'PetricaR/stage-proof-new',
            html_url: 'https://github.com/PetricaR/stage-proof-new',
            private: body.private === true,
            default_branch: 'main',
            size: 0,
          },
          201,
        );
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof-new/git/ref/heads/main' && method === 'GET') {
        if (!initialized) return jsonResponse({ message: 'Git Repository is empty.' }, 409);
        return jsonResponse({ object: { sha: 'base-commit-sha-0001' } });
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof-new/contents/README.md' && method === 'PUT') {
        initialized = true;
        return jsonResponse({ commit: { sha: 'base-commit-sha-0001' } }, 201);
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof-new/git/commits/base-commit-sha-0001' && method === 'GET') {
        return jsonResponse({ sha: 'base-commit-sha-0001', tree: { sha: 'base-tree-sha-0001' } });
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof-new/git/blobs' && method === 'POST') {
        return jsonResponse({ sha: `blob-sha-${++blobSeq}` }, 201);
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof-new/git/trees' && method === 'POST') {
        expect(body.base_tree).toBe('base-tree-sha-0001');
        // README.md was seeded via Contents API; the remaining 2 files are committed on top of base_tree
        expect(body.tree).toHaveLength(2);
        return jsonResponse({ sha: 'new-tree-sha-0002' }, 201);
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof-new/git/commits' && method === 'POST') {
        expect(body.tree).toBe('new-tree-sha-0002');
        expect(body.parents).toEqual(['base-commit-sha-0001']);
        return jsonResponse({ sha: 'final-commit-sha-9999' }, 201);
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof-new/git/refs/heads/main' && method === 'PATCH') {
        expect(body.sha).toBe('final-commit-sha-9999');
        return jsonResponse({ ref: 'refs/heads/main', object: { sha: 'final-commit-sha-9999' } });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const svc = new GithubSyncService({
      fetch: fakeFetch,
      getToken: () => ({ token: TEST_TOKEN, method: 'gh-cli' }),
    });

    const status = await svc.status();
    expect(status).toMatchObject({ authenticated: true, login: 'PetricaR', method: 'gh-cli', canCreateRepo: true });

    const preCheck = await svc.checkRepo('stage-proof-new');
    expect(preCheck).toMatchObject({ exists: false, fullName: 'PetricaR/stage-proof-new' });

    const res = await svc.syncProject({
      repo: 'stage-proof-new',
      createIfMissing: true,
      visibility: 'private',
      description: 'StageProof Attribution Engine',
      files: [
        { path: 'README.md', content: '# StageProof\n' },
        { path: 'AGENT_PROMPT.md', content: '# Build Plan\n' },
        { path: 'data/metrics.csv', content: 'name,value\nROI,4.2\n' },
      ],
    });

    expect(res).toEqual({
      ok: true,
      created: true,
      repo: 'PetricaR/stage-proof-new',
      url: 'https://github.com/PetricaR/stage-proof-new',
      branch: 'main',
      visibility: 'private',
      commitSha: 'final-commit-sha-9999',
      commitUrl: 'https://github.com/PetricaR/stage-proof-new/commit/final-commit-sha-9999',
      filesSynced: 3,
    });
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/user/repos'))).toBe(true);
    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/contents/README.md'))).toBe(true);
  });

  it('syncs to an existing repo (e.g. PetricaR/stage-proof) using base_tree without recreating it', async () => {
    const createCalls: string[] = [];
    let treeBase: string | undefined;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;

      if (url === 'https://api.github.com/user') return jsonResponse({ login: 'PetricaR' });
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof' && method === 'GET') {
        return jsonResponse({
          full_name: 'PetricaR/stage-proof',
          html_url: 'https://github.com/PetricaR/stage-proof',
          private: true,
          default_branch: 'main',
          description: 'STAGEPROOF',
          size: 12,
        });
      }
      if (url.endsWith('/repos') && method === 'POST') {
        createCalls.push(url);
        return jsonResponse({}, 201);
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof/git/ref/heads/main') {
        return jsonResponse({ object: { sha: '6a4c2a3360d7d246951e06055d829c09ba3114cc' } });
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof/git/commits/6a4c2a3360d7d246951e06055d829c09ba3114cc') {
        return jsonResponse({ tree: { sha: 'existing-license-tree-sha' } });
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof/git/blobs') {
        return jsonResponse({ sha: 'blob-existing-1' }, 201);
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof/git/trees') {
        treeBase = body.base_tree;
        return jsonResponse({ sha: 'merged-tree-sha' }, 201);
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof/git/commits') {
        return jsonResponse({ sha: 'synced-commit-sha-2222' }, 201);
      }
      if (url === 'https://api.github.com/repos/PetricaR/stage-proof/git/refs/heads/main' && method === 'PATCH') {
        return jsonResponse({ object: { sha: 'synced-commit-sha-2222' } });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const svc = new GithubSyncService({
      fetch: fakeFetch,
      getToken: () => ({ token: TEST_TOKEN, method: 'env' }),
    });

    const check = await svc.checkRepo('https://github.com/PetricaR/stage-proof');
    expect(check).toMatchObject({ exists: true, fullName: 'PetricaR/stage-proof', private: true, defaultBranch: 'main' });

    const res = await svc.syncProject({
      repo: 'https://github.com/PetricaR/stage-proof',
      files: [{ path: 'README.md', content: '# StageProof Updated\n' }],
    });

    expect(res.created).toBe(false);
    expect(res.repo).toBe('PetricaR/stage-proof');
    expect(createCalls).toHaveLength(0);
    // Preserves existing files like LICENSE
    expect(treeBase).toBe('existing-license-tree-sha');
  });

  it('scrubs leaked tokens from GitHub error messages', async () => {
    const fakeFetch: typeof fetch = async () =>
      jsonResponse({ message: `Bad credentials for ${TEST_TOKEN}` }, 401);

    const svc = new GithubSyncService({
      fetch: fakeFetch,
      getToken: () => ({ token: TEST_TOKEN, method: 'env' }),
    });

    await expect(svc.syncProject({ repo: 'PetricaR/stage-proof', files: [{ path: 'README.md', content: 'hi' }] }))
      .rejects.toThrow(/\[token\]|rejected/i);
    try {
      await svc.syncProject({ repo: 'PetricaR/stage-proof', files: [{ path: 'README.md', content: 'hi' }] });
    } catch (e) {
      expect(String(e)).not.toContain(TEST_TOKEN);
    }
  });
});

describe('HTTP /api/github/* endpoints & security', () => {
  let server: Server;
  let port = 0;

  const mockGithub = {
    status: vi.fn(async () => ({
      authenticated: true,
      login: 'PetricaR',
      method: 'gh-cli' as const,
      canCreateRepo: true,
    })),
    checkRepo: vi.fn(async (repo: string) => ({
      exists: repo.includes('stage-proof'),
      owner: 'PetricaR',
      name: repo.includes('stage-proof') ? 'stage-proof' : 'brand-new',
      fullName: repo.includes('stage-proof') ? 'PetricaR/stage-proof' : 'PetricaR/brand-new',
      url: repo.includes('stage-proof') ? 'https://github.com/PetricaR/stage-proof' : 'https://github.com/PetricaR/brand-new',
      private: true,
      defaultBranch: 'main',
    })),
    syncProject: vi.fn(async (req: any) => ({
      ok: true as const,
      created: !req.repo.includes('stage-proof'),
      repo: req.repo.includes('stage-proof') ? 'PetricaR/stage-proof' : 'PetricaR/brand-new',
      url: 'https://github.com/PetricaR/brand-new',
      branch: req.branch || 'main',
      visibility: req.visibility || 'private',
      commitSha: 'abc1234567890',
      commitUrl: 'https://github.com/PetricaR/brand-new/commit/abc1234567890',
      filesSynced: req.files.length,
    })),
  } as unknown as GithubSyncService;

  beforeAll(async () => {
    const mw = liveTokenMiddleware({
      getApiKey: () => 'AIza-test',
      loadConfig: async () => liveConfig,
      githubSync: mockGithub,
      log: () => undefined,
    } as LiveTokenOptions);

    server = createServer((req, res) => {
      mw(req, res, () => {
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: any }> =>
    new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          method,
          path,
          headers: {
            Host: `127.0.0.1:${port}`,
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });

  it('serves status, repo lookup, and sync endpoints while blocking cross-origin requests', async () => {
    const st = await call('GET', '/api/github/status');
    expect(st.status).toBe(200);
    expect(st.json.login).toBe('PetricaR');

    const chk = await call('GET', '/api/github/repo?repo=https%3A%2F%2Fgithub.com%2FPetricaR%2Fstage-proof');
    expect(chk.status).toBe(200);
    expect(chk.json.exists).toBe(true);

    const synced = await call('POST', '/api/github/sync', {
      repo: 'brand-new',
      visibility: 'private',
      files: [{ path: 'README.md', content: '# Brand New' }],
    });
    expect(synced.status).toBe(200);
    expect(synced.json.ok).toBe(true);
    expect(synced.json.created).toBe(true);
    expect(synced.json.filesSynced).toBe(1);

    const crossOrigin = await call('POST', '/api/github/sync', { repo: 'brand-new', files: [] }, { Origin: 'https://evil.example' });
    expect(crossOrigin.status).toBe(403);
  });

  it('enforces sign-in and owner-only authorization when requireSignIn is enabled', async () => {
    let fakeUser: { email: string } | null = null;
    const authMw = liveTokenMiddleware({
      getApiKey: () => 'AIza-test',
      loadConfig: async () => liveConfig,
      githubSync: mockGithub,
      requireSignIn: true,
      auth: { userOf: async () => fakeUser } as any,
      usage: { isOwner: (u: any) => u?.email === 'owner@example.com' } as any,
      log: () => undefined,
    } as LiveTokenOptions);

    const authServer = createServer((req, res) => {
      authMw(req, res, () => {
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve));
    const authPort = (authServer.address() as AddressInfo).port;

    const callAuth = (method: string, path: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = request(
          { hostname: '127.0.0.1', port: authPort, method, path, headers: { Host: `127.0.0.1:${authPort}` } },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });

    try {
      expect(await callAuth('GET', '/api/github/status')).toBe(401);
      fakeUser = { email: 'guest@example.com' };
      expect(await callAuth('GET', '/api/github/status')).toBe(403);
      fakeUser = { email: 'owner@example.com' };
      expect(await callAuth('GET', '/api/github/status')).toBe(200);
    } finally {
      await new Promise<void>((resolve) => authServer.close(() => resolve()));
    }
  });
});

describe('ProjectRepoBundle, BuildSpec persistence & Gemini Live build awareness', () => {
  const sampleMarkdown = [
    '# StageProof: Agentic Causal Attribution Engine',
    '',
    '## Objective & Architecture',
    'StageProof ingests real-time festival footfall, RFID wristband telemetry, and post-event brand lift surveys to prove sponsorship ROI with causal uplift models.',
    '',
    '| Metric | Baseline | Target |',
    '| --- | ---: | ---: |',
    '| Sponsor ROI Lift | 1.8 | 4.2 |',
    '| Data Latency (sec) | 900 | 15 |',
    '',
    '## References',
    '- [StageProof Repo](https://github.com/PetricaR/stage-proof)',
  ].join('\n');

  it('compiles a full project into tailored README, AGENT_PROMPT, Build Spec, CSVs, Docs, SQL, Deck, Infra & Studio snapshot', async () => {
    const parsed = parseMarkdownResearch(sampleMarkdown, 'stageproof-strategy.md');
    const blueprint = buildFallbackResearchBlueprint(parsed);
    const customSpec: ProjectBuildSpec = {
      productName: 'StageProof',
      objective: 'Real-time agentic causal attribution & sponsorship ROI engine for live festivals.',
      targetUsers: 'Festival organizers, brand sponsors, and media agencies',
      architectureSummary: 'Streaming RFID & POS ingestion into BigQuery with an ADK causal attribution agent and executive ROI dashboard.',
      modules: [
        {
          name: 'Telemetry Ingestion Pipeline',
          purpose: 'Ingest RFID wristband scans and stage footfall in real time',
          tech: ['Pub/Sub', 'Dataflow', 'BigQuery'],
          deliverables: ['Streaming schema validator', 'Dead-letter queue handler'],
        },
        {
          name: 'Causal Attribution Agent',
          purpose: 'Estimate incremental sponsor lift using synthetic control & GeoLift',
          tech: ['Python', 'Vertex AI', 'Google ADK'],
          deliverables: ['Uplift estimator tool', 'Sponsor scorecard generator'],
        },
      ],
      techStack: ['Cloud Run', 'BigQuery', 'Pub/Sub', 'Vertex AI', 'Google ADK'],
      dataModels: ['festival_sessions', 'sponsor_exposures', 'brand_lift_surveys'],
      milestones: ['MVP telemetry ingestion', 'Causal uplift engine', 'Sponsor live portal'],
      guardrails: ['GDPR-compliant anonymized wristband hashes', 'Read-only SQL guardrails'],
      suggestedRepoName: 'stage-proof',
      sourceFileName: 'stageproof-strategy.md',
    };
    blueprint.buildSpec = customSpec;

    const built = await buildProjectFromResearch(parsed, blueprint);
    expect(built.project.buildSpec?.productName).toBe('StageProof');
    // Build Plan chapter is injected into Docs right after Executive Insights
    const docBlocks = built.project.workspace?.pages[0].scene.blocks ?? [];
    expect(docBlocks.some((b) => b.id === 'build_spec')).toBe(true);

    // Persist through IndexedDB & projectFile round-trip
    const store = await openProjectStore(new IDBFactory(), `gh-test-${Math.random()}`);
    const githubLink: ProjectGithubLink = {
      repo: 'PetricaR/stage-proof',
      url: 'https://github.com/PetricaR/stage-proof',
      branch: 'main',
      visibility: 'private',
      lastCommitSha: 'abcdef1234567',
      lastSyncedAt: Date.now(),
    };
    const meta: ProjectMeta = await store.createProject({ ...built.project, github: githubLink });
    expect(meta.buildSpec?.productName).toBe('StageProof');
    expect(meta.github?.repo).toBe('PetricaR/stage-proof');
    expect(suggestedGithubRepoSlug(meta)).toBe('stage-proof');

    const tables = await store.listTables(meta.id);
    const workspace = await store.loadWorkspace(meta.id);

    const exportedJson = projectToFile(meta, workspace, tables);
    const reimported = projectFromFile(exportedJson);
    expect(reimported?.buildSpec?.productName).toBe('StageProof');
    expect(reimported?.github?.repo).toBe('PetricaR/stage-proof');

    const repoFiles = buildProjectRepoFiles({ project: meta, workspace, tables });
    const paths = repoFiles.map((f) => f.path);

    expect(paths).toContain('README.md');
    expect(paths).toContain('AGENT_PROMPT.md');
    expect(paths).toContain('spec/PROJECT_BUILD_SPEC.md');
    expect(paths).toContain('spec/project-build-spec.json');
    expect(paths).toContain('docs/DOCUMENTATION.md');
    expect(paths).toContain('deck/deck-outline.md');
    expect(paths).toContain('.studio/project.json');
    expect(paths.some((p) => p.startsWith('data/') && p.endsWith('.csv'))).toBe(true);

    const agentPrompt = repoFiles.find((f) => f.path === 'AGENT_PROMPT.md')!.content;
    expect(agentPrompt).toContain('StageProof');
    expect(agentPrompt).toContain('Telemetry Ingestion Pipeline');
    expect(agentPrompt).toContain('Causal Attribution Agent');
    expect(agentPrompt).toContain('GDPR-compliant anonymized wristband hashes');

    const readme = repoFiles.find((f) => f.path === 'README.md')!.content;
    expect(readme).toContain('# StageProof');
    expect(readme).toContain('Causal Attribution Agent');

    store.close();
  });

  it('feeds build plan & github link into Gemini Live state and supports get_project_build_plan + sync_github_repo tools', async () => {
    const buildSpec: ProjectBuildSpec = {
      productName: 'StageProof',
      objective: 'Prove festival sponsorship ROI with agentic causal attribution.',
      modules: [{ name: 'Attribution Core', purpose: 'Compute uplift' }],
      techStack: ['Cloud Run', 'BigQuery', 'ADK'],
      suggestedRepoName: 'stage-proof',
    };
    const github: ProjectGithubLink = {
      repo: 'PetricaR/stage-proof',
      url: 'https://github.com/PetricaR/stage-proof',
      branch: 'main',
    };

    setProjectScope({
      projectId: 'p_stageproof',
      name: 'StageProof',
      brief: 'Festival sponsorship ROI attribution',
      sources: { includeSamples: false, remote: [], defaultSource: 'local' },
      buildSpec,
      github,
    });

    const openGithubSync = vi.fn();
    const ws = new Workspace();
    const ctx: ToolContext = {
      workspace: ws,
      source: 'voice',
      studio: { openGithubSync },
    };

    const planRes = await handleToolCall('get_project_build_plan', {}, ctx);
    expect(planRes.ok).toBe(true);
    expect((planRes.build_spec as ProjectBuildSpec).productName).toBe('StageProof');
    expect((planRes.github as ProjectGithubLink).repo).toBe('PetricaR/stage-proof');
    expect(String(planRes.diagram)).toContain('build plan: "StageProof"');
    expect(String(planRes.diagram)).toContain('github repo: PetricaR/stage-proof');

    const syncRes = await handleToolCall('sync_github_repo', { repo: 'https://github.com/PetricaR/stage-proof' }, ctx);
    expect(syncRes.ok).toBe(true);
    expect(openGithubSync).toHaveBeenCalledWith({ repo: 'https://github.com/PetricaR/stage-proof' });

    // Clean up global scope so other tests stay isolated
    setProjectScope(null);
  });
});
