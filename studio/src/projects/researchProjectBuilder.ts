/**
 * Deterministic Studio Project Builder for parsed `.docx` research reports.
 *
 * Given a `ParsedDocx` and a `ResearchProjectBlueprint` (from Gemini multimodal
 * extraction or the offline fallback), this module:
 *   1. Materializes every extracted table into an isolated in-memory SQLite-Wasm
 *      database and serializes it into IndexedDB `NewTable` records.
 *   2. Validates and executes every Dashboard & Board widget SQL query through
 *      the studio's read-only SQL guard — dropping or repairing any invalid SQL
 *      so the built project never opens with broken cards.
 *   3. Builds and ELK-lays-out every architecture/ecosystem diagram with clean,
 *      non-overlapping coordinates.
 *   4. Builds the Executive Slide Deck bound to verified live SQL results.
 *   5. Assembles a complete Docs reference book combining Gemini's executive
 *      insights with EVERY section, table, and citation from the source `.docx`.
 */
import type { Database } from 'sql.js';
import {
  createIsolatedDatabase,
  sanitizeSqlIdentifier,
  userTableName,
  type ImportedRowsInput,
  type QueryExecutionResult,
} from '../data/sqlEngine';
import { bindSqlParams, validateReadOnlySql } from '../data/sqlGuard';
import {
  buildDashboard,
  filterParamsOf,
  WIDGET_KINDS,
  VALUE_FORMATS,
  type ColSpan,
  type CreateDashboardRequest,
  type DashboardSpec,
  type DashboardWidgetInput,
  type ValueFormat,
  type WidgetKind,
} from '../engine/dashboard';
import {
  buildDeck,
  DECK_THEMES,
  generateDeckFromPage,
  SLIDE_LAYOUTS,
  syncDeckData,
  type CreateDeckRequest,
  type DeckThemeName,
  type SlideInput,
  type SlideLayout,
} from '../engine/deck';
import { layoutScene } from '../engine/layout';
import { applyEdit, buildScene, type BlockInput, type CreateRequest, type EdgeInput, type GroupInput, type NodeInput } from '../engine/ops';
import { reflowBlocks } from '../engine/blocks';
import { normalize, slugify } from '../engine/resolve';
import { COLORS, DIAGRAM_TYPES, GROUP_KINDS, NODE_KINDS, PROVIDERS, type ColorName, type DiagramType, type Scene } from '../engine/types';
import { Workspace, type PageView } from '../engine/workspace';
import type { ParsedDocx } from './docxParser';
import { cleanBrief, cleanName, defaultSources, type NewProject, type NewTable, type ProjectBuildSpec } from './projectStore';
import type {
  ResearchDiagramBlueprint,
  ResearchProjectBlueprint,
  ResearchTableBlueprint,
  ResearchWidgetBlueprint,
} from './researchTypes';

export interface BuiltResearchSummary {
  projectName: string;
  tablesCount: number;
  widgetsCount: number;
  boardCount: number;
  slidesCount: number;
  diagramsCount: number;
  pagesCount: number;
  chaptersCount: number;
  citationsCount: number;
  warnings: string[];
}

export interface BuiltResearchResult {
  project: NewProject;
  summary: BuiltResearchSummary;
}

const VALID_WIDGET_KINDS = new Set<string>(WIDGET_KINDS);
const VALID_VALUE_FORMATS = new Set<string>(VALUE_FORMATS);
const VALID_COLORS = new Set<string>(COLORS);
const VALID_NODE_KINDS = new Set<string>(NODE_KINDS);
const VALID_GROUP_KINDS = new Set<string>(GROUP_KINDS);
const VALID_PROVIDERS = new Set<string>(PROVIDERS);
const VALID_DIAGRAM_TYPES = new Set<string>(DIAGRAM_TYPES);
const VALID_SLIDE_LAYOUTS = new Set<string>(SLIDE_LAYOUTS);
const VALID_DECK_THEMES = new Set<string>(DECK_THEMES);

function coerceCellValue(raw: unknown, colType: 'TEXT' | 'INTEGER' | 'REAL'): string | number | null {
  if (raw === null || raw === undefined) return null;
  if (colType === 'TEXT') {
    if (typeof raw === 'boolean') return raw ? 'true' : 'false';
    return String(raw).trim();
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return colType === 'INTEGER' ? Math.round(raw) : raw;
  }
  const s = String(raw).trim();
  if (!s || /^(-|—|n\/a|null|none)$/i.test(s)) return null;
  const cleaned = s.replace(/[€$£,\s%]/g, '').replace(/−/g, '-');
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return colType === 'INTEGER' ? Math.round(num) : num;
}

interface MaterializedTable {
  originalName: string;
  tableName: string;
  description: string;
  columns: { name: string; type: 'TEXT' | 'INTEGER' | 'REAL'; description?: string }[];
  rowCount: number;
  stored: NewTable;
}

function materializeTable(
  db: Database,
  rawTable: ResearchTableBlueprint,
  index: number,
  usedNames: Set<string>,
  baseTimestamp: number,
): MaterializedTable | null {
  if (!rawTable || !Array.isArray(rawTable.columns) || rawTable.columns.length === 0) return null;
  const rowsRaw = Array.isArray(rawTable.rows) ? rawTable.rows : [];
  if (rowsRaw.length === 0) return null;

  let tableName = userTableName(rawTable.name || `research_table_${index + 1}`, `research_table_${index + 1}`);
  let suffix = 2;
  while (usedNames.has(tableName)) {
    tableName = `${userTableName(rawTable.name || `research_table_${index + 1}`, `research_table_${index + 1}`)}_${suffix++}`;
  }
  usedNames.add(tableName);

  const usedCols = new Set<string>();
  const columns = rawTable.columns.slice(0, 24).map((c, ci) => {
    const base = sanitizeSqlIdentifier(c?.name || `col_${ci + 1}`, `col_${ci + 1}`);
    let name = base;
    let n = 2;
    while (usedCols.has(name)) name = `${base}_${n++}`;
    usedCols.add(name);
    const rawType = String(c?.type ?? 'TEXT').toUpperCase();
    const type: 'TEXT' | 'INTEGER' | 'REAL' =
      rawType === 'INTEGER' || rawType === 'INT' || rawType === 'INT64'
        ? 'INTEGER'
        : rawType === 'REAL' || rawType === 'FLOAT' || rawType === 'NUMERIC' || rawType === 'NUMBER'
          ? 'REAL'
          : 'TEXT';
    return {
      name,
      type,
      ...(typeof c?.description === 'string' && c.description.trim() ? { description: c.description.trim() } : {}),
    };
  });

  const normalizedRows: (string | number | null)[][] = rowsRaw.slice(0, 500).map((r) => {
    const arr = Array.isArray(r) ? r : [r];
    return columns.map((col, ci) => coerceCellValue(arr[ci], col.type));
  });

  // If a column declared INTEGER/REAL ended up all-null while raw values had text, fall back to TEXT
  for (let ci = 0; ci < columns.length; ci++) {
    if (columns[ci].type !== 'TEXT') {
      const hasAnyNum = normalizedRows.some((r) => r[ci] !== null);
      const hadRawText = rowsRaw.some((r) => Array.isArray(r) && r[ci] != null && String(r[ci]).trim() !== '');
      if (!hasAnyNum && hadRawText) {
        columns[ci].type = 'TEXT';
        for (let ri = 0; ri < normalizedRows.length; ri++) {
          const r = rowsRaw[ri];
          normalizedRows[ri][ci] = Array.isArray(r) && r[ci] != null ? String(r[ci]).trim() : null;
        }
      }
    }
  }

  db.run(`DROP TABLE IF EXISTS "${tableName}";`);
  const colsDef = columns.map((c) => `"${c.name}" ${c.type}`).join(', ');
  db.run(`CREATE TABLE "${tableName}" (${colsDef});`);
  const placeholders = columns.map(() => '?').join(', ');
  const stmt = db.prepare(`INSERT INTO "${tableName}" VALUES (${placeholders});`);
  db.run('BEGIN TRANSACTION;');
  try {
    for (const row of normalizedRows) stmt.run(row);
    db.run('COMMIT;');
  } catch (e) {
    db.run('ROLLBACK;');
    throw e;
  } finally {
    stmt.free();
  }

  const description = (rawTable.description || `Extracted research dataset "${tableName}"`).trim().slice(0, 260);
  const columnTypes: Record<string, string> = {};
  const columnDescriptions: Record<string, string> = {};
  for (const col of columns) {
    columnTypes[col.name] = col.type;
    if (col.description) columnDescriptions[col.name] = col.description;
  }

  const importPayload: ImportedRowsInput = {
    tableName,
    columns: columns.map((c) => c.name),
    rows: normalizedRows,
    dataset: 'research_extract',
    datasetLabel: 'Research Extract',
    description,
    columnTypes,
    columnDescriptions,
  };

  const stored: NewTable = {
    tableName,
    kind: 'rows',
    fileName: `${tableName}.rows.json`,
    bytes: new TextEncoder().encode(JSON.stringify(importPayload)),
    loadedAt: baseTimestamp + index,
    description,
  };

  return {
    originalName: rawTable.name,
    tableName,
    description,
    columns,
    rowCount: normalizedRows.length,
    stored,
  };
}

function executeIsolatedSql(
  db: Database,
  rawSql: string,
  params: Record<string, string>,
): QueryExecutionResult {
  const executedAt = new Date().toISOString();
  const started = performance.now();
  const boundRaw = bindSqlParams(rawSql, params, 'sqlite');
  const check = validateReadOnlySql(boundRaw, { maxRows: 1000, dialect: 'sqlite' });
  if (!check.ok) {
    return {
      ok: false,
      source: 'local',
      sql: rawSql.trim(),
      boundSql: boundRaw.trim(),
      columns: [],
      rows: [],
      rowCount: 0,
      truncated: false,
      durationMs: Math.round((performance.now() - started) * 10) / 10,
      executedAt,
      error: check.error,
    };
  }
  db.run('PRAGMA query_only = ON;');
  try {
    const stmt = db.prepare(check.sql);
    try {
      const columns = stmt.getColumnNames();
      const rows: (string | number | boolean | null)[][] = [];
      let truncated = false;
      while (stmt.step()) {
        if (rows.length >= 1000) {
          truncated = true;
          break;
        }
        rows.push(
          stmt.get().map((v) => (v instanceof Uint8Array ? `<${v.length} bytes>` : v)) as (
            | string
            | number
            | boolean
            | null
          )[],
        );
      }
      return {
        ok: true,
        source: 'local',
        sql: check.displaySql,
        boundSql: check.sql,
        columns,
        rows,
        rowCount: rows.length,
        truncated,
        durationMs: Math.round((performance.now() - started) * 10) / 10,
        executedAt,
      };
    } finally {
      stmt.free();
    }
  } catch (e) {
    return {
      ok: false,
      source: 'local',
      sql: check.displaySql,
      boundSql: check.sql,
      columns: [],
      rows: [],
      rowCount: 0,
      truncated: false,
      durationMs: Math.round((performance.now() - started) * 10) / 10,
      executedAt,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    db.run('PRAGMA query_only = OFF;');
  }
}

function rewriteTableAliases(sql: string, aliasMap: Map<string, string>): string {
  let out = sql;
  for (const [from, to] of aliasMap) {
    if (from === to) continue;
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), to);
  }
  return out;
}

function cleanRedundantUnit(unit: string | undefined, format: ValueFormat | undefined): string | undefined {
  const u = unit?.trim().slice(0, 20);
  if (!u) return undefined;
  if (format === 'percent' && /^(%|pct|percent|percentage)$/i.test(u)) return undefined;
  if (format === 'currency_eur' && /^(€|eur|euro|euros)$/i.test(u)) return undefined;
  if (format === 'currency_usd' && /^(\$|usd|dollar|dollars)$/i.test(u)) return undefined;
  if (format === 'currency_gbp' && /^(£|gbp|pound|pounds)$/i.test(u)) return undefined;
  if (format === 'ms' && /^(ms|msec|milliseconds?)$/i.test(u)) return undefined;
  return u;
}

function sanitizeWidgetInput(w: ResearchWidgetBlueprint, aliasMap: Map<string, string>): DashboardWidgetInput | null {
  if (!w || typeof w.sql !== 'string' || !w.sql.trim() || typeof w.title !== 'string' || !w.title.trim()) {
    return null;
  }
  const kind: WidgetKind = VALID_WIDGET_KINDS.has(w.kind) ? (w.kind as WidgetKind) : 'bar';
  const format: ValueFormat | undefined =
    w.format && VALID_VALUE_FORMATS.has(w.format) ? (w.format as ValueFormat) : undefined;
  const unit = cleanRedundantUnit(w.unit, format);
  const color: ColorName | undefined =
    w.color && VALID_COLORS.has(w.color) ? (w.color as ColorName) : undefined;
  const sql = rewriteTableAliases(w.sql.trim(), aliasMap);

  return {
    ...(w.id ? { id: w.id } : {}),
    title: w.title.trim().slice(0, 110),
    ...(w.subtitle ? { subtitle: w.subtitle.trim().slice(0, 160) } : {}),
    kind,
    source: 'local',
    sql,
    ...(w.x_field ? { x_field: w.x_field } : {}),
    ...(Array.isArray(w.y_fields) && w.y_fields.length > 0 ? { y_fields: w.y_fields.map(String) } : {}),
    ...(w.series_field ? { series_field: w.series_field } : {}),
    ...(format ? { format } : {}),
    ...(unit ? { unit } : {}),
    ...(typeof w.col_span === 'number' ? { col_span: w.col_span } : {}),
    ...(color ? { color } : {}),
    ...(w.explanation ? { explanation: w.explanation.trim().slice(0, 320) } : {}),
    ...(w.chart_config && typeof w.chart_config === 'object' ? { chart_config: w.chart_config } : {}),
  };
}

/** Keeps the top KPI row balanced to 12 columns when a KPI card is dropped. */
function rebalanceLeadingKpiRow(widgets: DashboardWidgetInput[]): void {
  let kpiCount = 0;
  while (kpiCount < widgets.length && widgets[kpiCount].kind === 'kpi') kpiCount++;
  if (kpiCount === 0 || kpiCount > 4) return;
  const spanMap: Record<number, ColSpan> = { 1: 12, 2: 6, 3: 4, 4: 3 };
  const span = spanMap[kpiCount];
  for (let i = 0; i < kpiCount; i++) {
    widgets[i].col_span = span;
  }
}

/** Builds clean fallback dashboard widgets directly from materialized SQLite tables if every model query failed. */
function buildAutoDashboardWidgets(tables: MaterializedTable[]): DashboardWidgetInput[] {
  const widgets: DashboardWidgetInput[] = [];
  for (const t of tables.slice(0, 4)) {
    const numCol = t.columns.find((c) => c.type === 'INTEGER' || c.type === 'REAL');
    const textCol = t.columns.find((c) => c.type === 'TEXT');
    if (textCol && numCol && t.rowCount >= 2 && t.rowCount <= 25) {
      widgets.push({
        id: `chart_${t.tableName}`,
        title: t.description.slice(0, 76),
        kind: t.rowCount > 6 ? 'horizontal_bar' : 'bar',
        source: 'local',
        sql: `SELECT "${textCol.name}", "${numCol.name}" FROM "${t.tableName}" LIMIT 20`,
        x_field: textCol.name,
        y_fields: [numCol.name],
        col_span: 6,
        color: 'blue',
        explanation: t.description,
      });
    } else {
      widgets.push({
        id: `tbl_${t.tableName}`,
        title: t.description.slice(0, 76),
        kind: 'table',
        source: 'local',
        sql: `SELECT * FROM "${t.tableName}" LIMIT 40`,
        col_span: 12,
        explanation: t.description,
      });
    }
  }
  return widgets;
}

function sanitizeDiagramToCreateRequest(diag: ResearchDiagramBlueprint): CreateRequest | null {
  if (!diag || !Array.isArray(diag.nodes) || diag.nodes.length === 0) return null;

  const groupIds = new Set<string>();
  const groupIdMap = new Map<string, string>();
  const groups: GroupInput[] = [];

  for (const g of Array.isArray(diag.groups) ? diag.groups : []) {
    const label = typeof g?.label === 'string' ? g.label.trim() : '';
    if (!label) continue;
    const rawId = typeof g.id === 'string' && g.id.trim() ? g.id.trim() : label;
    let id = slugify(rawId);
    let n = 2;
    while (groupIds.has(id)) id = `${slugify(rawId)}_${n++}`;
    groupIds.add(id);
    groupIdMap.set(rawId, id);
    groupIdMap.set(slugify(rawId), id);
    const kind = g.kind && VALID_GROUP_KINDS.has(g.kind.toLowerCase()) ? g.kind.toLowerCase() : 'system';
    const color = g.color && VALID_COLORS.has(g.color.toLowerCase()) ? g.color.toLowerCase() : undefined;
    groups.push({
      id,
      label: label.slice(0, 64),
      kind,
      ...(color ? { color } : {}),
    });
  }
  // Wire valid group parents without cycles
  for (let i = 0; i < (diag.groups ?? []).length && i < groups.length; i++) {
    const rawParent = diag.groups?.[i]?.parent;
    if (!rawParent) continue;
    const mapped = groupIdMap.get(rawParent) ?? groupIdMap.get(slugify(rawParent));
    if (mapped && mapped !== groups[i].id) {
      groups[i].parent = mapped;
    }
  }

  const nodeIds = new Set<string>();
  const nodeIdMap = new Map<string, string>();
  const nodes: NodeInput[] = [];

  for (const n of diag.nodes.slice(0, 32)) {
    const label = typeof n?.label === 'string' ? n.label.trim() : '';
    if (!label) continue;
    const rawId = typeof n.id === 'string' && n.id.trim() ? n.id.trim() : label;
    let id = slugify(rawId);
    let suffix = 2;
    while (nodeIds.has(id) || groupIds.has(id)) id = `${slugify(rawId)}_${suffix++}`;
    nodeIds.add(id);
    nodeIdMap.set(rawId, id);
    nodeIdMap.set(slugify(rawId), id);
    nodeIdMap.set(normalize(label), id);

    const kind = n.kind && VALID_NODE_KINDS.has(n.kind.toLowerCase()) ? n.kind.toLowerCase() : 'component';
    const provider = n.provider && VALID_PROVIDERS.has(n.provider.toLowerCase()) ? n.provider.toLowerCase() : undefined;
    const color = n.color && VALID_COLORS.has(n.color.toLowerCase()) ? n.color.toLowerCase() : undefined;
    const mappedGroup = n.group ? (groupIdMap.get(n.group) ?? groupIdMap.get(slugify(n.group))) : undefined;

    nodes.push({
      id,
      label: label.slice(0, 64),
      kind,
      ...(typeof n.tech === 'string' && n.tech.trim() ? { tech: n.tech.trim().slice(0, 48) } : {}),
      ...(provider ? { provider } : {}),
      ...(typeof n.description === 'string' && n.description.trim() ? { description: n.description.trim().slice(0, 180) } : {}),
      ...(mappedGroup ? { group: mappedGroup } : {}),
      ...(color ? { color } : {}),
    });
  }
  if (nodes.length === 0) return null;

  const seenEdges = new Set<string>();
  const edges: EdgeInput[] = [];
  for (const e of Array.isArray(diag.edges) ? diag.edges : []) {
    if (!e?.from || !e?.to) continue;
    const from = nodeIdMap.get(e.from) ?? nodeIdMap.get(slugify(e.from)) ?? nodeIdMap.get(normalize(e.from));
    const to = nodeIdMap.get(e.to) ?? nodeIdMap.get(slugify(e.to)) ?? nodeIdMap.get(normalize(e.to));
    if (!from || !to || from === to) continue;
    const key = `${from}->${to}:${(e.label ?? '').trim().toLowerCase()}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push({
      from,
      to,
      ...(typeof e.label === 'string' && e.label.trim() ? { label: e.label.trim().slice(0, 56) } : {}),
      ...(e.style === 'dashed' || e.style === 'dotted' ? { style: e.style } : {}),
      ...(e.arrow === 'both' || e.arrow === 'none' ? { arrow: e.arrow } : {}),
    });
  }

  const diagramType: DiagramType =
    diag.diagram_type && VALID_DIAGRAM_TYPES.has(diag.diagram_type) ? diag.diagram_type : 'architecture';

  return {
    title: (diag.title || 'Architecture Overview').trim().slice(0, 90),
    ...(diag.subtitle ? { subtitle: diag.subtitle.trim().slice(0, 160) } : {}),
    diagram_type: diagramType,
    direction: diag.direction === 'TB' ? 'TB' : 'LR',
    groups,
    nodes,
    edges,
  };
}

function formatBuildSpecMarkdown(spec: ProjectBuildSpec): string {
  const parts: string[] = [
    `> [!IMPORTANT]\n> **What We Are Building — ${spec.productName}:** ${spec.objective}`,
  ];
  if (spec.targetUsers) {
    parts.push(`**Target Users & Evaluators:** ${spec.targetUsers}`);
  }
  if (spec.architectureSummary) {
    parts.push(`## Architecture Overview\n\n${spec.architectureSummary}`);
  }
  if (spec.modules.length > 0) {
    const modLines = spec.modules.map((m, i) => {
      const tech = m.tech && m.tech.length > 0 ? ` _(${m.tech.join(', ')})_` : '';
      const delivs = m.deliverables && m.deliverables.length > 0
        ? `\n  - **Deliverables:** ${m.deliverables.join('; ')}`
        : '';
      return `${i + 1}. **${m.name}**${tech} — ${m.purpose}${delivs}`;
    });
    parts.push(`## Core Modules to Build\n\n${modLines.join('\n')}`);
  }
  if (spec.techStack.length > 0) {
    parts.push(`## Technology Stack\n\n${spec.techStack.map((t) => `- \`${t}\``).join('\n')}`);
  }
  if (spec.dataModels && spec.dataModels.length > 0) {
    parts.push(`## Data Models & Warehouse Schemas\n\n${spec.dataModels.map((d) => `- ${d}`).join('\n')}`);
  }
  if (spec.milestones && spec.milestones.length > 0) {
    parts.push(`## Build Milestones\n\n${spec.milestones.map((m, i) => `${i + 1}. ${m}`).join('\n')}`);
  }
  if (spec.guardrails && spec.guardrails.length > 0) {
    parts.push(`## Guardrails & Constraints\n\n> [!WARNING]\n> ${spec.guardrails.join(' • ')}`);
  }
  return parts.join('\n\n');
}

function buildDocsBlocks(
  parsed: ParsedDocx,
  blueprint: ResearchProjectBlueprint,
  primaryDiagramTitle: string | null,
  tables: MaterializedTable[],
  buildSpec?: ProjectBuildSpec,
): BlockInput[] {
  const blocks: BlockInput[] = [];
  const usedTitles = new Set<string>();

  // Chapter 1: Executive Insights & Strategic Thesis (Gemini synthesis)
  const execParts: string[] = [];
  if (blueprint.headline) {
    execParts.push(`> [!IMPORTANT]\n> ${blueprint.headline}`);
  }
  if (primaryDiagramTitle) {
    execParts.push(`{{diagram | ${primaryDiagramTitle}}}`);
  }
  if (Array.isArray(blueprint.keyInsights) && blueprint.keyInsights.length > 0) {
    execParts.push('## Key Insights Extracted');
    execParts.push(
      blueprint.keyInsights
        .slice(0, 10)
        .filter((k) => k && (k.title || k.summary))
        .map((k) => {
          const metricTag = k.metric ? ` (**${k.metric}**)` : '';
          const catTag = k.category ? ` _[${k.category}]_` : '';
          return `- **${k.title || 'Insight'}**${metricTag}${catTag}: ${k.summary || ''}`.trim();
        })
        .join('\n'),
    );
  }
  if (tables.length > 0) {
    execParts.push('## Queryable Research Datasets');
    execParts.push(
      `Extracted **${tables.length} live SQLite ${tables.length === 1 ? 'table' : 'tables'}** from the report prose, tables, and ${parsed.images.length} embedded visual figure(s):`,
    );
    execParts.push(
      tables.map((t) => `- \`${t.tableName}\` (${t.rowCount} rows) — ${t.description}`).join('\n'),
    );
  }

  if (execParts.length > 0) {
    const title = 'Executive Insights & Summary';
    usedTitles.add(normalize(title));
    blocks.push({
      id: 'executive_insights',
      kind: 'text',
      title,
      text: execParts.join('\n\n'),
    });
  }

  // Chapter 2: Product & Engineering Build Plan (exact specification of what needs to be built)
  if (buildSpec && (buildSpec.modules.length > 0 || buildSpec.objective)) {
    const title = 'Product & Engineering Build Plan';
    usedTitles.add(normalize(title));
    blocks.push({
      id: 'build_spec',
      kind: 'text',
      title,
      text: formatBuildSpecMarkdown(buildSpec),
    });
  }

  // Gemini's additional synthesis chapters (skipping duplicates of Chapter 1)
  for (const ch of Array.isArray(blueprint.chapters) ? blueprint.chapters.slice(0, 4) : []) {
    if (!ch || typeof ch.markdown !== 'string' || !ch.markdown.trim()) continue;
    const title = (ch.title || 'Synthesis').trim().slice(0, 100);
    const norm = normalize(title);
    if (usedTitles.has(norm) || norm.includes('executiveinsights')) continue;
    usedTitles.add(norm);
    blocks.push({
      id: slugify(ch.id || title),
      kind: 'text',
      title,
      text: ch.markdown.trim(),
    });
  }

  // Full source research sections — preserve 100% of original prose, lists, and inline tables!
  for (let i = 0; i < parsed.sections.length; i++) {
    const sec = parsed.sections[i];
    if (!sec.markdown.trim()) continue;
    const title = sec.heading.trim().slice(0, 110);
    const norm = normalize(title);
    if (usedTitles.has(norm)) continue;
    usedTitles.add(norm);
    blocks.push({
      id: slugify(`section_${i + 1}_${title}`),
      kind: 'text',
      title,
      text: sec.markdown,
    });
  }

  // Works Cited / References chapter with clickable links
  if (parsed.citations.length > 0) {
    const citeLines = parsed.citations.map((c) => {
      if (c.url) {
        const safeLabel = (c.text || c.url).replace(/\[/g, '(').replace(/\]/g, ')');
        return `${c.index}. [${safeLabel}](${c.url})`;
      }
      return `${c.index}. ${c.text}`;
    });
    blocks.push({
      id: 'citations',
      kind: 'text',
      title: `Works Cited & Sources (${parsed.citations.length})`,
      text: citeLines.join('\n'),
    });
  }

  return blocks;
}

function sanitizeSlides(
  rawSlides: ResearchProjectBlueprint['deck']['slides'],
  validWidgetIds: Set<string>,
): SlideInput[] {
  if (!Array.isArray(rawSlides)) return [];
  return rawSlides.slice(0, 20).flatMap((s, i): SlideInput[] => {
    if (!s || typeof s.title !== 'string' || !s.title.trim()) return [];
    const layout: SlideLayout = VALID_SLIDE_LAYOUTS.has(s.layout) ? s.layout : 'points';
    const widgetId = s.widget_id && validWidgetIds.has(s.widget_id) ? s.widget_id : undefined;

    const slide: SlideInput = {
      id: s.id || `slide_${i + 1}`,
      layout,
      title: s.title.trim(),
      ...(s.kicker ? { kicker: s.kicker.trim() } : {}),
      ...(s.subtitle ? { subtitle: s.subtitle.trim() } : {}),
      ...(s.notes ? { notes: s.notes.trim() } : {}),
      ...(s.source ? { source: s.source.trim() } : {}),
      ...(widgetId ? { widget_id: widgetId } : {}),
    };

    if (Array.isArray(s.metrics) && s.metrics.length > 0) {
      slide.metrics = s.metrics.slice(0, 4).map((m) => ({
        label: m.label,
        value: m.value,
        ...(m.delta ? { delta: m.delta } : {}),
        ...(m.trend ? { trend: m.trend } : {}),
        ...(m.note ? { note: m.note } : {}),
        ...(m.widget_id && validWidgetIds.has(m.widget_id) ? { widget_id: m.widget_id } : {}),
      }));
    }
    if (s.chart && Array.isArray(s.chart.categories) && Array.isArray(s.chart.series)) {
      slide.chart = {
        type: s.chart.type,
        categories: s.chart.categories,
        series: s.chart.series,
        ...(s.chart.format && VALID_VALUE_FORMATS.has(s.chart.format) ? { format: s.chart.format as ValueFormat } : {}),
        ...(s.chart.unit ? { unit: s.chart.unit } : {}),
        ...(typeof s.chart.highlight_index === 'number' ? { highlight_index: s.chart.highlight_index } : {}),
      };
    }
    if (Array.isArray(s.points) && s.points.length > 0) {
      slide.points = s.points.slice(0, 6).map((p) => ({
        title: String(p?.title ?? '').trim() || 'Point',
        ...(p?.text ? { text: String(p.text).trim() } : {}),
      }));
    }
    if (Array.isArray(s.columns) && s.columns.length > 0) {
      slide.columns = s.columns;
      slide.rows = Array.isArray(s.rows) ? s.rows : [];
    }
    if (Array.isArray(s.takeaways) && s.takeaways.length > 0) {
      slide.takeaways = s.takeaways;
    }

    // A chart slide with neither a valid widget binding nor inline chart data degrades cleanly to points or gets skipped
    if (layout === 'chart' && !slide.widget_id && !slide.chart) {
      if (slide.takeaways && slide.takeaways.length > 0) {
        slide.layout = 'points';
        slide.points = slide.takeaways.slice(0, 4).map((t, idx) => ({
          title: `Finding ${idx + 1}`,
          text: String(t),
        }));
      } else {
        return [];
      }
    }

    return [slide];
  });
}

/**
 * Materializes, validates, lays out, and packages a complete Studio `NewProject`
 * from a parsed `.docx` and its extracted `ResearchProjectBlueprint`.
 */
export async function buildProjectFromResearch(
  parsed: ParsedDocx,
  blueprint: ResearchProjectBlueprint,
  opts: { nameOverride?: string } = {},
): Promise<BuiltResearchResult> {
  const warnings: string[] = [];
  const projectName = cleanName(opts.nameOverride?.trim() || blueprint.projectName || parsed.title);
  const brief = cleanBrief(blueprint.brief || blueprint.headline || parsed.title);
  const baseTs = Date.now();

  const db = await createIsolatedDatabase();
  const materializedTables: MaterializedTable[] = [];
  const tableAliasMap = new Map<string, string>();
  const usedTableNames = new Set<string>();

  let dashboardSpec: DashboardSpec | undefined;
  let boardSpec: DashboardSpec | undefined;
  const dashboardResults: Record<string, QueryExecutionResult | undefined> = {};

  try {
    // 1. Materialize all blueprint SQLite tables into isolated DB
    const sourceTables = Array.isArray(blueprint.tables) ? blueprint.tables : [];
    for (let i = 0; i < sourceTables.length; i++) {
      try {
        const mat = materializeTable(db, sourceTables[i], i, usedTableNames, baseTs);
        if (mat) {
          materializedTables.push(mat);
          if (sourceTables[i].name) tableAliasMap.set(sourceTables[i].name.trim(), mat.tableName);
        }
      } catch (e) {
        warnings.push(`Skipped table "${sourceTables[i]?.name ?? i + 1}": ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // Also include explicit .docx tables if blueprint produced zero tables
    if (materializedTables.length === 0 && parsed.tables.length > 0) {
      for (let i = 0; i < parsed.tables.length; i++) {
        const pt = parsed.tables[i];
        const mat = materializeTable(
          db,
          {
            name: `${pt.sectionHeading}_${pt.index}`,
            description: pt.caption || `Table ${pt.index} from ${pt.sectionHeading}`,
            columns: pt.columns.map((c) => ({ name: c, type: 'TEXT' })),
            rows: pt.rows,
          },
          i,
          usedTableNames,
          baseTs + 100,
        );
        if (mat) materializedTables.push(mat);
      }
    }

    // 2. Validate & execute Dashboard SQL queries against the isolated DB
    const rawFilters = Array.isArray(blueprint.dashboard?.filters) ? blueprint.dashboard.filters : [];
    const defaultFilterParams: Record<string, string> = {};
    for (const f of rawFilters) {
      if (f?.param) defaultFilterParams[sanitizeSqlIdentifier(f.param, 'param')] = f.value ?? f.options?.[0] ?? 'ALL';
    }

    const validDashboardWidgets: DashboardWidgetInput[] = [];
    const rawDashWidgets = Array.isArray(blueprint.dashboard?.widgets) ? blueprint.dashboard.widgets : [];
    for (const rw of rawDashWidgets) {
      const sanitized = sanitizeWidgetInput(rw, tableAliasMap);
      if (!sanitized) continue;
      const exec = executeIsolatedSql(db, sanitized.sql, defaultFilterParams);
      if (!exec.ok || exec.columns.length === 0 || exec.rows.length === 0) {
        warnings.push(`Skipped dashboard widget "${sanitized.title}" (${exec.error ?? 'query returned 0 rows'}).`);
        continue;
      }
      validDashboardWidgets.push(sanitized);
    }

    if (validDashboardWidgets.length === 0 && materializedTables.length > 0) {
      const auto = buildAutoDashboardWidgets(materializedTables);
      for (const aw of auto) {
        const exec = executeIsolatedSql(db, aw.sql, {});
        if (exec.ok && exec.rows.length > 0) validDashboardWidgets.push(aw);
      }
    }

    if (validDashboardWidgets.length > 0) {
      rebalanceLeadingKpiRow(validDashboardWidgets);
      // Keep only filters that are actually referenced as :param by at least one valid widget
      const allSql = validDashboardWidgets.map((w) => w.sql).join('\n');
      const usedFilters = rawFilters.filter((f) => {
        if (!f?.param) return false;
        const p = sanitizeSqlIdentifier(f.param, 'param');
        return new RegExp(`:${p}\\b`).test(allSql);
      });
      const dashReq: CreateDashboardRequest = {
        title: (blueprint.dashboard?.title || `${projectName} Dashboard`).trim().slice(0, 100),
        subtitle: (blueprint.dashboard?.subtitle || `Live SQL insights extracted from ${parsed.fileName}`).trim().slice(0, 180),
        source: 'local',
        filters: usedFilters,
        widgets: validDashboardWidgets,
      };
      const built = buildDashboard(dashReq);
      if (built.ok) {
        dashboardSpec = built.dashboard;
        const params = filterParamsOf(dashboardSpec);
        for (const w of dashboardSpec.widgets) {
          dashboardResults[w.id] = executeIsolatedSql(db, w.sql, params);
        }
      }
    }

    // 3. Validate & execute Exploratory Board widgets
    const validBoardWidgets: DashboardWidgetInput[] = [];
    for (const bw of Array.isArray(blueprint.boardWidgets) ? blueprint.boardWidgets : []) {
      const sanitized = sanitizeWidgetInput(bw, tableAliasMap);
      if (!sanitized) continue;
      const exec = executeIsolatedSql(db, sanitized.sql, {});
      if (!exec.ok || exec.columns.length === 0 || exec.rows.length === 0) {
        warnings.push(`Skipped Board card "${sanitized.title}" (${exec.error ?? 'query returned 0 rows'}).`);
        continue;
      }
      validBoardWidgets.push({
        ...sanitized,
        asked_as: bw.asked_as?.trim().slice(0, 260) || bw.title,
        insight: bw.insight?.trim().slice(0, 500) || bw.explanation?.trim().slice(0, 500),
      });
    }
    if (validBoardWidgets.length > 0) {
      const builtBoard = buildDashboard({
        title: `${projectName} — Exploration Board`,
        source: 'local',
        widgets: validBoardWidgets,
      });
      if (builtBoard.ok) {
        boardSpec = { ...builtBoard.dashboard, refreshSeconds: 0 };
      }
    }
  } finally {
    db.close();
  }

  // 4. Build and ELK-layout ALL architecture / ecosystem diagrams
  const laidOutDiagrams: { scene: Scene; summary?: string }[] = [];
  for (const rawDiag of Array.isArray(blueprint.diagrams) ? blueprint.diagrams.slice(0, 4) : []) {
    const req = sanitizeDiagramToCreateRequest(rawDiag);
    if (!req) continue;
    const built = buildScene(req, 0);
    if (!built.ok) {
      warnings.push(`Skipped diagram "${req.title}": ${built.errors.join('; ')}`);
      continue;
    }
    await layoutScene(built.scene);
    laidOutDiagrams.push({ scene: built.scene, summary: rawDiag.summary });
  }

  // 5. Assemble Page 1 (Executive Hub: Dashboard + Board + Diagram #1 + Docs + Deck)
  const primaryDiagram = laidOutDiagrams[0]?.scene ?? null;
  let page1Scene: Scene = primaryDiagram
    ? { ...primaryDiagram, title: projectName, subtitle: blueprint.headline?.slice(0, 160) || primaryDiagram.subtitle }
    : {
        version: 1,
        type: 'architecture',
        direction: 'LR',
        title: projectName,
        ...(blueprint.headline ? { subtitle: blueprint.headline.slice(0, 160) } : {}),
        nodes: [],
        edges: [],
        groups: [],
        blocks: [],
      };

  if (dashboardSpec) page1Scene.dashboard = dashboardSpec;
  if (boardSpec) page1Scene.board = boardSpec;

  const buildSpec: ProjectBuildSpec | undefined = blueprint.buildSpec
    ? {
        ...blueprint.buildSpec,
        sourceFileName: parsed.fileName,
      }
    : {
        productName: projectName,
        objective: brief || blueprint.headline || parsed.title,
        modules: (blueprint.keyInsights ?? []).slice(0, 5).map((k) => ({
          name: k.title || 'Core Capability',
          purpose: k.summary || '',
        })),
        techStack: [...new Set(laidOutDiagrams.flatMap((d) => d.scene.nodes.map((n) => n.tech).filter((t): t is string => Boolean(t))))].slice(0, 16),
        dataModels: materializedTables.map((t) => `${t.tableName} (${t.columns.map((c) => c.name).join(', ')})`),
        suggestedRepoName: slugify(projectName).replace(/_/g, '-').slice(0, 50) || 'studio-project',
        sourceFileName: parsed.fileName,
      };

  // Docs book chapters (Executive Insights + Build Plan + Gemini chapters + ALL source sections + Works Cited)
  const docBlocks = buildDocsBlocks(parsed, blueprint, primaryDiagram?.title ?? null, materializedTables, buildSpec);
  if (docBlocks.length > 0) {
    const withDocs = applyEdit(page1Scene, { write_blocks: docBlocks });
    if (withDocs.ok) {
      page1Scene = withDocs.scene;
      reflowBlocks(page1Scene);
    } else {
      warnings.push(`Docs warnings: ${withDocs.errors.join('; ')}`);
    }
  }

  // Presentation Deck (bound to verified live SQL dashboard results!)
  const validWidgetIds = new Set((dashboardSpec?.widgets ?? []).map((w) => w.id));
  const sanitizedSlides = sanitizeSlides(blueprint.deck?.slides ?? [], validWidgetIds);
  const deckTheme: DeckThemeName =
    blueprint.deck?.theme && VALID_DECK_THEMES.has(blueprint.deck.theme) ? blueprint.deck.theme : 'midnight';

  if (sanitizedSlides.length > 0) {
    const deckReq: CreateDeckRequest = {
      title: (blueprint.deck?.title || projectName).trim().slice(0, 110),
      subtitle: (blueprint.deck?.subtitle || blueprint.headline || `Insights from ${parsed.fileName}`).trim().slice(0, 180),
      theme: deckTheme,
      slides: sanitizedSlides,
    };
    const builtDeck = buildDeck(deckReq, { pageScene: page1Scene, dashboardResults });
    if (builtDeck.ok && builtDeck.deck.slides.length > 0) {
      const synced = syncDeckData(builtDeck.deck, page1Scene, dashboardResults);
      page1Scene.deck = synced.deck;
    }
  }
  if (!page1Scene.deck || page1Scene.deck.slides.length === 0) {
    const fallbackDeck = generateDeckFromPage(page1Scene, dashboardResults, {
      title: projectName,
      subtitle: blueprint.headline || `Insights from ${parsed.fileName}`,
      theme: deckTheme,
    });
    if (fallbackDeck) page1Scene.deck = fallbackDeck;
  }

  // 6. Assemble Multi-Page Studio Workspace
  const initialView: PageView =
    dashboardSpec && dashboardSpec.widgets.length > 0
      ? 'dashboard'
      : page1Scene.deck && page1Scene.deck.slides.length > 0
        ? 'deck'
        : primaryDiagram
          ? 'diagram'
          : 'doc';

  // Directly construct Workspace from SavedWorkspace so initial history & page views are pristine
  const pages: { id: string; scene: Scene; view?: PageView; chapter?: string }[] = [
    {
      id: 'page_1',
      scene: page1Scene,
      view: initialView,
      ...(page1Scene.blocks[0]?.id ? { chapter: page1Scene.blocks[0].id } : {}),
    },
  ];

  // Additional diagrams (Page 2..N) — e.g. Ecosystem / Conglomerate Map alongside Solution Architecture!
  for (let i = 1; i < laidOutDiagrams.length; i++) {
    const extra = laidOutDiagrams[i];
    let extraScene = extra.scene;
    const summaryText = [
      `{{diagram | ${extraScene.title}}}`,
      ...(extra.summary ? [extra.summary] : []),
    ].join('\n\n');
    const withSummary = applyEdit(extraScene, {
      write_blocks: [
        {
          id: 'diagram_overview',
          kind: 'text',
          title: `${extraScene.title} — Overview`,
          text: summaryText,
        },
      ],
    });
    if (withSummary.ok) {
      extraScene = withSummary.scene;
      reflowBlocks(extraScene);
    }
    pages.push({
      id: `page_${i + 1}`,
      scene: extraScene,
      view: 'diagram',
      ...(extraScene.blocks[0]?.id ? { chapter: extraScene.blocks[0].id } : {}),
    });
  }

  const savedWorkspace = new Workspace({
    version: 2,
    active: 'page_1',
    pages,
    library: [],
  }).serialize();

  const project: NewProject = {
    name: projectName,
    brief,
    sources: defaultSources({ includeSamples: false, remote: [], defaultSource: 'local' }),
    workspace: savedWorkspace,
    tables: materializedTables.map((t) => t.stored),
    ...(buildSpec ? { buildSpec } : {}),
  };

  const summary: BuiltResearchSummary = {
    projectName,
    tablesCount: materializedTables.length,
    widgetsCount: dashboardSpec?.widgets.length ?? 0,
    boardCount: boardSpec?.widgets.length ?? 0,
    slidesCount: page1Scene.deck?.slides.length ?? 0,
    diagramsCount: laidOutDiagrams.length,
    pagesCount: pages.length,
    chaptersCount: page1Scene.blocks.length,
    citationsCount: parsed.citations.length,
    warnings,
  };

  return { project, summary };
}
