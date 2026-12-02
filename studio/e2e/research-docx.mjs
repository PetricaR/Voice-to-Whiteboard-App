/**
 * Deep Research (.docx) project import in a real browser:
 *   - Opens "From research (.docx)" on the Projects Home screen
 *   - Uploads `../research/Hackstage AI Winning Strategy.docx`
 *   - Verifies instant preview (title, sections, tables, 4 embedded visual thumbnails, citations)
 *   - Runs extraction & project build (mocked /api/research/extract by default for fast CI;
 *     pass `--live` to hit the real Gemini API on the running studio server)
 *   - Verifies the built project opens on its Live SQL Dashboard with live queried KPIs & charts,
 *     and that Board, Deck, Diagrams (Page 1 & Page 2), and Docs (all chapters + citations) render cleanly.
 *
 *   npm run dev   (in another terminal)
 *   node e2e/research-docx.mjs [outDir] [--live]
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const live = args.includes('--live');
const out = args.find((a) => !a.startsWith('--')) ?? 'e2e/screens';
const url = process.env.STUDIO_URL ?? 'http://127.0.0.1:5173/';
const rootDir = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sampleDocx = resolve(rootDir, 'research/Hackstage AI Winning Strategy.docx');

if (!existsSync(sampleDocx)) {
  console.error(`Sample .docx not found at ${sampleDocx}`);
  process.exit(1);
}

const MOCK_BLUEPRINT = {
  model: 'gemini-3.8-flash',
  blueprint: {
    projectName: 'STAGEPROOF: Hackstage AI Strategy',
    brief: 'Challenge 03 · Brand Partnerships winning plan: agentic causal attribution & 2027 sponsorship yield pricing for Global Records Group & NIBIRU.',
    headline: 'Win Challenge 03 (9.49/10) by turning NIBIRU cashless POS and WBT creators into verifiable CFO-grade causal ROI.',
    keyInsights: [
      { title: 'Brand Partnerships Wins #1', metric: '9.49 / 10', category: 'Strategy', summary: 'Outscores Live & Festivals (9.18) by +0.31 via unique causal attribution moat.' },
      { title: 'Season Expands Under Fiscal Squeeze', metric: '74 days / 40% tax', category: 'Economics', summary: 'NIBIRU expands 39.6% while 40% of ticket revenue goes to taxes and levies.' },
      { title: 'Uniform EPS Installment Spread', metric: '+10.0%', category: 'Pricing', summary: 'All six 2027 festivals apply an exact +10.0% financing premium on installments.' },
    ],
    tables: [
      {
        name: 'ecosystem_kpis',
        description: 'Headline 2026–2027 NIBIRU & Global Records Group benchmarks',
        columns: [
          { name: 'metric_id', type: 'TEXT' },
          { name: 'metric_name', type: 'TEXT' },
          { name: 'value_numeric', type: 'REAL' },
        ],
        rows: [
          ['visits_2026', '2026 Ecosystem Visits', 2600000],
          ['season_days_2027', '2027 Season Length', 74],
          ['ticket_tax_drag', 'Ticket Tax & Levy Drag', 40],
          ['influencer_market', 'RO Influencer Market', 121000000],
        ],
      },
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
      {
        name: 'promenade_ladder_2027',
        description: '2027 Promenade dynamic pricing ladder steps (RON)',
        columns: [
          { name: 'step_order', type: 'INTEGER' },
          { name: 'milestone', type: 'TEXT' },
          { name: 'price_ron', type: 'REAL' },
        ],
        rows: [
          [1, 'Now', 10],
          [2, 'Step 2', 11],
          [3, 'Step 3', 12],
          [4, 'Jan 1', 13],
          [5, 'Step 5', 14],
          [6, 'Step 6', 15],
          [7, 'Apr 1', 17],
          [8, 'Step 8', 19],
          [9, 'Step 9', 23],
          [10, 'Jul 1', 25],
          [11, 'Step 11', 30],
          [12, 'Jul 24', 35],
        ],
      },
    ],
    dashboard: {
      title: 'STAGEPROOF Commercial & Scorecard Command Center',
      subtitle: 'Live SQL over Hackstage AI challenge scores and NIBIRU 2027 economics',
      widgets: [
        { id: 'kpi_visits', title: '2026 Ecosystem Visits', kind: 'kpi', sql: "SELECT value_numeric FROM ecosystem_kpis WHERE metric_id = 'visits_2026'", format: 'compact', col_span: 3, color: 'blue', explanation: '2M NIBIRU + 600K Beach, Please! organizer-reported visits.' },
        { id: 'kpi_days', title: '2027 Season Length', kind: 'kpi', sql: "SELECT value_numeric FROM ecosystem_kpis WHERE metric_id = 'season_days_2027'", format: 'number', unit: 'Days', col_span: 3, color: 'teal', explanation: '+39.6% expansion from 53 operating days in 2026.' },
        { id: 'kpi_tax', title: 'Ticket Tax & Levy Drag', kind: 'kpi', sql: "SELECT value_numeric FROM ecosystem_kpis WHERE metric_id = 'ticket_tax_drag'", format: 'percent', col_span: 3, color: 'red', explanation: '80 RON of every 200 RON ticket goes to taxes and mandatory levies.' },
        { id: 'kpi_mkt', title: 'RO Influencer Market', kind: 'kpi', sql: "SELECT value_numeric FROM ecosystem_kpis WHERE metric_id = 'influencer_market'", format: 'currency_eur', col_span: 3, color: 'purple', explanation: '2026 Romania influencer marketing sector (+8% YoY, slowing from +12%).' },
        { id: 'chart_scorecard', title: 'Weighted Challenge Scorecard (0–10)', kind: 'stacked_bar', sql: 'SELECT challenge, commercial_urgency, technical_moat, jury_resonance, feasibility_24h FROM challenge_scorecard ORDER BY total_score DESC', x_field: 'challenge', y_fields: ['commercial_urgency', 'technical_moat', 'jury_resonance', 'feasibility_24h'], col_span: 6, color: 'blue', explanation: 'Weighted evaluation across 4 decision criteria.' },
        { id: 'chart_pricing', title: '2027 Festival Pricing: Full vs Installment', kind: 'grouped_bar', sql: 'SELECT festival, full_price_ron, installment_total_ron FROM festival_pricing_2027 ORDER BY full_price_ron DESC', x_field: 'festival', y_fields: ['full_price_ron', 'installment_total_ron'], unit: 'RON', col_span: 6, color: 'teal', explanation: 'Uniform +10.0% EPS installment spread across all six 2027 festivals.' },
        { id: 'chart_ladder', title: '2027 Promenade Dynamic Pricing Ladder', kind: 'line', sql: 'SELECT milestone, price_ron FROM promenade_ladder_2027 ORDER BY step_order ASC', x_field: 'milestone', y_fields: ['price_ron'], unit: 'RON', col_span: 12, color: 'blue', chart_config: { curve_type: 'step' }, explanation: 'Summer acceleration from 17 to 35 RON (+106%).' },
      ],
    },
    boardWidgets: [
      { id: 'board_spread', title: 'EPS Financing Spread Check', kind: 'horizontal_bar', sql: 'SELECT festival, ROUND((installment_total_ron - full_price_ron) * 100.0 / full_price_ron, 2) AS spread_pct FROM festival_pricing_2027 ORDER BY spread_pct DESC', format: 'percent', asked_as: 'Is the EPS installment financing spread uniform across all 2027 festivals?', insight: 'Every 2027 festival charges an exact +10.0% installment spread over cash price.' },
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
          { id: 'sso', label: 'QR & App SSO', kind: 'external', group: 'signals' },
          { id: 'wbt_data', label: 'WBT Creator Data', kind: 'external', group: 'signals' },
          { id: 'bq', label: 'BigQuery Warehouse', kind: 'analytics', tech: 'BigQuery', provider: 'gcp', group: 'data', color: 'blue' },
          { id: 'causal', label: 'Causal Lift Engine', kind: 'ai', tech: 'CausalPy / EconML', provider: 'gcp', group: 'engines', color: 'teal' },
          { id: 'forecast', label: '2027 Yield Forecaster', kind: 'ai', tech: 'LightGBM / Chronos-2', provider: 'gcp', group: 'engines', color: 'teal' },
          { id: 'adk', label: 'Google ADK & MCP Agent', kind: 'ai', tech: 'Google ADK', provider: 'gcp', group: 'engines', color: 'blue' },
          { id: 'roi_ui', label: 'Incremental ROI Audit', kind: 'client', tech: 'React', group: 'ui', color: 'blue' },
          { id: 'sim_ui', label: 'Sponsorship Mix Simulator', kind: 'client', tech: 'React', group: 'ui', color: 'blue' },
          { id: 'deck_ui', label: 'Auto CMO Pitch Deck', kind: 'document', tech: 'Cloud Run', provider: 'gcp', group: 'ui', color: 'blue' },
        ],
        edges: [
          { from: 'eps', to: 'bq' },
          { from: 'pos', to: 'bq' },
          { from: 'sso', to: 'bq' },
          { from: 'wbt_data', to: 'bq' },
          { from: 'bq', to: 'causal' },
          { from: 'bq', to: 'forecast' },
          { from: 'bq', to: 'adk' },
          { from: 'causal', to: 'roi_ui' },
          { from: 'forecast', to: 'sim_ui' },
          { from: 'adk', to: 'deck_ui' },
        ],
      },
      {
        title: 'Global Records Group Ecosystem',
        subtitle: 'Conglomerate value chain & causal ROI gap',
        diagram_type: 'architecture',
        direction: 'LR',
        groups: [
          { id: 'content', label: 'Content & Talent', kind: 'system', color: 'gray' },
          { id: 'live', label: 'Live Destinations', kind: 'system', color: 'orange' },
          { id: 'monetization', label: 'Brand Monetization', kind: 'system', color: 'blue' },
        ],
        nodes: [
          { id: 'gr', label: 'Global Records', kind: 'service', group: 'content' },
          { id: 'honua', label: 'Honua Music Group', kind: 'service', group: 'content' },
          { id: 'selly', label: 'Selly Media Network', kind: 'service', group: 'content' },
          { id: 'vidra', label: 'Vidra Productions', kind: 'service', group: 'content' },
          { id: 'nibiru', label: 'NIBIRU Resort', kind: 'system', group: 'live', color: 'orange' },
          { id: 'bp', label: 'Beach, Please!', kind: 'system', group: 'live', color: 'orange' },
          { id: 'wbt', label: 'WBT Talent Agency', kind: 'service', group: 'monetization', color: 'blue' },
          { id: 'drop', label: 'The Drop Special Projects', kind: 'service', group: 'monetization', color: 'blue' },
          { id: 'sponsors', label: 'Resort Sponsorships', kind: 'service', group: 'monetization', color: 'blue' },
        ],
        edges: [
          { from: 'gr', to: 'nibiru' },
          { from: 'honua', to: 'nibiru' },
          { from: 'selly', to: 'bp' },
          { from: 'vidra', to: 'bp' },
          { from: 'nibiru', to: 'wbt' },
          { from: 'nibiru', to: 'drop' },
          { from: 'bp', to: 'sponsors' },
          { from: 'sponsors', to: 'gr', label: 'Missing Link: Causal ROI Proof', style: 'dashed' },
        ],
        summary: 'Maps all 9 Global Records Group entities and highlights the missing causal ROI feedback loop.',
      },
    ],
    deck: {
      title: 'STAGEPROOF: Winning Hackstage AI',
      subtitle: 'Challenge 03 · Brand Partnerships',
      theme: 'midnight',
      slides: [
        { id: 'title', layout: 'title', kicker: 'Hackstage AI', title: 'STAGEPROOF: Causal Sponsorship Yield OS', subtitle: 'Turning NIBIRU 2.6M visits into verifiable CFO-grade ROI' },
        { id: 'kpis', layout: 'kpis', kicker: 'Market Reality', title: '40% ticket tax drag makes brand sponsorships the margin engine', metrics: [{ label: '2026 Visits', value: '2.6M', widget_id: 'kpi_visits' }, { label: '2027 Season', value: '74 Days', widget_id: 'kpi_days' }, { label: 'Ticket Tax', value: '40.0%', widget_id: 'kpi_tax' }, { label: 'RO Influencer Mkt', value: '€121M', widget_id: 'kpi_mkt' }] },
        { id: 'scorecard', layout: 'chart', kicker: 'Track Selection', title: 'Challenge 03 leads at 9.49/10 across four weighted criteria', widget_id: 'chart_scorecard' },
        { id: 'pricing', layout: 'chart', kicker: 'NIBIRU 2027', title: 'EPS installment plans add a uniform +10.0% financing spread', widget_id: 'chart_pricing' },
        { id: 'closing', layout: 'closing', kicker: 'Action Plan', title: 'Immediate path to December 8', takeaways: ['Finalize 3–4 person squad', 'Deploy proof-of-work before Dec 3', 'Demo live Causal Audit + 2027 Deal Simulator'] },
      ],
    },
    chapters: [],
    buildSpec: {
      productName: 'STAGEPROOF',
      objective: 'Agentic causal attribution and 2027 sponsorship yield pricing engine for Global Records Group & NIBIRU.',
      targetUsers: 'Festival organizers, brand partnership teams, and enterprise sponsors',
      architectureSummary: 'BigQuery telemetry warehouse feeding CausalPy uplift models, LightGBM yield forecaster, and a Google ADK pitch-deck agent on Cloud Run.',
      modules: [
        { name: 'Causal Lift Engine', purpose: 'Compute incremental sponsor ROI with synthetic control & GeoLift', tech: ['Python', 'CausalPy', 'BigQuery'], deliverables: ['Uplift scorer API', 'CFO ROI verification report'] },
        { name: '2027 Sponsorship Simulator', purpose: 'Model dynamic pricing ladders and bundle yields across all 6 NIBIRU festivals', tech: ['LightGBM', 'FastAPI', 'React'], deliverables: ['Interactive simulator UI', 'Sensitivity table generator'] },
      ],
      techStack: ['Cloud Run', 'BigQuery', 'Vertex AI', 'Google ADK', 'React'],
      dataModels: ['ecosystem_kpis', 'challenge_scorecard', 'festival_pricing_2027', 'promenade_ladder_2027'],
      milestones: ['Phase 1: Telemetry & BigQuery schema', 'Phase 2: Causal attribution engine', 'Phase 3: Live CMO pitch simulator'],
      guardrails: ['Anonymized cashless RFID hashes (GDPR)', 'Strict read-only SQL queries'],
      suggestedRepoName: 'stage-proof',
    },
  },
};

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const failures = [];
const errors = [];
function check(ok, what) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));

  // Always mock /api/github/* in automated E2E so tests never mutate real GitHub repositories
  const githubSyncRequests = [];
  await page.route('**/api/github/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ authenticated: true, login: 'PetricaR', name: 'Radan Petrica', method: 'gh-cli', canCreateRepo: true }),
    });
  });
  await page.route('**/api/github/repo**', async (route) => {
    const reqUrl = new URL(route.request().url());
    const repo = reqUrl.searchParams.get('repo') ?? '';
    const isExisting = /stage-proof$/i.test(repo.replace(/\.git$/i, ''));
    const cleanName = repo.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').split('/').pop() || 'stage-proof';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        exists: isExisting,
        owner: 'PetricaR',
        name: cleanName,
        fullName: `PetricaR/${cleanName}`,
        url: `https://github.com/PetricaR/${cleanName}`,
        ...(isExisting ? { private: true, defaultBranch: 'main', description: 'STAGEPROOF' } : {}),
      }),
    });
  });
  await page.route('**/api/github/sync', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    githubSyncRequests.push(payload);
    const isExisting = /stage-proof$/i.test(String(payload.repo || '').replace(/\.git$/i, ''));
    const cleanName = String(payload.repo || 'stage-proof').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').split('/').pop() || 'stage-proof';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        created: !isExisting,
        repo: `PetricaR/${cleanName}`,
        url: `https://github.com/PetricaR/${cleanName}`,
        branch: payload.branch || 'main',
        visibility: payload.visibility || 'private',
        commitSha: '9f8e7d6c5b4a3210',
        commitUrl: `https://github.com/PetricaR/${cleanName}/commit/9f8e7d6c5b4a3210`,
        filesSynced: Array.isArray(payload.files) ? payload.files.length : 0,
      }),
    });
  });

  if (!live) {
    await page.route('**/api/live/status', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ configured: true, auth: { required: false } }) });
    });
    await page.route('**/api/research/extract', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_BLUEPRINT) });
    });
  }

  // First start opens "My first project" -> navigate to Home (All projects)
  await page.goto(url);
  await page.waitForSelector('.voice-dock');
  await page.click('.project-switcher');
  await Promise.all([
    page.waitForURL((u) => !new URL(u).searchParams.has('project')),
    page.getByRole('menuitem', { name: 'All projects' }).click(),
  ]);
  await page.waitForSelector('.home-bar');

  // Open "From research (.md)" dialog
  await page.getByRole('button', { name: /From research/i }).click();
  await page.waitForSelector('.research-dialog[open]');

  // Test uploading a Markdown (.md) file with table, citations & inline base64 visual
  const sampleMd = [
    '# Hackstage AI — STAGEPROOF Strategy',
    '',
    'Enter **Challenge 03 · Brand Partnerships** and build STAGEPROOF<sup>1</sup>.',
    '',
    '## Weighted Scorecard',
    '',
    '| Challenge | Score | Rank |',
    '| --- | --- | --- |',
    '| 03 · Brand Partnerships | 9.49 | #1 |',
    '| 04 · Live & Festivals | 9.18 | #2 |',
    '',
    '#### Works cited',
    '',
    '1. [HACKSTAGE AI](https://hackstage.ai/)',
    '2. [NIBIRU Official](https://nibiru.net/)',
  ].join('\n');
  await page.locator('.research-dialog input[type="file"]').setInputFiles({
    name: 'hackstage-strategy.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from(sampleMd, 'utf8'),
  });
  await page.waitForSelector('.research-preview');
  const mdPreviewText = await page.locator('.research-preview').textContent();
  check(mdPreviewText?.includes('Hackstage AI — STAGEPROOF Strategy'), 'uploaded .md file parses title cleanly');
  check(mdPreviewText?.includes('1 table'), 'uploaded .md file extracts Markdown pipe table');
  check(mdPreviewText?.includes('2 cited sources'), 'uploaded .md file extracts Works Cited links');
  await page.getByRole('button', { name: /Change source/i }).click();

  // Test switching to Paste Markdown tab and back to Upload .md file
  await page.getByRole('tab', { name: /Paste Markdown/i }).click();
  await page.waitForSelector('.research-paste-box textarea');
  await page.fill('.research-paste-box textarea', '# Quick Pasted Research\n\n## Findings\n\n| Metric | Value |\n| --- | --- |\n| Revenue | 50 |\n');
  await page.getByRole('button', { name: /Preview structure/i }).click();
  await page.waitForSelector('.research-preview');
  check((await page.locator('.research-preview').textContent())?.includes('Quick Pasted Research'), 'pasted Markdown parses and previews cleanly');
  await page.getByRole('button', { name: /Change source/i }).click();
  await page.getByRole('tab', { name: /Upload \.md file/i }).click();

  // Upload the real Hackstage AI Winning Strategy.docx (also verifying seamless .docx fallback alongside .md)
  await page.locator('.research-dialog input[type="file"]').setInputFiles(sampleDocx);
  await page.waitForSelector('.research-preview');

  const thumbs = await page.locator('.research-thumb img').count();
  check(thumbs === 4, `preview shows all 4 embedded visual thumbnails (found ${thumbs})`);
  const previewText = await page.locator('.research-preview').textContent();
  check(previewText?.includes('3 tables'), 'preview reports 3 structured tables');
  check(previewText?.includes('4 embedded visuals'), 'preview reports 4 embedded visuals');
  check(previewText?.includes('cited sources'), 'preview reports cited sources');

  // Enable GitHub repo sync during research import targeting https://github.com/PetricaR/stage-proof
  await page.locator('.research-github-toggle input[type="checkbox"]').check();
  await page.fill('.research-github-fields input', 'https://github.com/PetricaR/stage-proof');
  await page.screenshot({ path: `${out}/research-1-dialog-preview.png` });

  // Submit extraction & wait for new project URL to load
  const navTimeout = live ? 180_000 : 25_000;
  await Promise.all([
    page.waitForURL((u) => new URL(u).searchParams.has('project'), { timeout: navTimeout }),
    page.locator('.research-dialog button[type="submit"]').click(),
  ]);

  check(githubSyncRequests.length === 1, `research import synced project to GitHub automatically (requests=${githubSyncRequests.length})`);
  const initialSyncedPaths = (githubSyncRequests[0]?.files ?? []).map((f) => f.path);
  check(initialSyncedPaths.includes('README.md') && initialSyncedPaths.includes('AGENT_PROMPT.md'), 'synced bundle includes tailored README.md & AGENT_PROMPT.md');
  check(initialSyncedPaths.includes('spec/PROJECT_BUILD_SPEC.md'), 'synced bundle includes spec/PROJECT_BUILD_SPEC.md');
  check(initialSyncedPaths.some((p) => p.startsWith('data/') && p.endsWith('.csv')), 'synced bundle includes CSV datasets under data/');

  // Verify Live SQL Dashboard renders cleanly with real queried data (zero error cards)
  await page.waitForSelector('.widget-card-shell', { timeout: 20_000 });
  await page.waitForTimeout(800);
  const dashCards = await page.locator('.widget-card-shell').count();
  const dashErrors = await page.locator('.widget-error').count();
  check(dashCards >= 5, `built project opens on Live SQL Dashboard with >= 5 cards (found ${dashCards})`);
  check(dashErrors === 0, `zero SQL error cards on the built dashboard (found ${dashErrors})`);
  await page.screenshot({ path: `${out}/research-2-dashboard.png` });

  // Switch to Deck surface
  await page.locator('.surface-pill', { hasText: 'Deck' }).click();
  await page.waitForSelector('.deck-stage', { timeout: 10_000 });
  await page.waitForTimeout(400);
  const slideThumbs = await page.locator('.deck-thumb').count();
  check(slideThumbs >= 5, `Deck surface renders >= 5 slides (found ${slideThumbs})`);
  await page.screenshot({ path: `${out}/research-3-deck.png` });

  // Switch to Diagram surface (Page 1)
  await page.locator('.surface-pill', { hasText: 'Diagram' }).click();
  await page.waitForSelector('.react-flow__node', { timeout: 10_000 });
  await page.waitForTimeout(500);
  const p1Nodes = await page.locator('.react-flow__node').count();
  check(p1Nodes >= 6, `Page 1 Diagram renders >= 6 nodes (found ${p1Nodes})`);
  await page.screenshot({ path: `${out}/research-4-diagram.png` });

  // Switch to Docs surface
  await page.locator('.surface-pill', { hasText: 'Docs' }).click();
  await page.waitForSelector('.doc-view', { timeout: 10_000 });
  await page.waitForTimeout(400);
  const docText = await page.locator('.doc-view').textContent();
  check(docText?.includes('Executive Insights'), 'Docs includes Executive Insights chapter');
  check(docText?.includes('Product & Engineering Build Plan'), 'Docs includes Product & Engineering Build Plan chapter');
  check(docText?.includes('Works Cited'), 'Docs includes Works Cited chapter');
  await page.screenshot({ path: `${out}/research-5-docs.png` });

  // Verify TopBar GitHub chip shows linked repo ("stage-proof") and open GitHub Sync dialog
  const topbarGhText = await page.locator('.topbar-github-btn').textContent();
  check(topbarGhText?.includes('stage-proof'), `TopBar displays linked GitHub repo chip (got "${topbarGhText?.trim()}")`);
  await page.locator('.topbar-github-btn').click();
  await page.waitForSelector('.github-dialog[open]');
  await page.waitForSelector('.github-repo-status.exists');
  await page.locator('.github-files-toggle').click();
  await page.waitForSelector('.github-files-list');
  await page.screenshot({ path: `${out}/research-7-github-existing.png` });

  // Test switching to a brand-new repo name -> detects missing repo & auto-creates on submit
  await page.fill('.github-repo-row input', 'stage-proof-v2');
  await page.waitForSelector('.github-repo-status.create');
  const submitLabel = await page.locator('.github-dialog button[type="submit"]').textContent();
  check(submitLabel?.includes('Create repo & sync'), `GitHub dialog offers "Create repo & sync" for new repo (got "${submitLabel?.trim()}")`);
  await page.locator('.github-dialog button[type="submit"]').click();
  await page.waitForSelector('.github-sync-success');
  const successText = await page.locator('.github-sync-success').textContent();
  check(successText?.includes('Created repository & synced!'), 'GitHub dialog confirms new repo creation & sync');
  await page.screenshot({ path: `${out}/research-8-github-created.png` });
  await page.locator('.github-dialog .dialog-actions .text-btn').click();
  await page.waitForSelector('.github-dialog[open]', { state: 'detached' });

  // Switch to Page 2 (Ecosystem Diagram) if present
  const pageTabs = await page.locator('.page-tab:not(.doc-tab)').count();
  check(pageTabs >= 2, `multi-page workspace includes Page 2 diagram tab (found ${pageTabs})`);
  if (pageTabs >= 2) {
    await page.locator('.page-tab:not(.doc-tab)').nth(1).locator('.tab-main').click();
    await page.waitForSelector('.react-flow__node', { timeout: 10_000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/research-6-page2-ecosystem.png` });
  }

  check(errors.length === 0, `no browser console/page errors (${errors.length ? errors.join('; ') : 'clean'})`);
} finally {
  await browser.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log('\nAll research .docx E2E checks passed!');
