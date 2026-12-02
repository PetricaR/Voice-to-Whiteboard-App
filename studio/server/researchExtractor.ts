/**
 * Server-side multimodal Gemini extractor for Markdown (`.md`) and `.docx`
 * research reports (especially Gemini Deep Research exports).
 *
 * Keeps the Gemini API key strictly on the server (never sent to the browser).
 * Sends BOTH the structured Markdown/tables AND any embedded figure/chart/diagram
 * PNG/JPEG images to Gemini's multimodal `generateContent` endpoint, returning
 * a rich `ResearchProjectBlueprint` ready to materialize into a complete Voice
 * Whiteboard Studio project (SQLite tables, Live SQL Dashboard, Exploratory
 * Board, Architecture Diagrams, Executive Slide Deck, and Docs).
 */
import type {
  ResearchExtractRequest,
  ResearchExtractResponse,
  ResearchProjectBlueprint,
} from '../src/projects/researchTypes.ts';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_RESEARCH_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
] as const;

const MAX_PROMPT_CHARS = 110_000;
const MAX_IMAGES = 10;
const MAX_SINGLE_IMAGE_B64 = 4_500_000; // ~3.3 MB binary per image
const MAX_TOTAL_IMAGE_B64 = 14_000_000; // ~10.5 MB total binary
const REQUEST_TIMEOUT_MS = 180_000;

export class ResearchExtractError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ResearchExtractError';
  }
}

export interface ExtractResearchOptions {
  apiKey: string;
  models?: readonly string[];
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: (message: string) => void;
}

const SYSTEM_PROMPT = `You are a Principal Data Architect, Strategy Consultant, and Information Designer for Voice Whiteboard Studio.
Your mission is to analyze a complete research document (typically a Markdown .md file from Gemini Deep Research or Google Docs, or a .docx export), INCLUDING ANY EMBEDDED VISUAL IMAGES (charts, KPI cards, scorecards, architecture diagrams, ecosystem maps, pricing ladders, flowcharts), extract ALL insights without omitting critical findings, and design a complete, interactive, multi-surface Studio Project in strict JSON.

CRITICAL MULTIMODAL EXTRACTION RULES:
1. READ EVERY EMBEDDED IMAGE CAREFULLY. Embedded images in Gemini Deep Research exports frequently contain exact quantitative data (e.g., weighted scorecards, pricing tables, step ladders, KPI callouts, financial breakdowns) AND complete system/business architecture diagrams that are NOT repeated verbatim in prose.
   - Transcribe exact numbers, labels, series, and categories from every chart/infographic into queryable SQLite tables.
   - Transcribe exact groups, nodes, labels, technologies, and directed edges from every architecture/ecosystem diagram image into the "diagrams" array.
2. DESIGN CLEAN, QUERYABLE SQLITE TABLES ("tables"):
   - Create 3 to 8 normalized SQLite tables (snake_case names) capturing ALL quantitative datasets, benchmarks, scorecards, timelines, pricing ladders, operational matrices, and structured tables from BOTH the prose/docx tables AND the embedded chart images.
   - Use ONLY SQLite types: "TEXT", "INTEGER", or "REAL".
   - NEVER put currency symbols, commas, units, or "%" signs inside INTEGER/REAL cells. Store clean numbers:
     * Percentages: store percentage points (e.g. 40 for 40%, 9.5 for 9.5%, NOT 0.40) so format "percent" renders "40.0%".
     * Currencies: store full base units (e.g. 50000000 for €50M, 121000000 for €121M, 10000 for €10K) when using format "currency_eur"/"currency_usd"/"currency_gbp", OR store raw values (e.g. 529) with format "number" and unit "RON".
     * Counts: store full numbers (e.g. 2600000 for 2.6M) with format "compact" -> "2.6M".
   - Keep a dedicated "key_metrics" or benchmark table if there are headline KPIs from prose/infographics so every KPI widget on the dashboard runs real SQL!
3. DESIGN A LIVE SQL DASHBOARD ("dashboard"):
   - Every widget MUST run valid, read-only SQLite SELECT SQL referencing ONLY the exact table and column names declared in your "tables" array.
   - Double-check every single SQL query for SQLite compatibility (NO PostgreSQL/BigQuery functions like DATE_TRUNC, SAFE_DIVIDE, ILIKE, STRING_AGG; use standard SQLite: SELECT, WHERE, GROUP BY, ORDER BY, ROUND, SUM, AVG, COUNT, CASE WHEN, LIMIT).
   - Pack the 12-column Bento grid cleanly (each row's col_span sums to 12; allowed col_span: 3, 4, 6, 8, 12):
     * Row 1: 3 or 4 KPI cards (col_span 4 each for 3 KPIs, or col_span 3 each for 4 KPIs) showing the single most important headline metrics!
     * Next rows: 3 to 6 rich visual charts matching the exact data shapes:
       - "stacked_bar" or "horizontal_bar" for weighted scorecards / ranked comparisons (use wide multi-column SELECT with x_field + y_fields for multi-series stacks!)
       - "grouped_bar" for side-by-side comparisons (e.g. Full Price vs Installment Total)
       - "line" or "area" for progressions/timelines/pricing ladders (set chart_config: { curve_type: "step" } for step ladders!)
       - "donut" or "bar" for category shares / breakdowns
       - "table" (col_span 12) for rich operational/strategic matrices or roadmaps
   - Include 1 optional select filter ONLY if a table has a clean categorical filter column and the widget SQL includes "WHERE (:param = 'ALL' OR col = :param)".
   - Valid widget kinds: kpi, bar, column, grouped_bar, stacked_bar, horizontal_bar, line, area, combo, donut, pie, funnel, scatter, radar, gauge, waterfall, table.
   - Valid formats: number, currency_usd, currency_eur, currency_gbp, percent, compact, ms, bytes, raw.
   - OMIT "unit" when format is "percent", "currency_usd", "currency_eur", "currency_gbp", or "ms" (those formats already print %, $, €, £, ms).
   - Order ranked comparison charts (bar, horizontal_bar, grouped_bar, stacked_bar) DESC (largest/top-ranked first), and order time/step progressions (line, area) ASC (earliest first).
   - Valid colors: blue, green, orange, red, purple, teal, pink, yellow, gray.
4. DESIGN EXPLORATORY BOARD CARDS ("boardWidgets"):
   - Add 2 to 4 exploratory insight widgets (tables or deeper cut charts querying your extracted SQLite tables), each with a sharp analytical question ("asked_as") and a concrete data-backed finding ("insight").
5. DESIGN ARCHITECTURE / ECOSYSTEM DIAGRAMS ("diagrams"):
   - Create 1 to 3 diagrams depending on the document:
     * Diagram 1 (Primary on Page 1): the core solution/system/technical architecture (e.g. data sources -> warehouse -> intelligence/AI engines -> user-facing platform/outputs). Use accurate "provider" ("gcp", "aws", "azure", "k8s", "onprem", "generic"), "tech" (e.g. "BigQuery", "Cloud Run", "Vertex AI", "Google ADK", "FastAPI", "React"), and "kind" (service, api, database, cache, queue, storage, function, gateway, loadbalancer, user, client, mobile, external, server, container, ai, analytics, security, network, email, system, component, process, decision, document).
     * Additional diagrams (Page 2+): if the document includes another distinct visual diagram (e.g. an Ecosystem / Business Value Chain / Conglomerate map, or a Workflow / Decision flow), create a dedicated diagram for it too!
   - Every edge "from" and "to" MUST exactly match a node "id" in that diagram. Every node "group" MUST match a group "id" in that diagram. Use concise, readable labels and meaningful edge labels.
6. DESIGN AN EXECUTIVE SLIDE DECK ("deck"):
   - Create 8 to 13 pyramid-structured executive slides ready to present to leadership/judges:
     * Slide 1: "title" (compelling headline & subtitle)
     * Slide 2: "points" (Executive Summary — 3-4 sharpest findings/thesis pillars)
     * Slide 3: "kpis" (3-4 headline metrics with label, value, optional delta/trend/note; bind widget_id when matching a KPI widget!)
     * Slides 4-7: "chart" slides (each with a finding-first headline title, e.g. "Brand Partnerships leads at 9.49/10, edging out Live & Festivals by +0.31", bound via widget_id to a dashboard chart widget AND/OR including clean inline chart data, plus 2-3 crisp takeaways!)
     * Slide 8: "flow" (3-6 step end-to-end architecture or execution flow)
     * Slide 9: "table" (high-impact strategic comparison, bottleneck matrix, team blueprint, or roadmap — max 6 cols, max 8 rows, concise cells!)
     * Slides 10-11: "points" or "statement" (Strategic Plan / Execution Playbook / Plan B / Risks & Mitigations)
     * Final Slide: "closing" (3-4 concrete, prioritized next steps & takeaways)
   - Include rich speaker "notes" on every slide.
   - Theme must be one of: midnight, graphite, forest, ocean, terracotta, berry.
7. SYNTHESIZE EXECUTIVE INSIGHTS ("projectName", "brief", "headline", "keyInsights", "chapters"):
   - "projectName": concise, memorable project title (<= 75 chars).
   - "brief": dense, high-signal project context (<= 480 chars) covering the topic, key numbers, strategic thesis, and goal — Gemini Live will read this on every future voice turn!
   - "keyInsights": 5 to 8 high-signal insights spanning ALL sections AND visual figures (each with title, concrete metric if applicable, category, and 1-2 sentence synthesis).
   - "chapters": 0 to 1 concise cross-cutting synthesis chapter in clean Markdown (e.g. "Risks, Caveats & Action Plan" with "> [!WARNING]" / "> [!TIP]" callouts) — keep it brief and non-repetitive because the Executive Insights summary chapter, Product & Engineering Build Plan chapter, ALL full original source sections, and Works Cited are already preserved automatically in the Docs book!
8. UNDERSTAND WHAT NEEDS TO BE BUILT FOR THE PROJECT ITSELF ("buildSpec"):
   - Treat this research document as the product & engineering brief for building a real software/data/AI project and syncing it to a GitHub repository.
   - Extract:
     * "productName": the concrete product, platform, or system being built (e.g. "STAGEPROOF — Agentic Causal Attribution & Sponsorship Yield OS").
     * "objective": crisp 2-3 sentence engineering & business goal explaining exactly what must be built and what problem it solves.
     * "targetUsers": who uses, operates, or evaluates the built system (e.g. commercial directors, sponsor CMOs, hackathon jury, data scientists).
     * "architectureSummary": concise technical summary of how data flows from ingestion -> storage -> ML/AI intelligence -> user interface / APIs.
     * "modules": 3 to 6 concrete software/ML/AI modules to build — each with "name", "purpose" (what it does & why it matters), "tech" (exact libraries/frameworks/GCP services mentioned in the research), and "deliverables" (concrete endpoints, models, UI views, or artifacts).
     * "techStack": deduplicated list of exact technologies, cloud services, frameworks, and libraries required.
     * "dataModels": concrete tables/schemas/synthetic-twin datasets or feeds the application must ingest or generate.
     * "milestones": ordered implementation phases / sprint schedule (e.g. "Pre-sprint: ...", "Hours 0-2: ...", "Phase 1: ...").
     * "guardrails": critical constraints, caveats, anti-failure rules, privacy/IP checks, or fallback requirements.
     * "suggestedRepoName": clean lowercase kebab-case GitHub repository slug (e.g. "stage-proof").

Return ONLY a single valid JSON object matching this exact top-level shape (no prose outside JSON):
{
  "projectName": "string",
  "brief": "string",
  "headline": "string",
  "buildSpec": {
    "productName": "string",
    "objective": "string",
    "targetUsers": "string",
    "architectureSummary": "string",
    "modules": [{ "name": "string", "purpose": "string", "tech": ["string"], "deliverables": ["string"] }],
    "techStack": ["string"],
    "dataModels": ["string"],
    "milestones": ["string"],
    "guardrails": ["string"],
    "suggestedRepoName": "kebab-case-slug"
  },
  "keyInsights": [{ "title": "string", "summary": "string", "metric": "optional string", "category": "optional string" }],
  "tables": [{ "name": "snake_case", "description": "string", "columns": [{ "name": "snake_case", "type": "TEXT|INTEGER|REAL", "description": "string", "unit": "optional string" }], "rows": [[...]] }],
  "dashboard": {
    "title": "string",
    "subtitle": "string",
    "filters": [{ "id": "string", "label": "string", "param": "snake_case", "kind": "select", "options": ["ALL", "..."], "value": "ALL" }],
    "widgets": [{ "id": "snake_case", "title": "string", "subtitle": "optional string", "kind": "WidgetKind", "sql": "SELECT ...", "x_field": "optional", "y_fields": ["optional"], "series_field": "optional", "format": "ValueFormat", "unit": "optional", "col_span": 4, "color": "blue", "explanation": "string", "chart_config": {} }]
  },
  "boardWidgets": [{ "id": "snake_case", "title": "string", "kind": "WidgetKind", "sql": "SELECT ...", "format": "optional", "unit": "optional", "col_span": 6, "color": "teal", "asked_as": "string", "insight": "string", "explanation": "string" }],
  "diagrams": [{ "title": "string", "subtitle": "string", "diagram_type": "architecture|flowchart|c4|network|generic", "direction": "LR|TB", "groups": [{ "id": "slug", "label": "string", "kind": "system|boundary|cluster|zone|lane|generic", "parent": "optional", "color": "blue" }], "nodes": [{ "id": "slug", "label": "string", "kind": "NodeKind", "tech": "optional", "provider": "gcp|aws|azure|k8s|onprem|generic", "description": "string", "group": "optional group id", "color": "blue" }], "edges": [{ "from": "node id", "to": "node id", "label": "optional", "style": "solid|dashed|dotted", "arrow": "forward|both|none" }], "summary": "optional string" }],
  "deck": {
    "title": "string",
    "subtitle": "string",
    "theme": "midnight|graphite|forest|ocean|terracotta|berry",
    "slides": [{ "id": "slug", "layout": "title|section|kpis|chart|points|flow|table|statement|closing", "kicker": "optional", "title": "string", "subtitle": "optional", "notes": "string", "source": "optional", "widget_id": "optional dashboard widget id", "metrics": [...], "chart": { "type": "column|bar|stacked_column|line|area|donut", "categories": [...], "series": [{ "name": "string", "values": [1,2] }], "format": "optional", "unit": "optional", "highlight_index": 0 }, "points": [{ "title": "string", "text": "string" }], "columns": [...], "rows": [[...]], "takeaways": [...] }]
  },
  "chapters": [{ "id": "slug", "title": "string", "markdown": "string" }]
}`;

export function validateResearchRequest(body: unknown): ResearchExtractRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ResearchExtractError(400, 'bad-request', 'Expected a JSON object describing the parsed research document.');
  }
  const raw = body as Record<string, unknown>;
  const fileName = typeof raw.fileName === 'string' && raw.fileName.trim() ? raw.fileName.trim().slice(0, 180) : 'research.md';
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 300) : fileName;
  const subtitle = typeof raw.subtitle === 'string' && raw.subtitle.trim() ? raw.subtitle.trim().slice(0, 400) : undefined;
  const promptMarkdown = typeof raw.promptMarkdown === 'string' ? raw.promptMarkdown.trim() : '';
  if (!promptMarkdown) {
    throw new ResearchExtractError(400, 'bad-request', 'The uploaded document appears to have no extractable text content.');
  }

  const tables = Array.isArray(raw.tables)
    ? raw.tables.slice(0, 25).flatMap((t: unknown, i: number) => {
        if (!t || typeof t !== 'object') return [];
        const obj = t as Record<string, unknown>;
        const columns = Array.isArray(obj.columns) ? obj.columns.map((c) => String(c ?? '').slice(0, 120)).slice(0, 20) : [];
        const rows = Array.isArray(obj.rows)
          ? obj.rows.slice(0, 120).map((r) => (Array.isArray(r) ? r.slice(0, 20).map((c) => String(c ?? '').slice(0, 600)) : []))
          : [];
        if (columns.length === 0) return [];
        return [{
          index: typeof obj.index === 'number' ? obj.index : i + 1,
          sectionHeading: typeof obj.sectionHeading === 'string' ? obj.sectionHeading.slice(0, 180) : 'Section',
          ...(typeof obj.caption === 'string' && obj.caption.trim() ? { caption: obj.caption.trim().slice(0, 240) } : {}),
          columns,
          rows,
        }];
      })
    : [];

  let totalB64 = 0;
  const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const images = Array.isArray(raw.images)
    ? raw.images.slice(0, MAX_IMAGES).flatMap((img: unknown, i: number) => {
        if (!img || typeof img !== 'object') return [];
        const obj = img as Record<string, unknown>;
        const mimeType = typeof obj.mimeType === 'string' ? obj.mimeType.toLowerCase().trim() : '';
        const base64 = typeof obj.base64 === 'string' ? obj.base64.replace(/\s+/g, '') : '';
        if (!allowedMimes.has(mimeType) || !base64 || base64.length > MAX_SINGLE_IMAGE_B64) return [];
        if (totalB64 + base64.length > MAX_TOTAL_IMAGE_B64) return [];
        totalB64 += base64.length;
        return [{
          index: typeof obj.index === 'number' ? obj.index : i + 1,
          fileName: typeof obj.fileName === 'string' ? obj.fileName.slice(0, 120) : `image_${i + 1}.png`,
          mimeType,
          base64,
          sectionHeading: typeof obj.sectionHeading === 'string' ? obj.sectionHeading.slice(0, 180) : 'Document',
          surroundingText: typeof obj.surroundingText === 'string' ? obj.surroundingText.slice(0, 400) : '',
          ...(typeof obj.altText === 'string' && obj.altText.trim() ? { altText: obj.altText.trim().slice(0, 240) } : {}),
        }];
      })
    : [];

  const sampleCitations = Array.isArray(raw.sampleCitations)
    ? raw.sampleCitations.slice(0, 35).flatMap((c: unknown, i: number) => {
        if (!c || typeof c !== 'object') return [];
        const obj = c as Record<string, unknown>;
        const text = typeof obj.text === 'string' ? obj.text.trim().slice(0, 240) : '';
        if (!text) return [];
        return [{
          index: typeof obj.index === 'number' ? obj.index : i + 1,
          text,
          ...(typeof obj.url === 'string' && /^https?:\/\//i.test(obj.url) ? { url: obj.url.slice(0, 400) } : {}),
        }];
      })
    : [];

  const citationsCount = typeof raw.citationsCount === 'number' && Number.isFinite(raw.citationsCount)
    ? Math.max(0, Math.floor(raw.citationsCount))
    : sampleCitations.length;

  const focusPrompt = typeof raw.focusPrompt === 'string' && raw.focusPrompt.trim()
    ? raw.focusPrompt.trim().slice(0, 600)
    : undefined;

  return {
    fileName,
    title,
    ...(subtitle ? { subtitle } : {}),
    promptMarkdown: promptMarkdown.slice(0, MAX_PROMPT_CHARS),
    tables,
    images,
    citationsCount,
    sampleCitations,
    ...(focusPrompt ? { focusPrompt } : {}),
  };
}

function buildGeminiParts(req: ResearchExtractRequest): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  const headerLines = [
    `SOURCE FILE: ${req.fileName}`,
    `DOCUMENT TITLE: ${req.title}`,
    ...(req.subtitle ? [`SUBTITLE: ${req.subtitle}`] : []),
    `EXTRACTED STATS: ${req.tables.length} structured table(s), ${req.images.length} embedded visual figure(s), ${req.citationsCount} cited source(s).`,
    ...(req.focusPrompt ? [`USER FOCUS INSTRUCTION: ${req.focusPrompt}`] : []),
    '',
    '=== FULL RESEARCH DOCUMENT TEXT ===',
    req.promptMarkdown,
  ];

  if (req.sampleCitations.length > 0) {
    headerLines.push(
      '',
      `=== CITED SOURCES (showing ${req.sampleCitations.length} of ${req.citationsCount}) ===`,
      ...req.sampleCitations.map((c) => `[${c.index}] ${c.text}${c.url ? ` (${c.url})` : ''}`),
    );
  }

  parts.push({ text: headerLines.join('\n') });

  if (req.images.length > 0) {
    parts.push({
      text: '\n=== EMBEDDED VISUAL FIGURES (CHARTS, KPI CARDS & DIAGRAMS) ===\nInspect EVERY image below carefully. Transcribe exact numeric data series from charts/scorecards into SQLite tables + dashboard widgets, and transcribe system/ecosystem diagrams into the diagrams array.',
    });
    for (const img of req.images) {
      parts.push({
        text: `\n--- Embedded Visual #${img.index} (${img.fileName}) · Section: "${img.sectionHeading}"${img.altText ? ` · Alt: ${img.altText}` : ''} ---${img.surroundingText ? `\nContext right before visual: ${img.surroundingText}` : ''}`,
      });
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64,
        },
      });
    }
  }

  parts.push({
    text: '\nNow produce the complete, strictly valid JSON ResearchProjectBlueprint extracting ALL insights from both the text and every embedded visual figure.',
  });

  return parts;
}

/** Parses JSON from Gemini output even if wrapped in code fences or surrounded by whitespace. */
export function parseBlueprintJson(rawText: string): ResearchProjectBlueprint {
  const trimmed = rawText.trim();
  const candidates: string[] = [trimmed];
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let parsed: unknown = null;
  let lastError: unknown = null;
  for (const cand of candidates) {
    try {
      parsed = JSON.parse(cand);
      break;
    } catch (e) {
      lastError = e;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ResearchExtractError(
      502,
      'invalid-output',
      `Gemini returned an unreadable blueprint response (${lastError instanceof Error ? lastError.message : 'not JSON'}). Please try again.`,
    );
  }

  const obj = parsed as Record<string, unknown>;
  const projectName = typeof obj.projectName === 'string' && obj.projectName.trim()
    ? obj.projectName.trim()
    : 'Research Project';
  const brief = typeof obj.brief === 'string' ? obj.brief.trim() : '';
  const headline = typeof obj.headline === 'string' ? obj.headline.trim() : brief;
  const keyInsights = Array.isArray(obj.keyInsights) ? obj.keyInsights : [];
  const tables = Array.isArray(obj.tables) ? obj.tables : [];
  const dashboardRaw = obj.dashboard && typeof obj.dashboard === 'object' && !Array.isArray(obj.dashboard)
    ? (obj.dashboard as Record<string, unknown>)
    : {};
  const boardWidgets = Array.isArray(obj.boardWidgets) ? obj.boardWidgets : [];
  const diagrams = Array.isArray(obj.diagrams) ? obj.diagrams : [];
  const deckRaw = obj.deck && typeof obj.deck === 'object' && !Array.isArray(obj.deck)
    ? (obj.deck as Record<string, unknown>)
    : {};
  const chapters = Array.isArray(obj.chapters) ? obj.chapters : [];
  const rawBuild = obj.buildSpec && typeof obj.buildSpec === 'object' && !Array.isArray(obj.buildSpec)
    ? (obj.buildSpec as Record<string, unknown>)
    : null;
  const strList = (v: unknown, max = 16): string[] =>
    (Array.isArray(v) ? v : [])
      .map((x) => (typeof x === 'string' ? x.trim() : ''))
      .filter(Boolean)
      .slice(0, max);
  const buildSpec: ResearchProjectBlueprint['buildSpec'] = rawBuild
    ? {
        productName:
          typeof rawBuild.productName === 'string' && rawBuild.productName.trim()
            ? rawBuild.productName.trim().slice(0, 120)
            : projectName,
        objective:
          typeof rawBuild.objective === 'string' && rawBuild.objective.trim()
            ? rawBuild.objective.trim().slice(0, 800)
            : brief || headline,
        ...(typeof rawBuild.targetUsers === 'string' && rawBuild.targetUsers.trim()
          ? { targetUsers: rawBuild.targetUsers.trim().slice(0, 300) }
          : {}),
        ...(typeof rawBuild.architectureSummary === 'string' && rawBuild.architectureSummary.trim()
          ? { architectureSummary: rawBuild.architectureSummary.trim().slice(0, 800) }
          : {}),
        modules: (Array.isArray(rawBuild.modules) ? rawBuild.modules : [])
          .slice(0, 10)
          .flatMap((m: unknown) => {
            if (!m || typeof m !== 'object') return [];
            const mo = m as Record<string, unknown>;
            const name = typeof mo.name === 'string' ? mo.name.trim().slice(0, 100) : '';
            const purpose = typeof mo.purpose === 'string' ? mo.purpose.trim().slice(0, 400) : '';
            if (!name) return [];
            const tech = strList(mo.tech, 10);
            const deliverables = strList(mo.deliverables, 8);
            return [
              {
                name,
                purpose: purpose || name,
                ...(tech.length > 0 ? { tech } : {}),
                ...(deliverables.length > 0 ? { deliverables } : {}),
              },
            ];
          }),
        techStack: strList(rawBuild.techStack, 24),
        ...(strList(rawBuild.dataModels, 14).length > 0 ? { dataModels: strList(rawBuild.dataModels, 14) } : {}),
        ...(strList(rawBuild.milestones, 14).length > 0 ? { milestones: strList(rawBuild.milestones, 14) } : {}),
        ...(strList(rawBuild.guardrails, 14).length > 0 ? { guardrails: strList(rawBuild.guardrails, 14) } : {}),
        ...(typeof rawBuild.suggestedRepoName === 'string' && rawBuild.suggestedRepoName.trim()
          ? {
              suggestedRepoName: rawBuild.suggestedRepoName
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9._-]+/g, '-')
                .replace(/^-+|-+$/g, '')
                .slice(0, 60),
            }
          : {}),
      }
    : undefined;

  return {
    projectName,
    brief,
    headline,
    ...(buildSpec ? { buildSpec } : {}),
    keyInsights: keyInsights as ResearchProjectBlueprint['keyInsights'],
    tables: tables as ResearchProjectBlueprint['tables'],
    dashboard: {
      title: typeof dashboardRaw.title === 'string' && dashboardRaw.title.trim() ? dashboardRaw.title.trim() : `${projectName} Dashboard`,
      ...(typeof dashboardRaw.subtitle === 'string' && dashboardRaw.subtitle.trim() ? { subtitle: dashboardRaw.subtitle.trim() } : {}),
      ...(Array.isArray(dashboardRaw.filters) ? { filters: dashboardRaw.filters as ResearchProjectBlueprint['dashboard']['filters'] } : {}),
      widgets: Array.isArray(dashboardRaw.widgets) ? (dashboardRaw.widgets as ResearchProjectBlueprint['dashboard']['widgets']) : [],
    },
    boardWidgets: boardWidgets as ResearchProjectBlueprint['boardWidgets'],
    diagrams: diagrams as ResearchProjectBlueprint['diagrams'],
    deck: {
      title: typeof deckRaw.title === 'string' && deckRaw.title.trim() ? deckRaw.title.trim() : projectName,
      ...(typeof deckRaw.subtitle === 'string' && deckRaw.subtitle.trim() ? { subtitle: deckRaw.subtitle.trim() } : {}),
      ...(typeof deckRaw.theme === 'string' ? { theme: deckRaw.theme as ResearchProjectBlueprint['deck']['theme'] } : {}),
      slides: Array.isArray(deckRaw.slides) ? (deckRaw.slides as ResearchProjectBlueprint['deck']['slides']) : [],
    },
    chapters: chapters as ResearchProjectBlueprint['chapters'],
  };
}

function configuredModels(custom?: readonly string[]): string[] {
  const fromEnv = process.env.STUDIO_RESEARCH_MODEL?.trim();
  const list = [
    ...(fromEnv ? [fromEnv] : []),
    ...(custom && custom.length > 0 ? custom : DEFAULT_RESEARCH_MODELS),
  ];
  return [...new Set(list.map((m) => m.replace(/^models\//, '').trim()).filter(Boolean))];
}

/**
 * Calls Gemini's multimodal `generateContent` endpoint on the server to
 * synthesize a full `ResearchProjectBlueprint` from the parsed `.docx`.
 */
export async function extractResearchBlueprint(
  req: ResearchExtractRequest,
  opts: ExtractResearchOptions,
): Promise<ResearchExtractResponse> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new ResearchExtractError(503, 'no-key', 'No Gemini API key on the studio server.');
  }

  const doFetch = opts.fetch ?? fetch;
  const models = configuredModels(opts.models);
  const parts = buildGeminiParts(req);
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;

  let lastModelErr: ResearchExtractError | null = null;

  for (const model of models) {
    const generationConfig: Record<string, unknown> = {
      responseMimeType: 'application/json',
      temperature: 0.2,
      maxOutputTokens: 32768,
    };
    // Keep extraction snappy (~15-30s) while preserving deep multimodal accuracy
    if (/^gemini-3(?:\.|-)/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
    } else if (/^gemini-2\.5-flash/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 2048 };
    }
    const payload = {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts }],
      generationConfig,
    };

    const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new ResearchExtractError(
        502,
        'upstream',
        `Could not reach Gemini API for research extraction (${e instanceof Error ? e.message : String(e)}).`,
      );
    }

    const rawBody = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(rawBody);
    } catch {
      // non-JSON error body
    }

    if (!res.ok) {
      const detail = String(data?.error?.message ?? rawBody).slice(0, 320).replaceAll(apiKey, '[key]');
      if (res.status === 401 || res.status === 403 || /API_KEY_INVALID|API key not valid|API key expired/i.test(rawBody)) {
        throw new ResearchExtractError(
          502,
          'key-rejected',
          `Google refused the studio server's Gemini API key: ${detail}`,
        );
      }
      if (res.status === 429) {
        throw new ResearchExtractError(
          429,
          'quota',
          `The Gemini API quota of this key is used up for now; try again in a minute. (${detail})`,
        );
      }
      // 404 or unsupported model -> try next fallback model
      if (res.status === 404 || /not found|not supported for generateContent/i.test(detail)) {
        opts.log?.(`[research-extract] model "${model}" unavailable (${res.status}), trying fallback`);
        lastModelErr = new ResearchExtractError(502, 'upstream', `Gemini model "${model}" was unavailable: ${detail}`);
        continue;
      }
      throw new ResearchExtractError(502, 'upstream', `Gemini research extraction failed (${res.status}: ${detail})`);
    }

    const candidateParts = data?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(candidateParts)
      ? candidateParts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('')
      : '';
    if (!text.trim()) {
      const reason = data?.candidates?.[0]?.finishReason ?? data?.promptFeedback?.blockReason ?? 'empty response';
      throw new ResearchExtractError(502, 'empty-output', `Gemini returned no blueprint text (${reason}).`);
    }

    const blueprint = parseBlueprintJson(text);
    return { blueprint, model };
  }

  throw lastModelErr ?? new ResearchExtractError(502, 'upstream', 'No configured Gemini model could process the research document.');
}
