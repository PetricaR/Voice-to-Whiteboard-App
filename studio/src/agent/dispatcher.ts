/**
 * Executes the agent's function calls on the workspace. Every response
 * carries the resulting diagram state of the active page (and the list of
 * pages), so the model always edits the real canvas (including changes the
 * user made by hand) instead of its memory.
 */
import { bqApi } from '../data/bqCatalogClient';
import { columnBrief, columnForModel, columnsMatching, pickColumns, summaryForModel } from '../data/dataProfile';
import { gcpInfraApi, type GcpInfraClient } from '../data/gcpInfraClient';
import { googleDocsApi, GoogleDocsClientError, type GoogleDocsClient } from '../data/googleDocsClient';
import { attachSourceToProject, getProjectScope, isSourceAttached } from '../data/projectScope';
import {
  executeSqlQuery,
  importRowsIntoLocalTable,
  inspectDataSchema,
  invalidateDataSourcesCache,
  listAllDataSources,
  listServerSources,
  listUserTables,
  type QueryExecutionResult,
  type TableSchemaInfo,
} from '../data/sqlEngine';
import { dialectOfSource, validateReadOnlySql } from '../data/sqlGuard';
import { coerceArgs, type ArgSchema } from './coerceArgs';
import { TOOL_DECLARATIONS } from './tools';
import { resolveBlock } from '../engine/blocks';
import { loadAllBlueprints, retrieveCatalogContext } from '../engine/catalog';
import { ideaForModel, suggestCharts, type IdeaSlot } from '../engine/chartIdeas';
import { reviewDashboardLayout, reviewForModel, reviewWidget } from '../engine/chartInsights';
import {
  filterParamsOf,
  type CreateDashboardRequest,
  type DashboardSpec,
  type DashboardWidget,
  type EditDashboardRequest,
} from '../engine/dashboard';
import { deckQueries, type CreateDeckRequest, type EditDeckRequest } from '../engine/deck';
import { auditDataForArchitecture, type GcpAssetSummary } from '../engine/dataArchitect';
import { generateImplementationBundle, type IacStyle, type ImplementationOptions, type TargetEnvironment } from '../engine/implement';
import { prepareDeckQueries, rerunDeckQueries, runDeckQueries } from './deckQueries';
import type { BlockInput, CreateRequest, EditRequest, EditResult } from '../engine/ops';
import { resolveRef } from '../engine/resolve';
import { DiagramStore, type ChangeSource, type DashboardSurface } from '../engine/store';
import { emptyBoard } from '../engine/board';
import { describeChanges, describeScene } from '../engine/summary';
import type { ChangeSet } from '../engine/types';
import type { PageView, Workspace } from '../engine/workspace';

/** Moves the canvas view; provided by the UI. */
export interface ViewController {
  zoomIn(): void;
  zoomOut(): void;
  /** Fits the whole diagram (with its texts and tables). */
  fit(): void;
  /** 100 %. */
  actualSize(): void;
  /** Zooms to the given elements (nodes or groups); false if none is on the canvas. */
  focus(ids: string[]): boolean;
}

export const DECK_ACTIONS = ['present', 'next', 'previous', 'go_to', 'exit', 'export_pptx', 'export_google_slides'] as const;
export type DeckAction = (typeof DECK_ACTIONS)[number];

/** Optional UI hooks for the Dashboard SQL Inspector, Deck (presenting, exports), and Implementation / Setup Wizard. */
export interface StudioController {
  inspectWidget?(widgetId: string): void;
  /** `slide` is 0-based. */
  controlDeck?(action: DeckAction, slide?: number): void;
  getDashboardResults?(): Record<string, QueryExecutionResult | undefined>;
  openImplement?(opts?: Partial<ImplementationOptions> & { tab?: 'wizard' | 'data' | 'files' | 'references' | 'readiness'; autoRun?: boolean; goal?: string }): void;
  openGithubSync?(opts?: { repo?: string }): void;
}

export interface ToolContext {
  /** The document with its pages; tools act on the active page. */
  workspace?: Workspace;
  /** A single diagram without pages (tests, eval). Ignored when workspace is set. */
  store?: DiagramStore;
  source: ChangeSource;
  /** What the user said or typed in the current turn, for the history. */
  request?: string;
  view?: ViewController;
  studio?: StudioController;
  /** Optional override for the Official Google Developer Knowledge MCP client (tests / evals). */
  googleDocs?: GoogleDocsClient;
  /** Optional override for live GCP infrastructure discovery (tests / evals). */
  gcpInfra?: GcpInfraClient;
}

export type ToolResponse = Record<string, unknown>;

function storeOf(ctx: ToolContext): DiagramStore {
  const store = ctx.workspace?.store ?? ctx.store;
  if (store == null) throw new Error('No diagram to edit.');
  return store;
}

/**
 * The pages line of the state, e.g.
 *   pages: page_1 "Checkout" (current) + documentation (3 chapters) · page_2 "Data flow".
 */
function pagesLine(ws: Workspace): string {
  return 'pages: ' + ws.pages.map((p, i) => {
    const chapters = p.store.scene.blocks.length;
    const widgets = p.store.scene.dashboard?.widgets.length ?? 0;
    const boardCharts = p.store.scene.board?.widgets.length ?? 0;
    const slides = p.store.scene.deck?.slides.length ?? 0;
    const currentViewSuffix = p.id === ws.activeId
      ? p.view === 'doc'
        ? ' (current, its documentation tab is shown)'
        : p.view === 'dashboard'
          ? ' (current, its dashboard tab is shown)'
          : p.view === 'board'
            ? ' (current, its board tab is shown)'
          : p.view === 'deck'
            ? ' (current, its deck tab is shown)'
            : ' (current)'
      : '';
    return `${p.id} ${JSON.stringify(ws.pageTitle(p))}` +
      currentViewSuffix +
      (widgets > 0 ? ` + dashboard (${widgets} ${widgets === 1 ? 'widget' : 'widgets'})` : '') +
      (boardCharts > 0 ? ` + board (${boardCharts} ${boardCharts === 1 ? 'chart' : 'charts'})` : '') +
      (slides > 0 ? ` + deck (${slides} ${slides === 1 ? 'slide' : 'slides'})` : '') +
      (chapters > 0 ? ` + documentation (${chapters} ${chapters === 1 ? 'chapter' : 'chapters'})` : '') +
      (i === 0 && ws.pages.length === 1 ? ' (only page)' : '');
  }).join(' · ');
}

/**
 * Shows what an agent change touched: dashboard, deck, diagram, or documentation.
 */
function follow(ws: Workspace | undefined, c: ChangeSet | undefined) {
  if (ws == null || c == null) return;
  const dashChanged = c.addedWidgets.length + c.updatedWidgets.length + c.removedWidgets.length > 0;
  const deckChanged = c.addedSlides.length + c.updatedSlides.length + c.removedSlides.length > 0;
  const diagram = c.addedNodes.length + c.updatedNodes.length + c.removedNodes.length + c.movedNodes.length +
    c.addedEdges.length + c.updatedEdges.length + c.removedEdges.length +
    c.addedGroups.length + c.updatedGroups.length + c.removedGroups.length > 0;
  const chapters = [...c.addedBlocks, ...c.updatedBlocks, ...c.removedBlocks];
  const chapter = chapters.find((id) => ws.store.scene.blocks.some((b) => b.id === id));
  if (dashChanged) ws.showView('dashboard');
  else if (deckChanged) ws.showView('deck');
  else if (diagram) ws.showView('diagram');
  else if (chapters.length > 0) ws.showView('doc', { chapter });
}

const DOC_WORDS = /\b(doc|docs|documentation|documentatia|documentatie|documentația|documentație|book|carte|cartea)\b/i;
const DASH_WORDS = /\b(dashboard|dashboards|metrics|charts|kpi|kpis)\b/i;
const DECK_WORDS = /\b(deck|decks|slides?|presentation|powerpoint|pptx|pitch|motion)\b/i;

/** The tables the user loaded, so "my data" and "the file I just loaded" always have an answer. */
function loadedDataLine(): string {
  const loaded = listUserTables();
  if (loaded.length === 0) return '';
  return 'data loaded by the user (source local, latest first): ' +
    loaded.slice(0, 6).map((t, i) => `${t.name} (${t.rowCount.toLocaleString('en-US')} rows${i === 0 ? ', latest' : ''})`).join(', ') +
    (loaded.length > 6 ? ` +${loaded.length - 6} more` : '');
}

/** The project the work belongs to: its name, what it is about, its build plan, GitHub link, and data sources. */
function projectLine(): string {
  const scope = getProjectScope();
  if (scope == null) return '';
  const uploaded = listUserTables().length;
  const sources = [
    `local (${uploaded} uploaded ${uploaded === 1 ? 'table' : 'tables'}${scope.sources.includeSamples ? ' + the sample tables' : ', no sample tables'})`,
    ...scope.sources.remote,
  ];
  const brief = scope.brief.trim() ? ` — ${scope.brief.trim().replace(/\s+/g, ' ')}` : '';
  const lines = [`project: "${scope.name}"${brief}; its data sources: ${sources.join(', ')}`];
  if (scope.buildSpec) {
    const spec = scope.buildSpec;
    const mods = spec.modules.slice(0, 6).map((m) => m.name).join(', ');
    const stack = spec.techStack.slice(0, 6).join(', ');
    const obj = spec.objective.replace(/\s+/g, ' ').trim().slice(0, 220);
    lines.push(
      `build plan: "${spec.productName}" — ${obj}` +
      (mods ? `; modules: ${mods}` : '') +
      (stack ? `; stack: ${stack}` : '') +
      ' (call get_project_build_plan for full deliverables, data models, milestones & guardrails)',
    );
  }
  if (scope.github) {
    lines.push(`github repo: ${scope.github.repo} (${scope.github.url}, branch ${scope.github.branch})`);
  }
  return lines.join('\n');
}

function stateOf(ctx: ToolContext): string {
  const store = storeOf(ctx);
  const scene = describeScene(store.scene, store.selection);
  const data = loadedDataLine();
  const state = data ? `${data}\n${scene}` : scene;
  const withPages = ctx.workspace != null ? `${pagesLine(ctx.workspace)}\n${state}` : state;
  const project = projectLine();
  return project ? `${project}\n${withPages}` : withPages;
}

function editResponse(ctx: ToolContext, result: EditResult, staleNote?: string): ToolResponse {
  const response: ToolResponse = { ok: result.ok };
  if (result.ok) {
    response.result = describeChanges(result.changes);
  } else {
    response.errors = result.errors;
    response.result = 'Nothing was changed.';
  }
  if (result.warnings.length > 0) response.warnings = result.warnings;
  if (result.notes.length > 0) response.understood = result.notes;
  if (staleNote) response.note = staleNote;
  response.diagram = stateOf(ctx);
  return response;
}

/** Adds the review of the charts an edit created or changed to its response. */
async function withChartReview(
  ctx: ToolContext,
  response: ToolResponse,
  ok: boolean,
  only?: Set<string>,
  precomputed?: Map<string, QueryExecutionResult>,
  surface: DashboardSurface = 'dashboard',
): Promise<ToolResponse> {
  const store = storeOf(ctx);
  const dash = store.scene[surface];
  if (!ok || !dash) return response;
  const widgets = only ? dash.widgets.filter((w) => only.has(w.id)) : dash.widgets;
  // The Board is not a dashboard to lay out; what each chart shows stays with it
  const chartReview = await reviewDashboardCharts(dash, widgets, { precomputed, layout: surface === 'dashboard' });
  if (surface === 'board') {
    const insights: Record<string, string> = {};
    for (const r of chartReview.widgets as { id: string; facts?: string[] }[]) {
      if (r.facts && r.facts.length > 0) insights[r.id] = r.facts.slice(0, 2).join('; ');
    }
    store.noteBoardInsights(insights);
  }
  // The state goes last: it is what the model reads before its next call
  const { diagram, ...rest } = response;
  return { ...rest, chartReview, diagram: surface === 'board' ? stateOf(ctx) : diagram };
}

const asInt = (v: unknown, def: number) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 50) : def;
};

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

const needsPages = (ctx: ToolContext): ToolResponse | null => (ctx.workspace == null
  ? { ok: false, errors: ['Pages are not available here.'], diagram: stateOf(ctx) }
  : null);

/** Label of a write_text / write_table call in the history. */
function blockLabel(kind: 'text' | 'table', input: BlockInput, existed: boolean, summary: string | undefined): string {
  if (summary) return summary;
  const name = input.title ? `“${input.title}”` : kind === 'table' ? 'a table' : 'a text';
  if (kind === 'table') return existed ? `Updated the table ${input.title ? name : ''}`.trim() : `Added the table ${name}`;
  return existed ? `Updated ${name}` : `Wrote ${name}`;
}

/** Tables whose columns fit into one answer; beyond that the model gets an index and asks again. */
const SCHEMA_FULL_TABLES = 12;
const SCHEMA_INDEX_TABLES = 150;
const SCHEMA_COLUMNS = 60;
/** Columns of a profiled table described one by one; a wider table is summarised by name families. */
const PROFILE_COLUMNS = 40;
/** Ideas handed to the model per part of the story. */
const IDEAS_PER_SLOT: Record<IdeaSlot, number> = { headline: 4, trend: 2, pattern: 1, breakdown: 3, relationship: 1, distribution: 1, detail: 1 };

const clip = (text: string | undefined, max: number) =>
  (text == null || text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Charts that answer the main questions of a table, each with SQL that was run and checked. */
function chartIdeasFor(t: TableSchemaInfo): Record<string, unknown>[] {
  if (!t.profile) return [];
  const taken: Partial<Record<IdeaSlot, number>> = {};
  return suggestCharts(t.profile)
    .filter((idea) => {
      taken[idea.slot] = (taken[idea.slot] ?? 0) + 1;
      return taken[idea.slot]! <= IDEAS_PER_SLOT[idea.slot];
    })
    .map(ideaForModel);
}

/**
 * A local table as the model reads it: what it means (what one row is, the
 * time, how every measure combines, what explains the numbers, the rules
 * for this table), its columns, and charts worth drawing from it.
 */
function profiledTableForModel(
  t: TableSchemaInfo,
  opts: { detail: 'full' | 'brief'; latest: boolean; words: string[]; ideas: boolean },
): Record<string, unknown> {
  const p = t.profile!;
  const head: Record<string, unknown> = {
    name: t.name,
    ...(t.uploaded ? { loadedByUser: true } : {}),
    ...(opts.latest ? { latest: true } : {}),
    rowCount: t.rowCount,
    ...(t.description && !t.uploaded ? { description: clip(t.description, 160) } : {}),
  };
  if (opts.detail === 'brief') {
    return { ...head, about: p.about, columns: p.columns.slice(0, 30).map(columnBrief), ...(p.columns.length > 30 ? { moreColumns: p.columns.length - 30 } : {}) };
  }
  // A search in a wide table shows the columns it names; otherwise the telling ones first
  const searched = columnsMatching(p, opts.words);
  const { shown, families } = searched.length > 0 && p.columns.length > PROFILE_COLUMNS
    ? { shown: [...new Set([...p.columns.filter((c) => c.name === p.timeColumn || p.grain?.includes(c.name)), ...searched])].slice(0, PROFILE_COLUMNS), families: [] }
    : pickColumns(p, PROFILE_COLUMNS);
  const hidden = p.columns.length - shown.length;
  const ideas = opts.ideas ? chartIdeasFor(t) : [];
  return {
    ...head,
    ...summaryForModel(p),
    columns: shown.map(columnForModel),
    ...(hidden > 0
      ? { moreColumns: `${hidden} more columns${families.length > 0 ? `: ${families.map((f) => `${f.prefix} (${f.columns})`).join(', ')}` : ''}. Call inspect_schema with this table and search (words of the column names) to see them.` }
      : {}),
    ...(t.sampleRows?.length && p.columns.length <= PROFILE_COLUMNS ? { sampleRows: t.sampleRows.slice(0, 2) } : {}),
    ...(ideas.length > 0 ? { chartIdeas: ideas } : {}),
  };
}

/**
 * A warehouse catalog can hold thousands of tables; sent whole it would fill
 * the model's context. Few tables are described in full, many as an index of
 * names the model narrows with `table` or `search`. Tables the user loaded
 * come first and say so; the latest one is what "my data" means.
 */
export function schemaForModel(all: TableSchemaInfo[], search?: string): Record<string, unknown> {
  const words = (search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (t: TableSchemaInfo) => {
    if (words.length === 0) return true;
    const text = [t.name, t.fullName, t.description, ...t.columns.map((c) => c.name)].join(' ').toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const tables = all.filter(matches);
  const latest = tables.filter((t) => t.uploaded).sort((a, b) => (b.loadedAt ?? 0) - (a.loadedAt ?? 0))[0]?.name;
  if (tables.length <= SCHEMA_FULL_TABLES) {
    // The table asked for is described in full with chart ideas; next to others, the user's own tables are
    const focused = tables.length <= 2;
    return {
      tables: tables.map((t) => {
        if (t.profile) {
          const full = focused || t.uploaded === true;
          return profiledTableForModel(t, {
            detail: full ? 'full' : 'brief',
            latest: t.name === latest,
            words,
            ideas: tables.length === 1 || (t.name === latest && !focused) || (focused && t.uploaded === true),
          });
        }
        return {
          name: t.name,
          ...(t.fullName ? { fullName: t.fullName } : {}),
          dataset: t.dataset,
          description: clip(t.description, 240),
          rowCount: t.rowCount,
          columns: t.columns.slice(0, SCHEMA_COLUMNS).map((c) => {
            const p = t.columnProfiles?.[c.name];
            return {
              name: c.name,
              type: c.type,
              ...(c.description ? { description: clip(c.description, 120) } : {}),
              // Literals that exist in the data: every value of a small dimension, the range of the rest
              ...(p?.values ? { values: p.values } : {}),
              ...(p && !p.values && p.min !== undefined && p.max !== undefined ? { range: [p.min, p.max], distinct: p.distinct } : {}),
            };
          }),
          ...(t.columns.length > SCHEMA_COLUMNS ? { moreColumns: t.columns.length - SCHEMA_COLUMNS } : {}),
          ...(t.sampleRows?.length ? { sampleRows: t.sampleRows } : {}),
        };
      }),
      ...(words.length > 0 && tables.length === 0 ? { note: `No table matches "${search}". Call inspect_schema without search to list the tables.` } : {}),
    };
  }
  return {
    tableCount: tables.length,
    tableIndex: tables.slice(0, SCHEMA_INDEX_TABLES).map((t) => ({
      name: t.name,
      ...(t.uploaded ? { loadedByUser: true } : {}),
      ...(t.name === latest ? { latest: true } : {}),
      rowCount: t.rowCount,
      columns: t.columns.length,
      ...(t.profile ? { about: t.profile.about } : t.description ? { description: clip(t.description, 80) } : {}),
    })),
    note: `${tables.length} tables${tables.length > SCHEMA_INDEX_TABLES ? ` (the first ${SCHEMA_INDEX_TABLES} are listed)` : ''}: too many to describe at once. Call inspect_schema again with table (a table or dataset name) or search (words) to get the columns.`,
  };
}

export async function computeDashboardResults(d: DashboardSpec): Promise<Record<string, QueryExecutionResult | undefined>> {
  const out: Record<string, QueryExecutionResult | undefined> = {};
  const params = filterParamsOf(d);
  await Promise.all(
    d.widgets.map(async (w) => {
      try {
        const res = await executeSqlQuery(w.sql, { source: w.source, params });
        if (res.ok) out[w.id] = res;
      } catch {
        // Ignore individual remote errors during background synthesis
      }
    }),
  );
  return out;
}

/** The live results of the page's dashboard: those on screen, or computed now (`fresh` always recomputes). */
async function resultsFor(ctx: ToolContext, store: DiagramStore, fresh = false): Promise<Record<string, QueryExecutionResult | undefined> | undefined> {
  const dashboard = store.scene.dashboard;
  if (dashboard == null) return undefined;
  const shown = fresh ? undefined : ctx.studio?.getDashboardResults?.();
  if (shown && dashboard.widgets.every((w) => shown[w.id] != null)) return shown;
  return computeDashboardResults(dashboard);
}

/** Runs the SQL that slides of a deck request carry (their data source defaults to the page's). */
function deckQueryResults(req: CreateDeckRequest | EditDeckRequest, store: DiagramStore) {
  const queries = prepareDeckQueries(req, store.scene.dashboard?.defaultSource ?? 'local');
  return queries.length === 0 ? Promise.resolve({ results: new Map(), errors: [] as string[] }) : runDeckQueries(queries, store.scene.dashboard);
}

/** A warehouse query that takes longer than this is reviewed by the user's eyes, not by the model. */
const REVIEW_TIMEOUT_MS = 12_000;

/**
 * Runs the queries of the given widgets and checks every result against its
 * chart kind, so the model learns what the dashboard really shows: empty or
 * mis-shaped charts to fix, improvements to apply, and the facts to tell.
 */
export async function reviewDashboardCharts(
  d: DashboardSpec,
  widgets: DashboardWidget[] = d.widgets,
  opts: { layout?: boolean; precomputed?: Map<string, QueryExecutionResult> } = {},
): Promise<Record<string, unknown>> {
  const params = filterParamsOf(d);
  const inBrowser = typeof window !== 'undefined';
  const unverified: string[] = [];
  const reviews = await Promise.all(widgets.map(async (w) => {
    const cached = opts.precomputed?.get(`${w.source}\0${w.sql}`);
    if (cached) return reviewWidget(w, cached);
    // Remote sources are reached through the studio server only
    if (w.source !== 'local' && !inBrowser) {
      unverified.push(w.id);
      return reviewWidget(w, undefined);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        executeSqlQuery(w.sql, { source: w.source, params }),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), REVIEW_TIMEOUT_MS); }),
      ]);
      if (res === undefined) unverified.push(w.id);
      return reviewWidget(w, res);
    } catch {
      unverified.push(w.id);
      return reviewWidget(w, undefined);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }));
  const layout = opts.layout === false ? [] : reviewDashboardLayout(d);
  const issues = reviews.reduce((n, r) => n + r.issues.length, 0);
  const advice = reviews.reduce((n, r) => n + r.advice.length, 0) + layout.length;
  const next = issues > 0
    ? `${issues} ${issues === 1 ? 'issue' : 'issues'}: fix all of them now with one edit_dashboard call (update_widgets), before you speak. ` +
      'Then tell the user what you built and the most important insight from the facts.'
    : (advice > 0 ? 'No issues. Apply the advice that serves what the user asked for in one edit_dashboard call (it is optional; never change a chart kind the user named). ' : 'No issues. ') +
      'Tell the user in one or two sentences what you built and the most important insight, with the numbers exactly as in the facts.';
  return {
    widgets: reviews.map(reviewForModel),
    ...(layout.length > 0 ? { layout } : {}),
    ...(unverified.length > 0 ? { notVerified: `The queries of ${unverified.join(', ')} were not checked (remote source still running or unreachable).` } : {}),
    next,
  };
}

function googleDocsErrorResponse(ctx: ToolContext, err: unknown): ToolResponse {
  if (err instanceof GoogleDocsClientError) {
    return {
      ok: false,
      errorCode: err.code,
      errors: [err.message],
      ...(err.setupHint ? { setupHint: err.setupHint } : {}),
      ...(err.enableUrl ? { enableUrl: err.enableUrl } : {}),
      note: 'Official Google Developer Knowledge MCP is unavailable right now. Do NOT fabricate unverified Google API details; inform the user of the exact setup step above so official Google docs grounding can run.',
      diagram: stateOf(ctx),
    };
  }
  return {
    ok: false,
    errors: [err instanceof Error ? err.message : String(err)],
    note: 'Official Google Developer Knowledge MCP failed. Do NOT guess Google API signatures or quotas; report the error clearly.',
    diagram: stateOf(ctx),
  };
}

/** The parameter schema of every declared tool, by name. */
const PARAMETERS = new Map<string, ArgSchema | undefined>(
  (TOOL_DECLARATIONS as { name: string; parameters?: ArgSchema }[]).map((d) => [d.name, d.parameters]),
);

export async function handleToolCall(name: string, args: Record<string, unknown> | undefined, ctx: ToolContext): Promise<ToolResponse> {
  // What the model sent, read as the declared types (a null in a list, a number for a string)
  const a = coerceArgs(args, PARAMETERS.get(name));
  const ws = ctx.workspace;
  const meta = { source: ctx.source, request: ctx.request };

  switch (name) {
    case 'get_diagram':
      return { ok: true, diagram: stateOf(ctx) };

    case 'list_data_sources': {
      const sources = await listAllDataSources();
      const loaded = listUserTables();
      // What the studio server has that this project does not use (yet): the user can add it
      const server = getProjectScope() != null ? await listServerSources().catch(() => []) : [];
      const defaultBq = server.find((s) => s.id === 'bigquery')?.projectId ?? null;
      const notInProject = server.filter((s) => !isSourceAttached(s.id, defaultBq)).map((s) => s.id);
      return {
        ok: true,
        sources,
        ...(notInProject.length > 0 ? { notInProject } : {}),
        ...(loaded.length > 0
          ? { loadedByUser: loaded.slice(0, 20).map((t, i) => ({ source: 'local', table: t.name, rowCount: t.rowCount, ...(i === 0 ? { latest: true } : {}) })) }
          : {}),
        diagram: stateOf(ctx),
      };
    }

    case 'inspect_schema': {
      const source = str(a.source) ?? 'local';
      const table = str(a.table);
      try {
        const schema = await inspectDataSchema({ source, table, profile: true });
        return { ok: true, source: schema.source, ...schemaForModel(schema.tables, str(a.search)), diagram: stateOf(ctx) };
      } catch (e) {
        return { ok: false, errors: [e instanceof Error ? e.message : String(e)], diagram: stateOf(ctx) };
      }
    }

    case 'sync_bigquery': {
      const projectId = str(a.project_id);
      const datasetFilter = str(a.dataset_filter) ?? null;
      const loadTable = str(a.load_table_to_local);
      try {
        let synced: unknown;
        if (projectId) {
          await bqApi.addSource({ project_id: projectId, dataset_filter: datasetFilter }).catch(() => undefined);
          synced = await bqApi.sync({ project_id: projectId, dataset_filter: datasetFilter });
          // The user asked for it in this project: it becomes one of its sources
          if (await attachSourceToProject(`bigquery:${projectId}`)) invalidateDataSourcesCache();
        } else {
          synced = await bqApi.syncAll();
        }
        let loadedLocalTable: unknown;
        if (loadTable && projectId) {
          const parts = loadTable.replace(/`/g, '').split('.').filter(Boolean);
          const dsId = parts.length >= 2 ? parts[parts.length - 2] : undefined;
          const tblId = parts.length >= 2 ? parts[parts.length - 1] : undefined;
          if (dsId && tblId) {
            const preview = await bqApi.runPreview({
              project_id: projectId,
              dataset_id: dsId,
              table_id: tblId,
              limit: 1000,
              sample: false,
              latest: true,
            });
            loadedLocalTable = await importRowsIntoLocalTable({
              tableName: `${dsId}_${tblId}`,
              columns: preview.columns,
              rows: preview.rows,
              dataset: `${projectId}.${dsId}`,
              datasetLabel: `BigQuery · ${projectId}.${dsId}`,
              sourceTable: `${projectId}.${dsId}.${tblId}`,
              // How many rows the whole table has, so the profile can say these are only part of it
              sourceRowCount: (await bqApi.listDatasets({ project_id: projectId }).catch(() => null))
                ?.datasets.find((d) => d.dataset_id === dsId)?.tables.find((t) => t.table_id === tblId)?.row_count ?? null,
            });
          }
        }
        return {
          ok: true,
          synced,
          ...(loadedLocalTable ? { loadedLocalTable } : {}),
          diagram: stateOf(ctx),
        };
      } catch (e) {
        return { ok: false, errors: [e instanceof Error ? e.message : String(e)], diagram: stateOf(ctx) };
      }
    }

    case 'run_query': {
      const source = str(a.source) ?? 'local';
      const sql = str(a.sql);
      if (!sql) return { ok: false, errors: ['run_query requires a read-only SQL query.'], diagram: stateOf(ctx) };
      try {
        const dash = storeOf(ctx).scene.dashboard;
        const res = await executeSqlQuery(sql, { source, params: dash ? filterParamsOf(dash) : undefined });
        if (!res.ok) {
          return { ok: false, errors: [res.error ?? 'SQL query failed.'], diagram: stateOf(ctx) };
        }
        return {
          ok: true,
          source: res.source,
          columns: res.columns,
          rows: res.rows.slice(0, 60),
          rowCount: res.rowCount,
          durationMs: res.durationMs,
          diagram: stateOf(ctx),
        };
      } catch (e) {
        return { ok: false, errors: [e instanceof Error ? e.message : String(e)], diagram: stateOf(ctx) };
      }
    }

    case 'create_dashboard': {
      const store = storeOf(ctx);
      const req = a as unknown as CreateDashboardRequest;
      const defaultSrc = str(req.source) ?? 'local';

      // Validate read-only SQL and pre-verify local SQLite queries so Gemini catches column typos immediately
      const sqlErrors: string[] = [];
      const precomputed = new Map<string, QueryExecutionResult>();
      const filterParams: Record<string, string> = {};
      for (const f of req.filters ?? []) {
        if (f?.param) filterParams[f.param] = f.value ?? f.options?.[0] ?? 'ALL';
      }
      for (const w of req.widgets ?? []) {
        const src = (w?.source || defaultSrc).trim();
        const check = validateReadOnlySql(w?.sql ?? '', { dialect: dialectOfSource(src) });
        if (!check.ok) {
          sqlErrors.push(`Widget "${w?.title ?? 'unnamed'}": ${check.error}`);
          continue;
        }
        if (src === 'local') {
          const qr = await executeSqlQuery(w.sql, { source: 'local', params: filterParams });
          if (!qr.ok) {
            sqlErrors.push(`Widget "${w.title}" SQL error on local SQLite: ${qr.error ?? 'Unknown SQL error'}`);
          } else {
            precomputed.set(`local\0${w.sql.trim()}`, qr);
          }
        }
      }
      if (sqlErrors.length > 0) {
        return { ok: false, errors: sqlErrors, diagram: stateOf(ctx) };
      }

      const hasDash = store.scene.dashboard != null;
      if (hasDash && req.new_page === true && ws != null) {
        const draft = new DiagramStore();
        const res = draft.createDashboard(req, meta);
        if (res.ok) {
          ws.addPage({
            scene: draft.scene,
            view: 'dashboard',
            label: `Created dashboard “${draft.scene.dashboard?.title ?? 'Dashboard'}”`,
            meta,
          });
        }
        return withChartReview(ctx, editResponse(ctx, res), res.ok, undefined, precomputed);
      }
      if (hasDash && req.replace !== true) {
        return {
          ok: false,
          errors: [
            `This page already has dashboard "${store.scene.dashboard!.title}". Use edit_dashboard to modify it, ` +
            'create_dashboard with new_page: true for a separate tab, or replace: true to overwrite it.',
          ],
          diagram: stateOf(ctx),
        };
      }
      const res = store.createDashboard(req, meta);
      if (res.ok) ws?.showView('dashboard');
      return withChartReview(ctx, editResponse(ctx, res), res.ok, undefined, precomputed);
    }

    case 'edit_dashboard': {
      const store = storeOf(ctx);
      const surface: DashboardSurface = str(a.target)?.toLowerCase() === 'board' ? 'board' : 'dashboard';
      const { target: _target, ...rawReq } = a;
      const req = rawReq as unknown as EditDashboardRequest;
      const curDash = surface === 'board' ? (store.scene.board ?? emptyBoard(store.scene.dashboard?.defaultSource)) : store.scene.dashboard;
      if (!curDash) {
        return { ok: false, errors: ['No dashboard on this page yet. Call create_dashboard first (or edit_dashboard with target "board" to explore on the Board).'], diagram: stateOf(ctx) };
      }
      // A Board chart remembers the question it answers
      if (surface === 'board' && ctx.request && Array.isArray(req.add_widgets)) {
        req.add_widgets = req.add_widgets.map((w) => (w && typeof w === 'object' && !w.asked_as && !w.askedAs ? { ...w, asked_as: ctx.request } : w));
      }
      const params = filterParamsOf(curDash);
      const sqlErrors: string[] = [];
      const precomputed = new Map<string, QueryExecutionResult>();
      for (const w of [...(req.add_widgets ?? []), ...(req.update_widgets ?? [])]) {
        if (w.sql !== undefined) {
          // An updated widget keeps its own source unless the edit names another
          const src = (w.source || curDash.widgets.find((x) => x.id === (w as { id?: string }).id)?.source || curDash.defaultSource).trim();
          const check = validateReadOnlySql(w.sql, { dialect: dialectOfSource(src) });
          if (!check.ok) {
            sqlErrors.push(check.error);
            continue;
          }
          if (src === 'local') {
            const qr = await executeSqlQuery(w.sql, { source: 'local', params });
            if (!qr.ok) {
              sqlErrors.push(`SQL error: ${qr.error ?? 'Unknown SQL error'}`);
            } else {
              precomputed.set(`local\0${w.sql.trim()}`, qr);
            }
          }
        }
      }
      if (sqlErrors.length > 0) return { ok: false, errors: sqlErrors, diagram: stateOf(ctx) };

      const res = store.editDashboard(req, { ...meta, label: str(req.summary) }, surface);
      if (res.ok) ws?.showView(surface);
      // Only what this edit touched is reviewed; a changed filter value changes every chart
      const touched = new Set([...res.changes.addedWidgets, ...res.changes.updatedWidgets]);
      const filtersChanged =
        (req.update_filters ?? []).some((f) => f.value !== undefined) ||
        Boolean(req.add_filters?.length) ||
        Boolean(req.remove_filters?.length);
      return withChartReview(
        ctx,
        editResponse(ctx, res),
        res.ok,
        filtersChanged ? undefined : touched,
        filtersChanged ? undefined : precomputed,
        surface,
      );
    }

    case 'promote_to_dashboard': {
      const store = storeOf(ctx);
      const refs = Array.isArray(a.widgets) ? a.widgets.map(String).filter(Boolean) : typeof a.widgets === 'string' ? [a.widgets] : [];
      const res = store.promoteToDashboard(refs, { ...meta, label: str(a.summary) });
      if (!res.ok || res.promoted.length === 0) {
        return {
          ok: false,
          errors: res.errors.length > 0 ? res.errors : ['Nothing was promoted.'],
          ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
          diagram: stateOf(ctx),
        };
      }
      ws?.showView('dashboard');
      const response: ToolResponse = {
        ok: true,
        result: res.promoted.map(([from, to]) => (from === to ? `${from} copied to the dashboard` : `${from} copied to the dashboard as ${to}`)).join('; ') +
          (res.createdDashboard ? ' (the page had no dashboard: it was made)' : '') +
          (res.addedFilters.length > 0 ? `; the dashboard got the filters ${res.addedFilters.join(', ')}` : ''),
        ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
        ...(res.notes.length > 0 ? { notes: res.notes } : {}),
        diagram: stateOf(ctx),
      };
      const dash = store.scene.dashboard!;
      const copies = new Set(res.promoted.map(([, to]) => to));
      const { diagram, ...rest } = response;
      const chartReview = await reviewDashboardCharts(dash, dash.widgets.filter((w) => copies.has(w.id)));
      return { ...rest, chartReview, diagram };
    }

    case 'refresh_dashboard': {
      const surface: DashboardSurface = str(a.target)?.toLowerCase() === 'board' ? 'board' : 'dashboard';
      const dash = storeOf(ctx).scene[surface];
      if (!dash) return { ok: false, errors: [surface === 'board' ? 'This page has no Board yet.' : 'No dashboard on the current page.'], diagram: stateOf(ctx) };
      ws?.showView(surface);
      const chartReview = await reviewDashboardCharts(dash, dash.widgets, { layout: surface === 'dashboard' });
      const titles = new Map(dash.widgets.map((w) => [w.id, w.title]));
      chartReview.widgets = (chartReview.widgets as Record<string, unknown>[]).map((r) => ({ title: titles.get(r.id as string), ...r }));
      chartReview.next = 'Answer from the facts (numbers exactly as given), the most important insight first. Fix issues only if the user asks to improve the dashboard.';
      return { ok: true, result: 'Refreshed all dashboard SQL queries.', chartReview, diagram: stateOf(ctx) };
    }

    case 'inspect_widget': {
      const store = storeOf(ctx);
      const dash = store.scene.dashboard;
      if (!dash) return { ok: false, errors: ['No dashboard on the current page.'], diagram: stateOf(ctx) };
      const ref = str(a.widget_id) ?? '@selected';
      const resolved: { item?: (typeof dash.widgets)[number]; error?: string } = ref === '@selected' && store.selection.length > 0
        ? { item: dash.widgets.find((w) => store.selection.includes(w.id)) }
        : (() => {
            const r = resolveRef(ref, dash.widgets.map((w) => ({ id: w.id, label: w.title, widget: w })), 'widget');
            return { item: r.item?.widget, error: r.error };
          })();
      if (!resolved.item) {
        return { ok: false, errors: [resolved.error ?? `Widget "${ref}" not found.`], diagram: stateOf(ctx) };
      }
      const w = resolved.item;
      ws?.showView('dashboard');
      ctx.studio?.inspectWidget?.(w.id);
      try {
        const res = await executeSqlQuery(w.sql, { source: w.source, params: filterParamsOf(dash) });
        if (!res.ok) {
          return { ok: false, errors: [res.error ?? 'SQL query failed.'], diagram: stateOf(ctx) };
        }
        const review = reviewWidget(w, res);
        return {
          ok: true,
          widget: { id: w.id, title: w.title, kind: w.kind, source: w.source, sql: w.sql, explanation: w.explanation },
          columns: res.columns,
          rows: res.rows.slice(0, 25),
          rowCount: res.rowCount,
          ...(review.facts.length > 0 ? { facts: review.facts } : {}),
          ...(review.issues.length > 0 ? { issues: review.issues } : {}),
          diagram: stateOf(ctx),
        };
      } catch (e) {
        return { ok: false, errors: [e instanceof Error ? e.message : String(e)], diagram: stateOf(ctx) };
      }
    }

    case 'create_deck': {
      const store = storeOf(ctx);
      const req = a as unknown as CreateDeckRequest;
      const dashResults = await resultsFor(ctx, store);
      const run = await deckQueryResults(req, store);
      if (run.errors.length > 0) {
        return { ok: false, errors: run.errors, result: 'Nothing was changed: fix the SQL of these slides (inspect_schema shows the columns).', diagram: stateOf(ctx) };
      }
      const queryResults = run.results;
      if (req.new_page === true && ws != null) {
        const draft = new DiagramStore(store.scene);
        const res = draft.createDeck({ ...req, replace: true }, meta, dashResults, { queryResults });
        if (res.ok) {
          ws.addPage({
            scene: { ...draft.scene, title: draft.scene.deck?.title ?? draft.scene.title, nodes: [], edges: [], groups: [], blocks: [], dashboard: undefined, board: undefined },
            view: 'deck',
            label: `Created deck “${draft.scene.deck?.title ?? 'Deck'}”`,
            meta,
          });
          ctx.studio?.controlDeck?.('go_to', 0);
        }
        return editResponse(ctx, res);
      }
      if (store.scene.deck != null && req.replace !== true && !req.from_current_page) {
        return {
          ok: false,
          errors: [
            `This page already has the deck "${store.scene.deck.title}". Use edit_deck to change it, ` +
            'or pass replace: true (or new_page: true for a second deck).',
          ],
          diagram: stateOf(ctx),
        };
      }
      const res = store.createDeck(req, meta, dashResults, { queryResults });
      if (res.ok) {
        ws?.showView('deck');
        ctx.studio?.controlDeck?.('go_to', 0);
      }
      return editResponse(ctx, res);
    }

    case 'edit_deck': {
      const store = storeOf(ctx);
      const req = a as unknown as EditDeckRequest;
      const bindsWidget = [...(req.add_slides ?? []), ...(req.update_slides ?? [])].some((x) => x != null && (x.widget_id != null || x.widgetId != null));
      const run = await deckQueryResults(req, store);
      if (run.errors.length > 0) {
        return { ok: false, errors: run.errors, result: 'Nothing was changed: fix the SQL of these slides (inspect_schema shows the columns).', diagram: stateOf(ctx) };
      }
      const res = store.editDeck(req, { ...meta, label: str(req.summary) }, bindsWidget ? await resultsFor(ctx, store) : undefined, run.results);
      if (res.ok) {
        ws?.showView('deck');
        const first = res.changes.addedSlides[0] ?? res.changes.updatedSlides[0];
        const idx = first != null ? (store.scene.deck?.slides.findIndex((x) => x.id === first) ?? -1) : -1;
        if (idx >= 0) ctx.studio?.controlDeck?.('go_to', idx);
      }
      return editResponse(ctx, res);
    }

    case 'control_deck': {
      const store = storeOf(ctx);
      const deck = store.scene.deck;
      if (!deck) {
        return { ok: false, errors: ['This page has no deck yet. Call create_deck first (from_current_page: true builds it from the page).'], diagram: stateOf(ctx) };
      }
      const action = str(a.action) ?? 'present';
      if (action === 'sync_data') {
        const queries = deckQueries(deck);
        if (store.scene.dashboard == null && queries.length === 0) {
          return { ok: false, errors: ['This deck has no live data: no dashboard on the page and no slide with its own SQL.'], diagram: stateOf(ctx) };
        }
        const [dash, run] = await Promise.all([resultsFor(ctx, store, true), rerunDeckQueries(deck, store.scene.dashboard)]);
        const res = store.syncDeck(dash ?? {}, meta, run.results);
        ws?.showView('deck');
        const response = editResponse(ctx, res);
        if (run.errors.length > 0) response.warnings = [...(response.warnings as string[] | undefined ?? []), ...run.errors];
        return response;
      }
      if (!(DECK_ACTIONS as readonly string[]).includes(action)) {
        return { ok: false, errors: [`Unknown action "${action}"; use ${['sync_data', ...DECK_ACTIONS].join(', ')}.`], diagram: stateOf(ctx) };
      }
      let index: number | undefined;
      const ref = str(a.slide);
      if (ref != null) {
        const n = /^(?:slide\s*)?(\d+)$/i.exec(ref.trim());
        index = n ? Number(n[1]) - 1 : /^last$/i.test(ref.trim()) ? deck.slides.length - 1 : deck.slides.findIndex((x) => x.id === ref || x.title.toLowerCase() === ref.toLowerCase());
        if (index < 0 || index >= deck.slides.length) {
          return { ok: false, errors: [`No slide "${ref}" (the deck has ${deck.slides.length} slides).`], diagram: stateOf(ctx) };
        }
      } else if (action === 'go_to') {
        return { ok: false, errors: ['go_to needs slide (a number or id).'], diagram: stateOf(ctx) };
      }
      ws?.showView('deck');
      ctx.studio?.controlDeck?.(action as DeckAction, index);
      const said: Record<DeckAction, string> = {
        present: `Presenting from slide ${(index ?? 0) + 1} of ${deck.slides.length}.`,
        next: 'Moved to the next slide.',
        previous: 'Moved to the previous slide.',
        go_to: `Showing slide ${(index ?? 0) + 1}: ${deck.slides[index ?? 0]?.title}.`,
        exit: 'Stopped presenting.',
        export_pptx: 'Downloading the deck as an editable PowerPoint file (.pptx).',
        export_google_slides: 'Offered the user a button to save the deck to their Google Drive as Google Slides (Google asks for access on the first use).',
      };
      return { ok: true, result: said[action as DeckAction], diagram: stateOf(ctx) };
    }

    case 'search_catalog': {
      // Without the 101 blueprints the search still has the built-in ones
      await loadAllBlueprints().catch(() => undefined);
      const retrieved = retrieveCatalogContext(str(a.query) ?? '', {
        provider: str(a.provider),
        category: str(a.category),
      });
      return {
        ok: true,
        blueprints: retrieved.blueprints,
        components: retrieved.components,
        diagram: stateOf(ctx),
      };
    }

    case 'search_google_docs': {
      const query = str(a.query);
      if (!query) {
        return { ok: false, errors: ['search_google_docs requires a non-empty "query" string.'], diagram: stateOf(ctx) };
      }
      const limit = Math.min(12, Math.max(1, asInt(a.limit, 8)));
      const client = ctx.googleDocs ?? googleDocsApi;
      try {
        const res = await client.search(query, limit);
        return {
          ok: true,
          source: res.source,
          query: res.query,
          cached: res.cached,
          results: res.results.map((r) => ({
            parent: r.parent,
            uri: r.uri,
            id: r.id,
            content: clip(r.content, 1100),
          })),
          next: res.results.length > 0
            ? 'Call get_google_docs with the most relevant "parent" names for exact SDK APIs, DDL/SQL, CLI flags, and limits, and cite every used official "uri" in the documentation.'
            : 'No official Google documentation matched this query; try broader official Google product terms.',
          diagram: stateOf(ctx),
        };
      } catch (e) {
        return googleDocsErrorResponse(ctx, e);
      }
    }

    case 'get_google_docs': {
      const names = Array.isArray(a.names)
        ? a.names.filter((n): n is string => typeof n === 'string' && n.trim() !== '').map((n) => n.trim()).slice(0, 5)
        : [];
      if (names.length === 0) {
        return {
          ok: false,
          errors: ['get_google_docs requires a non-empty "names" array of official "documents/..." names from search_google_docs or answer_google_docs.'],
          diagram: stateOf(ctx),
        };
      }
      const client = ctx.googleDocs ?? googleDocsApi;
      try {
        const res = await client.getDocuments(names, 6500);
        return {
          ok: true,
          source: res.source,
          cachedCount: res.cachedCount,
          fetchedCount: res.fetchedCount,
          documents: res.documents,
          citationNote: 'Ground your Low-Level Design & Implementation Guidelines strictly in these official Google docs and cite every used document via its exact "uri" (https://...).',
          diagram: stateOf(ctx),
        };
      } catch (e) {
        return googleDocsErrorResponse(ctx, e);
      }
    }

    case 'answer_google_docs': {
      const query = str(a.query);
      if (!query) {
        return { ok: false, errors: ['answer_google_docs requires a non-empty "query" string.'], diagram: stateOf(ctx) };
      }
      const client = ctx.googleDocs ?? googleDocsApi;
      try {
        const res = await client.answer(query);
        return {
          ok: true,
          source: res.source,
          query: res.query,
          cached: res.cached,
          ...(res.answerText != null ? { answerText: res.answerText } : {}),
          references: res.references,
          ...(res.results ? {
            results: res.results.map((r) => ({
              parent: r.parent,
              uri: r.uri,
              id: r.id,
              content: clip(r.content, 1100),
            })),
          } : {}),
          ...(res.fallback ? { fallback: res.fallback } : {}),
          ...(res.note ? { note: res.note } : {}),
          citationNote: 'Cite the official "references" URIs (https://...) in your documentation. Call get_google_docs on any reference name when you need exact code, SQL/DDL, or CLI syntax.',
          diagram: stateOf(ctx),
        };
      } catch (e) {
        return googleDocsErrorResponse(ctx, e);
      }
    }

    case 'create_diagram': {
      const store = storeOf(ctx);
      // Documentation alone does not count: the diagram is drawn on the page and the chapters stay
      const isEmpty = store.scene.nodes.length === 0 && store.scene.groups.length === 0;
      const label = typeof a.title === 'string' && a.title ? `Created “${a.title}”` : undefined;
      if (!isEmpty && a.new_page === true && ws != null) {
        // A separate diagram on its own page; the current one stays as it is
        const draft = new DiagramStore();
        const result = await draft.create(a as CreateRequest, { ...meta, label });
        if (result.ok) ws.addPage({ scene: draft.scene, label: label ?? 'Created the diagram', meta });
        return editResponse(ctx, result);
      }
      if (!isEmpty && a.replace !== true) {
        const scene = store.scene;
        return {
          ok: false,
          errors: [`The current page already has a diagram (${scene.nodes.length} nodes). Change it with edit_diagram. ` +
            (ws != null ? 'For a new, separate diagram call create_diagram again with new_page: true (keeps this one). ' : '') +
            'Use replace: true only if the user explicitly asked to replace this diagram or to start over.'],
          diagram: stateOf(ctx),
        };
      }
      const result = await store.create(a as CreateRequest, { ...meta, label });
      if (result.ok) ws?.showView('diagram');
      return editResponse(ctx, result);
    }

    case 'edit_diagram': {
      const store = storeOf(ctx);
      const req = a as EditRequest;
      const base = typeof req.base_version === 'number' ? req.base_version : undefined;
      const current = store.scene.version;
      const stale = base != null && base !== current
        ? `The diagram is at version ${current}, not ${base} (it was changed in the meantime, e.g. by hand). ` +
          'The state below is current; check that the edit still fits it.'
        : undefined;
      // Connecting a diagram that was drawn without connections lays it out from them
      const result = await store.editConnectingNewDiagram(req, { ...meta, label: typeof req.summary === 'string' && req.summary.trim() ? req.summary.trim() : undefined });
      if (result.ok) follow(ws, result.changes);
      return editResponse(ctx, result, stale);
    }

    case 'write_text':
    case 'write_table': {
      const store = storeOf(ctx);
      const kind = name === 'write_table' ? 'table' : 'text';
      const input: BlockInput = { ...(a as BlockInput), kind };
      const existed = input.id != null && store.scene.blocks.some((b) => b.id === input.id);
      const result = store.edit({ write_blocks: [input] }, { ...meta, label: blockLabel(kind, input, existed, str(a.summary)) });
      const id = result.ok ? [...result.changes.addedBlocks, ...result.changes.updatedBlocks][0] : undefined;
      // The chapter is shown in the documentation tab as soon as it is written
      if (id != null) ws?.showView('doc', { chapter: id });
      const response = editResponse(ctx, result);
      if (id != null) response.id = id;
      return response;
    }

    case 'tidy_layout': {
      const store = storeOf(ctx);
      const dir = typeof a.direction === 'string' ? a.direction.toUpperCase() : undefined;
      await store.relayout({ ...meta, label: dir ? `Laid out ${dir === 'TB' ? 'top to bottom' : 'left to right'}` : undefined },
        dir === 'TB' || dir === 'TD' ? 'TB' : dir === 'LR' ? 'LR' : undefined);
      ws?.showView('diagram');
      return { ok: true, result: 'Laid out again.', diagram: stateOf(ctx) };
    }

    case 'undo': {
      const steps = asInt(a.steps, 1);
      const store = storeOf(ctx);
      const done = store.undo(steps);
      if (done) follow(ws, store.lastChange?.changes);
      return { ok: done, result: done ? `Undid ${steps} change(s).` : 'Nothing to undo on this page.', diagram: stateOf(ctx) };
    }

    case 'redo': {
      const steps = asInt(a.steps, 1);
      const store = storeOf(ctx);
      const done = store.redo(steps);
      if (done) follow(ws, store.lastChange?.changes);
      return { ok: done, result: done ? `Redid ${steps} change(s).` : 'Nothing to redo on this page.', diagram: stateOf(ctx) };
    }

    case 'new_page': {
      const missing = needsPages(ctx);
      if (missing || ws == null) return missing!;
      const page = ws.addPage({ title: str(a.title), label: 'New page', meta });
      return { ok: true, result: `Opened the new page ${page.id}.`, diagram: stateOf(ctx) };
    }

    case 'switch_page': {
      const missing = needsPages(ctx);
      if (missing || ws == null) return missing!;
      const ref = str(a.page);
      const viewArg = str(a.view)?.toLowerCase();
      const docRef = ref != null && DOC_WORDS.test(ref);
      const dashRef = ref != null && DASH_WORDS.test(ref) && ws.active.store.scene.dashboard != null && ws.pages.length === 1;
      const deckRef = ref != null && DECK_WORDS.test(ref) && ws.active.store.scene.deck != null && ws.pages.length === 1;
      const pageRef = docRef
        ? str(ref!.replace(new RegExp(DOC_WORDS.source, 'gi'), ' ').replace(/\b(of|the|for|a|al|lui|despre|open|show)\b/gi, ' '))
        : dashRef || deckRef
          ? undefined
          : ref;

      let targetView: PageView = 'diagram';
      if (viewArg != null) {
        if (/^doc/.test(viewArg)) targetView = 'doc';
        else if (/^dash/.test(viewArg)) targetView = 'dashboard';
        else if (/^board|^explor|^scratch/.test(viewArg)) targetView = 'board';
        else if (/^deck|^slide|^present|^motion|^video|^anim/.test(viewArg)) targetView = 'deck';
        else targetView = 'diagram';
      } else if (docRef) {
        targetView = 'doc';
      } else if (dashRef) {
        targetView = 'dashboard';
      } else if (deckRef) {
        targetView = 'deck';
      }

      const r = ws.findPage(pageRef);
      if (r.item == null) return { ok: false, errors: [r.error ?? 'No such page.'], diagram: stateOf(ctx) };
      const chapter = str(a.chapter);
      const blocks = r.item.store.scene.blocks;
      const found = chapter != null ? resolveBlock(chapter, blocks) : undefined;
      if (found != null && found.item == null) {
        return { ok: false, errors: [`switch_page: ${found.error ?? `no chapter "${chapter}"`}`], diagram: stateOf(ctx) };
      }
      if (found != null) targetView = 'doc';
      // When switching to another page without naming a specific view, show its primary surface if it has no diagram
      if (viewArg == null && !docRef && !dashRef && !deckRef && found == null) {
        const s = r.item.store.scene;
        if (s.nodes.length === 0 && s.groups.length === 0) {
          if (s.dashboard != null) targetView = 'dashboard';
          else if (s.deck != null) targetView = 'deck';
        }
      }
      ws.showView(targetView, { page: r.item.id, chapter: found?.item?.id });
      const notes = [r.note, found?.note].filter((x): x is string => x != null);
      const shown = ws.view === 'doc'
        ? (blocks.length === 0 ? 'its documentation tab (no chapters yet)' : 'its documentation tab')
        : ws.view === 'dashboard'
          ? 'its dashboard tab'
          : ws.view === 'deck'
            ? 'its deck tab'
            : 'its diagram';
      return { ok: true, result: `Now on ${r.item.id}, showing ${shown}.`, ...(notes.length ? { understood: notes } : {}), diagram: stateOf(ctx) };
    }

    case 'rename_page': {
      const missing = needsPages(ctx);
      if (missing || ws == null) return missing!;
      const title = str(a.title);
      const r = ws.findPage(str(a.page));
      if (r.item == null || title == null) {
        return { ok: false, errors: [title == null ? 'rename_page needs a title.' : r.error ?? 'No such page.'], diagram: stateOf(ctx) };
      }
      ws.renamePage(r.item.id, title, { ...meta, label: `Renamed the page to “${title}”` });
      return { ok: true, result: `Renamed ${r.item.id}.`, diagram: stateOf(ctx) };
    }

    case 'delete_page': {
      const missing = needsPages(ctx);
      if (missing || ws == null) return missing!;
      const r = ws.findPage(str(a.page));
      if (r.item == null) return { ok: false, errors: [r.error ?? 'No such page.'], diagram: stateOf(ctx) };
      if (ws.pages.length <= 1) {
        return { ok: false, errors: ['This is the only page and cannot be closed. To clear it, ask the user and use create_diagram with replace: true.'], diagram: stateOf(ctx) };
      }
      const title = ws.pageTitle(r.item);
      ws.removePage(r.item.id);
      return { ok: true, result: `Closed the page "${title}" (it stays in the diagram history).`, diagram: stateOf(ctx) };
    }

    case 'change_view': {
      const view = ctx.view;
      const action = String(a.action ?? 'fit').toLowerCase();
      const targets = Array.isArray(a.targets) ? a.targets.map(String) : typeof a.targets === 'string' ? [a.targets] : [];
      // A chapter is "focused" by opening it in the documentation tab
      const scene = storeOf(ctx).scene;
      const chapter = action === 'focus' && ws != null
        ? targets.map((t) => scene.blocks.find((b) => b.id === t)).find((b) => b != null)
        : undefined;
      if (chapter != null) {
        ws!.showView('doc', { chapter: chapter.id });
        return { ok: true, result: `Opened the chapter ${chapter.id} in the documentation tab.` };
      }
      if (view == null) return { ok: false, errors: ['The view cannot be changed here.'] };
      // Zooming is about the diagram: show it if the documentation was open
      ws?.showView('diagram');
      switch (action) {
        case 'zoom_in': view.zoomIn(); break;
        case 'zoom_out': view.zoomOut(); break;
        case 'actual_size': view.actualSize(); break;
        case 'focus': {
          const store = storeOf(ctx);
          const ids = targets.flatMap((t) => {
            if (store.scene.nodes.some((n) => n.id === t) || store.scene.groups.some((g) => g.id === t)) return [t];
            const n = store.scene.nodes.find((x) => x.label.toLowerCase() === t.toLowerCase());
            return n != null ? [n.id] : [];
          });
          if (ids.length === 0 || !view.focus(ids)) {
            return { ok: false, errors: [`Nothing to focus on: ${targets.join(', ') || 'no targets'} (use ids from the state).`] };
          }
          break;
        }
        default: view.fit();
      }
      return { ok: true, result: 'View changed.' };
    }

    case 'inspect_gcp_inventory': {
      const projectId = str(a.project_id);
      if (!projectId) {
        return { ok: false, errors: ['inspect_gcp_inventory requires a project_id.'], diagram: stateOf(ctx) };
      }
      try {
        const infra = ctx.gcpInfra ?? gcpInfraApi;
        const result = await infra.inventory(projectId);
        return {
          ok: true,
          project_id: result.projectId,
          source: result.source,
          ...(result.note ? { note: result.note } : {}),
          asset_count: result.assets.length,
          assets: result.assets.slice(0, 60),
          result: `Scanned "${result.projectId}" (read-only, ${result.source}): found ${result.assets.length} live GCP resource(s).`,
          diagram: stateOf(ctx),
        };
      } catch (e) {
        return {
          ok: false,
          errors: [e instanceof Error ? e.message : String(e)],
          diagram: stateOf(ctx),
        };
      }
    }

    case 'audit_data_for_architecture': {
      const goal = str(a.goal) ?? 'Production Google Cloud architecture grounded in attached data';
      const projectId = str(a.project_id);
      const draw = a.draw_diagram === true;
      const newPage = a.new_page === true;

      const sources = await listAllDataSources();
      const tables: TableSchemaInfo[] = [];
      for (const s of sources) {
        try {
          const found = await inspectDataSchema({ source: s.id, profile: s.id === 'local' });
          tables.push(...found.tables);
        } catch {
          // Skip unavailable source cleanly
        }
      }

      let gcpInventory: GcpAssetSummary[] = [];
      let inventoryWarning: string | undefined;
      if (projectId) {
        try {
          const infra = ctx.gcpInfra ?? gcpInfraApi;
          const inv = await infra.inventory(projectId);
          gcpInventory = inv.assets;
        } catch (e) {
          inventoryWarning = e instanceof Error ? e.message : String(e);
        }
      }

      const audit = auditDataForArchitecture({ tables, goal, gcpInventory });

      if (draw) {
        const targetStore = newPage && ws != null
          ? ws.addPage({ title: audit.suggestedDiagram.title, label: 'Data-driven architecture', meta }).store
          : storeOf(ctx);
        const created = await targetStore.create(audit.suggestedDiagram, {
          ...meta,
          label: `Data-driven architecture (${audit.tableCount} tables)`,
        });
        if (!created.ok) {
          return { ok: false, errors: created.errors, diagram: stateOf(ctx) };
        }
        ws?.showView('diagram');
      }

      return {
        ok: true,
        result: `Audited ${audit.tableCount} table(s) across ${audit.dataSourceCount} data source(s) (${audit.totalRows.toLocaleString()} total rows): found ${audit.gaps.length} gap(s) and recommended ${audit.recommendedServices.length} GCP services.${draw ? ' Drew the architecture and Data Inventory/Gaps chapters on the page.' : ''}`,
        goal: audit.goal,
        have_assets: audit.haveAssets,
        existing_gcp_infra: audit.existingGcpInfra.slice(0, 40),
        ...(inventoryWarning ? { inventory_warning: inventoryWarning } : {}),
        missing_and_gaps: audit.gaps,
        recommended_services: audit.recommendedServices,
        diagram: stateOf(ctx),
      };
    }

    case 'run_setup_wizard': {
      const store = storeOf(ctx);
      const scene = store.scene;
      const goal = str(a.goal);
      const envRaw = str(a.environment)?.toLowerCase();
      const env: TargetEnvironment | undefined = envRaw === 'dev' || envRaw === 'staging' || envRaw === 'prod' ? envRaw : undefined;
      const styleRaw = str(a.iac_style)?.toLowerCase();
      const iacStyle: IacStyle | undefined = styleRaw === 'native' || styleRaw === 'fabric' || styleRaw === 'registry' ? styleRaw : undefined;
      const opts: Partial<ImplementationOptions> = {};
      const projectId = str(a.project_id);
      const region = str(a.region);
      if (projectId) opts.projectId = projectId;
      if (region) opts.region = region;
      if (env) opts.environment = env;
      if (iacStyle) opts.iacStyle = iacStyle;

      const bundle = generateImplementationBundle(scene, opts);
      const autoRun = a.auto_run !== false;
      ctx.studio?.openImplement?.({ ...bundle.options, tab: 'wizard', autoRun, ...(goal ? { goal } : {}) });
      return {
        ok: true,
        result: `Opened the Step-by-Step GCP Setup Wizard${autoRun ? ' and started automated safe setup in order: 1) GCP Project & Auth → 2) Data & Live Infra Discovery → 3) Architecture & Docs → 4) Offline Terraform Validate → 5) Read-Only Plan → 6) Live Cloud Audit Logs' : ''}. Cloud-mutating steps (creating a project or applying Terraform) stay gated for human confirmation.`,
        steps: [
          '1. GCP Project & Auth',
          '2. Data & Live Infra Discovery',
          '3. Architecture & Docs',
          '4. Validate Terraform & App',
          '5. Read-Only Plan',
          '6. Approve Apply & Live Logs',
        ],
        auto_run: autoRun,
        target: bundle.options,
        readiness: bundle.readiness,
        diagram: stateOf(ctx),
      };
    }

    case 'prepare_implementation': {
      const scene = storeOf(ctx).scene;
      if (scene.nodes.length === 0 && scene.groups.length === 0) {
        return {
          ok: false,
          errors: ['Draw or load an architecture diagram first before generating an implementation bundle.'],
          diagram: stateOf(ctx),
        };
      }
      const envRaw = str(a.environment)?.toLowerCase();
      const env: TargetEnvironment | undefined = envRaw === 'dev' || envRaw === 'staging' || envRaw === 'prod' ? envRaw : undefined;
      const styleRaw = str(a.iac_style)?.toLowerCase();
      const iacStyle: IacStyle | undefined = styleRaw === 'native' || styleRaw === 'fabric' || styleRaw === 'registry' ? styleRaw : undefined;
      const opts: Partial<ImplementationOptions> = {};
      const projectId = str(a.project_id);
      const region = str(a.region);
      if (projectId) opts.projectId = projectId;
      if (region) opts.region = region;
      if (env) opts.environment = env;
      if (iacStyle) opts.iacStyle = iacStyle;
      if (typeof a.include_agent_scaffold === 'boolean') opts.includeAgentScaffold = a.include_agent_scaffold;

      const bundle = generateImplementationBundle(scene, opts);
      ctx.studio?.openImplement?.(bundle.options);
      return {
        ok: true,
        result: `Prepared ${bundle.files.length}-file implementation bundle for "${bundle.title}" (readiness ${bundle.readiness.score}%, ${bundle.apis.length} GCP APIs, ${bundle.serviceAccounts.length} least-privilege service accounts, style: ${bundle.options.iacStyle}).`,
        readiness: bundle.readiness,
        apis: bundle.apis,
        service_accounts: bundle.serviceAccounts.map((sa) => ({ id: sa.accountId, workload: sa.label, roles: sa.roles.map((r) => r.role) })),
        matched_references: bundle.mappings
          .filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external')
          .map((m) => ({
            component: m.label,
            tech: m.tech,
            fabric: m.fabric?.label,
            registry: m.registry?.label,
            agents_cli: m.agentsCli?.label,
          })),
        files: bundle.files.map((f) => f.path),
        diagram: stateOf(ctx),
      };
    }

    case 'get_project_build_plan': {
      const scope = getProjectScope();
      const tables = listUserTables().map((t) => ({
        name: t.name,
        rows: t.rowCount,
        columns: t.columns.map((c) => c.name),
        description: t.description,
      }));
      return {
        ok: true,
        project: scope?.name ?? storeOf(ctx).scene.title ?? 'Untitled project',
        brief: scope?.brief ?? '',
        build_spec: scope?.buildSpec ?? null,
        github: scope?.github ?? null,
        tables,
        result: scope?.buildSpec
          ? `Build plan for "${scope.buildSpec.productName}": ${scope.buildSpec.modules.length} modules, ${scope.buildSpec.techStack.length} stack technologies${scope.github ? `, linked to GitHub repo ${scope.github.repo}` : ''}.`
          : 'No structured build spec is attached yet; use the project brief, documentation chapters, and tables to understand what to build.',
        diagram: stateOf(ctx),
      };
    }

    case 'sync_github_repo': {
      const scope = getProjectScope();
      const repo = str(a.repo) ?? scope?.github?.repo;
      ctx.studio?.openGithubSync?.(repo ? { repo } : undefined);
      return {
        ok: true,
        repo: repo ?? null,
        github: scope?.github ?? null,
        result: repo
          ? `Opened GitHub Repository Sync for "${repo}". Confirm the repository details in the dialog to auto-create (if new) and sync README, AGENT_PROMPT, Build Spec, docs, SQL queries, deck outline, CSV datasets & Terraform scaffold.`
          : 'Opened GitHub Repository Sync. Enter a new repository name or existing GitHub URL in the dialog to create and sync the full project.',
        diagram: stateOf(ctx),
      };
    }

    default:
      return { ok: false, errors: [`Unknown function ${name}.`] };
  }
}
