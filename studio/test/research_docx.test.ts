import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as liveConfig from '../src/agent/liveConfig';
import { liveTokenMiddleware, type LiveTokenOptions } from '../server/liveToken';
import { executeSqlQuery, restoreProjectTables } from '../src/data/sqlEngine';
import { setProjectScope } from '../src/data/projectScope';
import { parseDocx } from '../src/projects/docxParser';
import { parseMarkdownResearch } from '../src/projects/markdownParser';
import { parseResearchFile } from '../src/projects/researchParser';
import { bytesToBase64 } from '../src/projects/projectFile';
import { openProjectStore } from '../src/projects/projectStore';
import { buildProjectFromResearch } from '../src/projects/researchProjectBuilder';
import { buildFallbackResearchBlueprint, type ResearchProjectBlueprint } from '../src/projects/researchTypes';
import { prepareResearchExtractRequest } from '../src/data/researchClient';
import { Workspace } from '../src/engine/workspace';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SAMPLE_DOCX_PATH = resolve(REPO_ROOT, 'research/Hackstage AI Winning Strategy.docx');
const TEST_KEY = 'AIzaSy-research-secret-test-key-987654';

describe('Google Docs / Deep Research .docx parser', () => {
  it('extracts title, sections, tables, embedded visuals, and citations from the sample Deep Research .docx', async () => {
    const bytes = readFileSync(SAMPLE_DOCX_PATH);
    const parsed = await parseDocx(bytes, 'Hackstage AI Winning Strategy.docx');

    expect(parsed.title).toContain('Winning Battle Plan for Hackstage AI');
    expect(parsed.wordCount).toBeGreaterThan(2500);
    expect(parsed.sections.length).toBeGreaterThanOrEqual(7);

    // Three explicit tables inside the document
    expect(parsed.tables.length).toBe(3);
    expect(parsed.tables[0].columns[0]).toMatch(/Operational Layer/i);
    expect(parsed.tables[0].rows.length).toBe(5);
    expect(parsed.tables[1].columns[0]).toMatch(/Role/i);
    expect(parsed.tables[2].columns[0]).toMatch(/Time Block/i);

    // Four embedded PNG visuals in exact document reading order
    expect(parsed.images.length).toBe(4);
    expect(parsed.images.map((i) => i.mimeType)).toEqual(['image/png', 'image/png', 'image/png', 'image/png']);
    expect(parsed.images[0].sectionHeading).toMatch(/Decoding the Business/i);
    expect(parsed.images[1].sectionHeading).toMatch(/Deep Dive into NIBIRU/i);
    expect(parsed.images[2].sectionHeading).toMatch(/Strategic Fit/i);
    expect(parsed.images[3].sectionHeading).toMatch(/STAGEPROOF/i);

    // Inline superscripts are formatted cleanly as [n] rather than glommed onto words
    expect(parsed.fullMarkdown).toContain('ecosystem [1].');
    expect(parsed.fullMarkdown).not.toContain('ecosystem1.');

    // Citations extracted from "Lucrări citate" with broken unknown_url filtered out
    expect(parsed.citations.length).toBeGreaterThanOrEqual(45);
    expect(parsed.citations[0].url).toBe('https://hackstage.ai/');
    expect(parsed.citations.some((c) => c.text.toLowerCase() === 'unknown_url')).toBe(false);
    expect(parsed.citations.some((c) => c.url?.includes('unknown_url'))).toBe(false);
  });

  it('rejects non-docx / invalid archives cleanly', async () => {
    await expect(parseDocx(new TextEncoder().encode('not a zip'), 'bad.docx')).rejects.toThrow(/valid \.docx/i);
  });
});

describe('Markdown (.md) Deep Research parser & unified researchParser', () => {
  it('parses YAML frontmatter, headings, pipe tables, fenced code, Google Docs base64 reference images, inline images, and Works Cited', async () => {
    // 250-byte valid base64 payload (above MIN_IMAGE_BYTES=200)
    const fakePng = new Uint8Array(256);
    fakePng[0] = 0x89;
    fakePng[1] = 0x50;
    fakePng[2] = 0x4e;
    fakePng[3] = 0x47;
    const b64 = bytesToBase64(fakePng);

    const md = [
      '---',
      'title: "STAGEPROOF: Hackstage AI Strategy"',
      'subtitle: "Causal Attribution & 2027 Pricing Plan"',
      '---',
      '',
      'Enter Challenge 03 under Brand Partnerships<sup>1</sup>.',
      '',
      '## Scorecard & Pricing',
      '',
      'Weighted comparison of all tracks:',
      '',
      '| Challenge | Score | Priority |',
      '| --- | --- | --- |',
      '| **03 · Brand Partnerships** | 9.49 | #1 Pick |',
      '| 04 · Live & Festivals | 9.18 | Plan B |',
      '',
      '![Scorecard Chart][image1]',
      '',
      '```sql',
      '-- # Not a heading inside fenced code',
      '| not | a | table |',
      'SELECT * FROM challenge_scorecard;',
      '```',
      '',
      '## System Architecture',
      '',
      `![Architecture Diagram](data:image/png;base64,${b64})`,
      '',
      'Deployed on **Cloud Run** and **BigQuery**.',
      '',
      '#### Works cited',
      '',
      '1. [HACKSTAGE AI](https://hackstage.ai/)',
      '2. [NIBIRU Official](https://nibiru.net/)',
      '3. unknown_url',
      '',
      `[image1]: <data:image/png;base64,${b64}>`,
    ].join('\n');

    const parsed = await parseResearchFile(new TextEncoder().encode(md), 'hackstage-strategy.md');
    expect(parsed.title).toBe('STAGEPROOF: Hackstage AI Strategy');
    expect(parsed.subtitle).toBe('Causal Attribution & 2027 Pricing Plan');
    expect(parsed.sections.map((s) => s.heading)).toEqual(['Executive Overview', 'Scorecard & Pricing', 'System Architecture']);

    // Superscript cleaned cleanly and fenced code preserved without falsely creating sections or tables
    expect(parsed.sections[0].markdown).toContain('Brand Partnerships [1].');
    expect(parsed.tables).toHaveLength(1);
    expect(parsed.tables[0].columns).toEqual(['Challenge', 'Score', 'Priority']);
    expect(parsed.tables[0].rows[0]).toEqual(['03 · Brand Partnerships', '9.49', '#1 Pick']);

    // Both reference-style and inline base64 images extracted cleanly AND stripped from Docs prose
    expect(parsed.images).toHaveLength(2);
    expect(parsed.images[0].sectionHeading).toBe('Scorecard & Pricing');
    expect(parsed.images[0].altText).toBe('Scorecard Chart');
    expect(parsed.images[1].sectionHeading).toBe('System Architecture');
    expect(parsed.fullMarkdown).not.toContain('data:image/png;base64');
    expect(parsed.promptMarkdown).toContain('[Embedded Visual #1');
    expect(parsed.promptMarkdown).toContain('[Embedded Visual #2');

    // Citations parsed with unknown_url filtered out
    expect(parsed.citations).toHaveLength(2);
    expect(parsed.citations[0]).toEqual({ index: 1, text: 'HACKSTAGE AI', url: 'https://hackstage.ai/' });

    // Offline fallback builder works seamlessly on parsed Markdown
    const built = await buildProjectFromResearch(parsed, buildFallbackResearchBlueprint(parsed));
    expect(built.summary.tablesCount).toBe(2); // research_sections + scorecard table
    expect(built.summary.widgetsCount).toBeGreaterThanOrEqual(4);
    expect(built.summary.warnings).toEqual([]);
  });

  it('handles pasted plain Markdown with no H1 heading gracefully', () => {
    const parsed = parseMarkdownResearch('## Market Trends\n\nRomania influencer marketing reached €121M in 2026.', 'notes.md');
    expect(parsed.title).toBe('notes');
    expect(parsed.sections).toHaveLength(1);
    expect(parsed.sections[0].heading).toBe('Market Trends');
  });
});

describe('/api/research/extract server endpoint', () => {
  let server: Server;
  let port = 0;
  let upstream = vi.fn<typeof fetch>();
  let handler: ReturnType<typeof liveTokenMiddleware>;

  function setup(o: Partial<LiveTokenOptions> = {}) {
    upstream = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      projectName: 'STAGEPROOF Strategy',
                      brief: 'Causal attribution platform for Global Records Group and NIBIRU.',
                      headline: 'Win Challenge 03 with STAGEPROOF.',
                      keyInsights: [{ title: 'Top Track', summary: 'Brand Partnerships scores 9.49/10.', metric: '9.49/10' }],
                      tables: [],
                      dashboard: { title: 'Strategy', widgets: [] },
                      diagrams: [],
                      deck: { title: 'Strategy Deck', theme: 'midnight', slides: [] },
                      chapters: [],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    handler = liveTokenMiddleware({
      getApiKey: () => TEST_KEY,
      loadConfig: async () => liveConfig,
      researchModels: ['gemini-3.8-flash', 'gemini-2.5-flash'],
      fetch: upstream,
      log: () => undefined,
      ...o,
    });
  }

  function call(method: string, path: string, opts: { headers?: Record<string, string>; body?: string } = {}) {
    return new Promise<{ status: number; body: any; text: string }>((resolveReq, rejectReq) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          headers: { host: `127.0.0.1:${port}`, ...opts.headers },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { text += c; });
          res.on('end', () => {
            let body: any = null;
            try { body = JSON.parse(text); } catch { /* ignore */ }
            resolveReq({ status: res.statusCode ?? 0, body, text });
          });
        },
      );
      req.on('error', rejectReq);
      req.end(opts.body);
    });
  }

  const postExtract = (body: unknown, headers: Record<string, string> = {}) =>
    call('POST', '/api/research/extract', {
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  beforeAll(async () => {
    setup();
    server = createServer((req, res) =>
      handler(req, res, () => {
        res.statusCode = 404;
        res.end('next');
      }),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('sends text and inline visual images to Gemini with API key strictly in header and falls back on 404', async () => {
    let calls = 0;
    setup({
      fetch: vi.fn<typeof fetch>(async (url, init) => {
        calls++;
        expect(String(url)).not.toContain(TEST_KEY);
        expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe(TEST_KEY);
        if (calls === 1) {
          expect(String(url)).toContain('gemini-3.8-flash:generateContent');
          return new Response(JSON.stringify({ error: { message: 'Model not found' } }), { status: 404 });
        }
        expect(String(url)).toContain('gemini-2.5-flash:generateContent');
        const sent = JSON.parse(String(init?.body));
        const parts = sent.contents[0].parts;
        expect(parts.some((p: any) => p.inlineData?.mimeType === 'image/png' && p.inlineData?.data === 'iVBORw0KGgo=')).toBe(true);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        projectName: 'Fallback Model Win',
                        brief: 'Extracted cleanly',
                        headline: 'Headline',
                        keyInsights: [],
                        tables: [],
                        dashboard: { title: 'D', widgets: [] },
                        diagrams: [],
                        deck: { title: 'Deck', theme: 'ocean', slides: [] },
                        chapters: [],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    });

    const r = await postExtract({
      fileName: 'report.docx',
      title: 'Test Report',
      promptMarkdown: '# Test Report\n\nSome insight.',
      tables: [],
      images: [
        {
          index: 1,
          fileName: 'chart.png',
          mimeType: 'image/png',
          base64: 'iVBORw0KGgo=',
          sectionHeading: 'Metrics',
          surroundingText: 'See chart below.',
        },
      ],
      citationsCount: 0,
      sampleCitations: [],
    });

    expect(r.status).toBe(200);
    expect(r.body.model).toBe('gemini-2.5-flash');
    expect(r.body.blueprint.projectName).toBe('Fallback Model Win');
  });

  it('enforces origin check, method check, missing key, bad input, and scrubs key on errors', async () => {
    setup();
    expect((await call('GET', '/api/research/extract')).status).toBe(405);
    expect((await postExtract({ promptMarkdown: 'hi' }, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await postExtract({ title: 'Empty', promptMarkdown: '' })).status).toBe(400);

    setup({ getApiKey: () => '' });
    const noKey = await postExtract({ title: 'T', promptMarkdown: 'Some text' });
    expect(noKey.status).toBe(503);
    expect(noKey.body.error).toBe('no-key');

    setup({
      fetch: vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ error: { message: `Invalid key ${TEST_KEY}` } }), { status: 403 }),
      ),
    });
    const badKey = await postExtract({ title: 'T', promptMarkdown: 'Some text' });
    expect(badKey.status).toBe(502);
    expect(badKey.body.error).toBe('key-rejected');
    expect(badKey.text).not.toContain(TEST_KEY);
  });
});

describe('Research project builder (SQLite verification, ELK diagrams, Deck, Docs & ProjectStore)', () => {
  it('builds a multi-page verified Studio project, drops broken SQL widgets, lays out diagrams, and round-trips through IndexedDB', async () => {
    const parsed = await parseDocx(readFileSync(SAMPLE_DOCX_PATH), 'Hackstage AI Winning Strategy.docx');
    const payload = await prepareResearchExtractRequest(parsed);
    expect(payload.images.length).toBe(4);

    const blueprint: ResearchProjectBlueprint = {
      projectName: 'Hackstage AI — STAGEPROOF',
      brief: 'Enter Challenge 03 · Brand Partnerships with STAGEPROOF, a causal attribution and 2027 sponsorship pricing engine for Global Records Group & NIBIRU.',
      headline: 'Win Challenge 03 (9.49/10) by turning NIBIRU cashless POS and WBT creators into CFO-grade causal ROI.',
      keyInsights: [
        { title: 'Primary Track Selection', metric: '9.49 / 10', category: 'Strategy', summary: 'Brand Partnerships beats Live & Festivals (9.18/10) by +0.31.' },
        { title: '2027 Expansion vs Tax Drag', metric: '74 days / 40% tax', category: 'Economics', summary: 'Season grows 39.6% while 40% of ticket revenue goes to taxes.' },
      ],
      tables: [
        {
          name: 'challenge_scorecard',
          description: 'Weighted evaluation across all 5 Hackstage AI challenges',
          columns: [
            { name: 'challenge', type: 'TEXT' },
            { name: 'commercial_urgency', type: 'REAL' },
            { name: 'technical_moat', type: 'REAL' },
            { name: 'jury_resonance', type: 'REAL' },
            { name: 'feasibility_24h', type: 'REAL' },
            { name: 'total_score', type: 'REAL' },
          ],
          rows: [
            ['03 · Brand Partnerships', 2.85, 2.94, 1.9, 1.8, 9.49],
            ['04 · Live & Festivals', 2.85, 2.85, 1.84, 1.64, 9.18],
            ['01 · Fans & Audience', 2.4, 2.34, 1.6, 1.7, 8.04],
            ['02 · Tools for Artists', 2.1, 2.25, 1.56, 1.6, 7.51],
            ['05 · Content & Production', 1.95, 1.5, 1.3, 1.3, 6.05],
          ],
        },
        {
          name: 'festival_pricing_2027',
          description: '2027 NIBIRU festival full payment vs EPS installment totals (RON)',
          columns: [
            { name: 'festival', type: 'TEXT' },
            { name: 'full_price_ron', type: 'REAL' },
            { name: 'installment_total_ron', type: 'REAL' },
          ],
          rows: [
            ['Galaxia 2027', 529, 581.86],
            ['Retrograde 2027', 459, 504.91],
            ['K-Pop Days 2027', 429, 471.88],
            ['Stardust 2027', 229, 251.9],
            ['Rock Days 2027', 229, 251.92],
            ['Nebula X 2027', 199, 218.89],
          ],
        },
      ],
      dashboard: {
        title: 'STAGEPROOF Commercial & Scorecard Analytics',
        subtitle: 'Live SQL over Hackstage challenge scores and NIBIRU 2027 pricing',
        widgets: [
          {
            id: 'top_score',
            title: 'Top Challenge Score',
            kind: 'kpi',
            sql: 'SELECT MAX(total_score) AS top_score FROM challenge_scorecard',
            format: 'number',
            unit: '/ 10',
            col_span: 4,
            color: 'blue',
          },
          {
            id: 'max_ticket',
            title: 'Peak Festival Ticket',
            kind: 'kpi',
            sql: 'SELECT MAX(full_price_ron) AS peak_price FROM festival_pricing_2027',
            format: 'number',
            unit: 'RON',
            col_span: 4,
            color: 'teal',
          },
          {
            id: 'broken_kpi_dropped',
            title: 'Broken Query Should Be Filtered Out',
            kind: 'kpi',
            sql: 'SELECT SUM(non_existent) FROM missing_table',
            col_span: 4,
          },
          {
            id: 'scorecard_stack',
            title: 'Challenge Weighted Scorecard',
            kind: 'stacked_bar',
            sql: 'SELECT challenge, commercial_urgency, technical_moat, jury_resonance, feasibility_24h FROM challenge_scorecard ORDER BY total_score DESC',
            x_field: 'challenge',
            y_fields: ['commercial_urgency', 'technical_moat', 'jury_resonance', 'feasibility_24h'],
            col_span: 6,
            color: 'blue',
          },
          {
            id: 'pricing_grouped',
            title: '2027 Festival Pricing: Full vs Installment',
            kind: 'grouped_bar',
            sql: 'SELECT festival, full_price_ron, installment_total_ron FROM festival_pricing_2027 ORDER BY full_price_ron DESC',
            x_field: 'festival',
            y_fields: ['full_price_ron', 'installment_total_ron'],
            unit: 'RON',
            col_span: 6,
            color: 'teal',
          },
        ],
      },
      boardWidgets: [
        {
          id: 'board_spread',
          title: 'Installment Financing Spread by Festival',
          kind: 'horizontal_bar',
          sql: 'SELECT festival, ROUND((installment_total_ron - full_price_ron) * 100.0 / full_price_ron, 2) AS spread_pct FROM festival_pricing_2027 ORDER BY spread_pct DESC',
          format: 'percent',
          asked_as: 'How uniform is the EPS installment financing spread across 2027 festivals?',
          insight: 'All 6 festivals carry a uniform +10.0% financing spread on installment plans.',
        },
      ],
      diagrams: [
        {
          title: 'STAGEPROOF System Architecture',
          subtitle: 'Deployed on Google Cloud Run and Vertex AI',
          diagram_type: 'architecture',
          direction: 'LR',
          groups: [
            { id: 'signals', label: 'Entertainment Signals', kind: 'zone', color: 'gray' },
            { id: 'data', label: 'Data Layer', kind: 'system', color: 'blue' },
            { id: 'engines', label: 'Intelligence Engines', kind: 'cluster', color: 'teal' },
            { id: 'ui', label: 'STAGEPROOF Live UI', kind: 'boundary', color: 'purple' },
          ],
          nodes: [
            { id: 'eps', label: 'EPS Ticketing', kind: 'external', group: 'signals' },
            { id: 'pos', label: 'Cashless POS', kind: 'external', group: 'signals' },
            { id: 'bq', label: 'BigQuery Warehouse', kind: 'analytics', tech: 'BigQuery', provider: 'gcp', group: 'data', color: 'blue' },
            { id: 'causal', label: 'Causal Lift Engine', kind: 'ai', tech: 'CausalPy / EconML', provider: 'gcp', group: 'engines', color: 'teal' },
            { id: 'adk', label: 'Google ADK & MCP Agent', kind: 'ai', tech: 'Google ADK', provider: 'gcp', group: 'engines', color: 'purple' },
            { id: 'roi_ui', label: 'Incremental ROI Audit', kind: 'client', tech: 'React', group: 'ui', color: 'blue' },
          ],
          edges: [
            { from: 'eps', to: 'bq', label: 'ticketing feeds' },
            { from: 'pos', to: 'bq', label: 'spend telemetry' },
            { from: 'bq', to: 'causal', label: 'daily signals' },
            { from: 'bq', to: 'adk', label: 'MCP SQL' },
            { from: 'causal', to: 'roi_ui', label: '95% CI lift' },
            { from: 'adk', to: 'roi_ui', label: 'renewal memo' },
            { from: 'nonexistent', to: 'bq', label: 'should be stripped' },
          ],
        },
        {
          title: 'Global Records Group Ecosystem',
          subtitle: '9-entity value chain and the missing causal ROI link',
          diagram_type: 'architecture',
          direction: 'LR',
          groups: [
            { id: 'content', label: 'Content & Talent', kind: 'system', color: 'gray' },
            { id: 'live', label: 'Live Destinations', kind: 'system', color: 'orange' },
            { id: 'brand', label: 'Brand Monetization', kind: 'system', color: 'blue' },
          ],
          nodes: [
            { id: 'gr', label: 'Global Records', kind: 'service', group: 'content' },
            { id: 'nibiru', label: 'NIBIRU Resort', kind: 'system', group: 'live' },
            { id: 'wbt', label: 'WBT Talent Agency', kind: 'service', group: 'brand' },
          ],
          edges: [
            { from: 'gr', to: 'nibiru' },
            { from: 'nibiru', to: 'wbt' },
            { from: 'wbt', to: 'gr', label: 'Missing Link: Causal ROI Proof', style: 'dashed' },
          ],
          summary: 'Nine-entity conglomerate spanning recorded music, live destinations, and brand sponsorships.',
        },
      ],
      deck: {
        title: 'Hackstage AI — STAGEPROOF Battle Plan',
        theme: 'midnight',
        slides: [
          { id: 'title', layout: 'title', title: 'STAGEPROOF: Winning Hackstage AI', subtitle: 'Challenge 03 · Brand Partnerships' },
          {
            id: 'kpis',
            layout: 'kpis',
            title: 'Headline Strategic Benchmarks',
            metrics: [
              { label: 'Top Challenge Score', value: '9.49/10', widget_id: 'top_score' },
              { label: 'Peak Festival Ticket', value: '529 RON', widget_id: 'max_ticket' },
            ],
          },
          {
            id: 'scorecard_slide',
            layout: 'chart',
            title: 'Brand Partnerships leads all five tracks at 9.49/10',
            widget_id: 'scorecard_stack',
          },
          {
            id: 'closing',
            layout: 'closing',
            title: 'Immediate Next Steps',
            takeaways: ['Recruit 3-4 person squad', 'Deploy Cloud Run proof-of-work', 'Submit before Dec 3'],
          },
        ],
      },
      chapters: [],
    };

    const built = await buildProjectFromResearch(parsed, blueprint);

    // 1. Broken SQL widget was safely dropped & KPI row rebalanced from 3→2 (colSpan 6 each)
    expect(built.summary.tablesCount).toBe(2);
    expect(built.summary.widgetsCount).toBe(4);
    expect(built.summary.boardCount).toBe(1);
    expect(built.summary.diagramsCount).toBe(2);
    expect(built.summary.pagesCount).toBe(2);
    expect(built.summary.warnings.some((w) => w.includes('Broken Query'))).toBe(true);

    const page1 = built.project.workspace!.pages[0];
    const page2 = built.project.workspace!.pages[1];
    expect(page1.view).toBe('dashboard');
    expect(page2.view ?? 'diagram').toBe('diagram');
    expect(page1.scene.dashboard?.widgets[0].colSpan).toBe(6);
    expect(page1.scene.dashboard?.widgets[1].colSpan).toBe(6);

    // 2. Both diagrams were laid out cleanly by ELK with finite coordinates and invalid edges stripped
    expect(page1.scene.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    expect(page1.scene.edges.length).toBe(6);
    expect(page2.scene.nodes.length).toBe(3);

    // 3. Deck chart slide bound to widget_id was populated with real SQL results
    const chartSlide = page1.scene.deck?.slides.find((s) => s.id === 'scorecard_slide');
    expect(chartSlide?.chart?.categories).toHaveLength(5);
    expect(chartSlide?.chart?.categories[0]).toContain('Brand Partnerships');

    // 4. Docs book preserved Executive Insights + all source sections + Works Cited
    expect(page1.scene.blocks[0].id).toBe('executive_insights');
    expect(page1.scene.blocks.some((b) => b.title?.includes('Deep Dive into NIBIRU'))).toBe(true);
    expect(page1.scene.blocks[page1.scene.blocks.length - 1].id).toBe('citations');

    // 5. Full IndexedDB ProjectStore + SQLite restore round-trip
    const store = await openProjectStore(new IDBFactory());
    const savedMeta = await store.createProject(built.project);
    const loadedWs = await store.loadWorkspace(savedMeta.id);
    const loadedTables = await store.listTables(savedMeta.id);
    expect(loadedWs?.pages).toHaveLength(2);
    expect(loadedTables).toHaveLength(2);

    const reopened = new Workspace(loadedWs);
    expect(reopened.view).toBe('dashboard');

    setProjectScope({ projectId: savedMeta.id, name: savedMeta.name, brief: savedMeta.brief, sources: savedMeta.sources }, {});
    const restored = await restoreProjectTables(loadedTables);
    expect(restored.failed).toEqual([]);
    expect(restored.restored.sort()).toEqual(['challenge_scorecard', 'festival_pricing_2027']);

    const q = await executeSqlQuery('SELECT challenge, total_score FROM challenge_scorecard ORDER BY total_score DESC LIMIT 1');
    expect(q.ok).toBe(true);
    expect(q.rows[0]).toEqual(['03 · Brand Partnerships', 9.49]);
    setProjectScope(null, {});
  });

  it('builds a clean offline fallback project from the real .docx without Gemini', async () => {
    const parsed = await parseDocx(readFileSync(SAMPLE_DOCX_PATH), 'Hackstage AI Winning Strategy.docx');
    const fallback = buildFallbackResearchBlueprint(parsed);
    const built = await buildProjectFromResearch(parsed, fallback);

    expect(built.summary.tablesCount).toBe(4); // research_sections + 3 docx tables
    expect(built.summary.widgetsCount).toBeGreaterThanOrEqual(4);
    expect(built.summary.diagramsCount).toBe(1);
    expect(built.summary.slidesCount).toBeGreaterThanOrEqual(4);
    expect(built.summary.citationsCount).toBeGreaterThanOrEqual(45);
    expect(built.summary.warnings).toEqual([]);
  });
});
