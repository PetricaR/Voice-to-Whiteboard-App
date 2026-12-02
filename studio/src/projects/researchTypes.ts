/**
 * Shared types between the browser (.docx parser + project builder) and the
 * studio server (/api/research/extract multimodal Gemini extractor), plus a
 * deterministic offline fallback blueprint when no Gemini API key is configured.
 */
import type { DeckThemeName, SlideLayout } from '../engine/deck';
import type { DiagramType, Direction } from '../engine/types';
import type { ParsedDocx } from './docxParser';
import type { ProjectBuildSpec } from './projectStore';

export interface ResearchImagePayload {
  index: number;
  fileName: string;
  mimeType: string;
  /** Base64-encoded image bytes (without data: prefix). */
  base64: string;
  sectionHeading: string;
  surroundingText: string;
  altText?: string;
}

export interface ResearchExtractRequest {
  fileName: string;
  title: string;
  subtitle?: string;
  promptMarkdown: string;
  tables: {
    index: number;
    sectionHeading: string;
    caption?: string;
    columns: string[];
    rows: string[][];
  }[];
  images: ResearchImagePayload[];
  citationsCount: number;
  sampleCitations: { index: number; text: string; url?: string }[];
  /** Optional user focus/customization note (e.g. "Focus on pricing and architecture"). */
  focusPrompt?: string;
}

export interface ResearchInsight {
  title: string;
  summary: string;
  metric?: string;
  category?: string;
}

export interface ResearchTableColumn {
  name: string;
  type: 'TEXT' | 'INTEGER' | 'REAL';
  description?: string;
  unit?: string;
}

export interface ResearchTableBlueprint {
  name: string;
  description: string;
  columns: ResearchTableColumn[];
  rows: (string | number | null)[][];
}

export interface ResearchWidgetBlueprint {
  id: string;
  title: string;
  subtitle?: string;
  kind: string;
  sql: string;
  x_field?: string;
  y_fields?: string[];
  series_field?: string;
  format?: string;
  unit?: string;
  col_span?: number;
  color?: string;
  explanation?: string;
  chart_config?: Record<string, unknown>;
}

export interface ResearchBoardWidgetBlueprint extends ResearchWidgetBlueprint {
  asked_as: string;
  insight: string;
}

export interface ResearchFilterBlueprint {
  id?: string;
  label: string;
  param: string;
  kind?: 'select' | 'text';
  options?: string[];
  value?: string;
}

export interface ResearchDiagramBlueprint {
  title: string;
  subtitle?: string;
  diagram_type?: DiagramType;
  direction?: Direction;
  groups?: { id: string; label: string; kind?: string; parent?: string; color?: string }[];
  nodes: {
    id: string;
    label: string;
    kind?: string;
    tech?: string;
    provider?: string;
    description?: string;
    group?: string;
    color?: string;
  }[];
  edges: { from: string; to: string; label?: string; style?: string; arrow?: string }[];
  summary?: string;
}

export interface ResearchSlideBlueprint {
  id: string;
  layout: SlideLayout;
  kicker?: string;
  title: string;
  subtitle?: string;
  notes?: string;
  source?: string;
  widget_id?: string;
  metrics?: {
    label: string;
    value: string;
    delta?: string;
    trend?: 'up' | 'down' | 'flat';
    note?: string;
    widget_id?: string;
  }[];
  chart?: {
    type: 'column' | 'bar' | 'stacked_column' | 'line' | 'area' | 'donut';
    categories: string[];
    series: { name: string; values: number[] }[];
    format?: string;
    unit?: string;
    highlight_index?: number;
  };
  points?: { title: string; text?: string }[];
  columns?: string[];
  rows?: string[][];
  takeaways?: string[];
}

export interface ResearchChapterBlueprint {
  id: string;
  title: string;
  markdown: string;
}

export interface ResearchProjectBlueprint {
  projectName: string;
  brief: string;
  headline: string;
  /** Structured product & engineering specification of WHAT needs to be built. */
  buildSpec?: ProjectBuildSpec;
  keyInsights: ResearchInsight[];
  tables: ResearchTableBlueprint[];
  dashboard: {
    title: string;
    subtitle?: string;
    filters?: ResearchFilterBlueprint[];
    widgets: ResearchWidgetBlueprint[];
  };
  boardWidgets?: ResearchBoardWidgetBlueprint[];
  diagrams: ResearchDiagramBlueprint[];
  deck: {
    title: string;
    subtitle?: string;
    theme?: DeckThemeName;
    slides: ResearchSlideBlueprint[];
  };
  chapters: ResearchChapterBlueprint[];
}

export interface ResearchExtractResponse {
  blueprint: ResearchProjectBlueprint;
  model: string;
}

function slug(raw: string, fallback: string): string {
  const s = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  if (!s) return fallback;
  return /^[0-9]/.test(s) ? `t_${s}` : s;
}

function firstSentenceOf(markdown: string): string {
  const line = markdown
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '' && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('>') && !l.startsWith('```'));
  if (!line) return '';
  const plain = line
    .replace(/^[-*]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/\s*\[\d+(?:[,\s–-]+\d+)*\]/g, '')
    .trim();
  const m = /^(.{24,220}?[.!?])(\s|$)/.exec(plain);
  return (m ? m[1] : plain).slice(0, 220);
}

/**
 * Deterministic fallback blueprint built directly from the parsed `.docx`
 * when no Gemini API key is configured on the server.
 */
export function buildFallbackResearchBlueprint(parsed: ParsedDocx): ResearchProjectBlueprint {
  const projectName = parsed.title.slice(0, 80);
  const lead = parsed.sections.map((s) => firstSentenceOf(s.markdown)).find(Boolean) ?? parsed.title;
  const brief = lead.slice(0, 480);

  const usedTableNames = new Set<string>();
  const tables: ResearchTableBlueprint[] = [];

  // Summary table of document sections
  tables.push({
    name: 'research_sections',
    description: `Document sections extracted from ${parsed.fileName}`,
    columns: [
      { name: 'section_order', type: 'INTEGER', description: 'Reading order in report' },
      { name: 'section_title', type: 'TEXT', description: 'Section heading' },
      { name: 'word_count', type: 'INTEGER', description: 'Approximate word count' },
      { name: 'table_count', type: 'INTEGER', description: 'Embedded tables in section' },
      { name: 'visual_count', type: 'INTEGER', description: 'Embedded figures in section' },
    ],
    rows: parsed.sections.map((s, idx) => [
      idx + 1,
      s.heading,
      s.markdown.split(/\s+/).filter(Boolean).length,
      s.tableIndices.length,
      s.imageIndices.length,
    ]),
  });
  usedTableNames.add('research_sections');

  // Every explicit table from the .docx becomes a queryable SQLite table
  for (const t of parsed.tables) {
    let name = slug(t.sectionHeading, `doc_table_${t.index}`);
    if (usedTableNames.has(name)) name = `${name}_${t.index}`;
    usedTableNames.add(name);

    const usedCols = new Set<string>();
    const cols: ResearchTableColumn[] = t.columns.map((c, ci) => {
      let cname = slug(c, `col_${ci + 1}`);
      let n = 2;
      while (usedCols.has(cname)) cname = `${slug(c, `col_${ci + 1}`)}_${n++}`;
      usedCols.add(cname);
      const numericCount = t.rows.filter((r) => {
        const raw = (r[ci] ?? '').replace(/[€$£,\s%]/g, '');
        return raw !== '' && Number.isFinite(Number(raw));
      }).length;
      const isNum = t.rows.length > 0 && numericCount === t.rows.length;
      return { name: cname, type: isNum ? 'REAL' : 'TEXT', description: c };
    });

    const rows = t.rows.map((r) =>
      cols.map((col, ci) => {
        const raw = r[ci] ?? '';
        if (col.type === 'REAL') {
          const n = Number(raw.replace(/[€$£,\s%]/g, ''));
          return Number.isFinite(n) ? n : null;
        }
        return raw;
      }),
    );

    tables.push({
      name,
      description: t.caption || `Table ${t.index} from "${t.sectionHeading}"`,
      columns: cols,
      rows,
    });
  }

  const widgets: ResearchWidgetBlueprint[] = [
    {
      id: 'kpi_sections',
      title: 'Research Sections',
      kind: 'kpi',
      sql: 'SELECT COUNT(*) AS sections FROM research_sections',
      format: 'number',
      col_span: 4,
      color: 'blue',
      explanation: 'Total major analytical sections extracted from the research document.',
    },
    {
      id: 'kpi_words',
      title: 'Total Words Analyzed',
      kind: 'kpi',
      sql: 'SELECT SUM(word_count) AS total_words FROM research_sections',
      format: 'compact',
      col_span: 4,
      color: 'teal',
      explanation: 'Total prose word count extracted across all sections.',
    },
    {
      id: 'kpi_tables',
      title: 'Structured Tables',
      kind: 'kpi',
      sql: `SELECT ${parsed.tables.length} AS extracted_tables`,
      format: 'number',
      col_span: 4,
      color: 'purple',
      explanation: 'Structured tables extracted directly from the uploaded .docx file.',
    },
    {
      id: 'section_depth',
      title: 'Research Depth by Section (Words)',
      kind: 'horizontal_bar',
      sql: 'SELECT section_title, word_count FROM research_sections ORDER BY section_order ASC',
      x_field: 'section_title',
      y_fields: ['word_count'],
      format: 'number',
      col_span: 12,
      color: 'blue',
      explanation: 'Word distribution across each section of the deep research report.',
    },
  ];

  // Add extracted docx tables as dashboard table widgets
  for (const tbl of tables.slice(1, 4)) {
    widgets.push({
      id: `tbl_${tbl.name}`,
      title: tbl.description.slice(0, 72),
      kind: 'table',
      sql: `SELECT * FROM "${tbl.name}" LIMIT 50`,
      col_span: 12,
      explanation: `Structured table extracted from ${parsed.fileName}.`,
    });
  }

  const keyInsights: ResearchInsight[] = parsed.sections.slice(0, 6).map((s) => ({
    title: s.heading.slice(0, 80),
    summary: firstSentenceOf(s.markdown) || `Detailed analysis covering ${s.heading}.`,
  }));

  // Clean structural concept flow diagram linking sections
  const diagramNodes = [
    {
      id: 'topic_root',
      label: parsed.title.slice(0, 48),
      kind: 'system',
      color: 'blue',
      description: 'Core topic of the uploaded deep research report',
    },
    ...parsed.sections.slice(0, 8).map((s, idx) => ({
      id: `sec_${idx + 1}`,
      label: s.heading.slice(0, 44),
      kind: 'component',
      group: 'research_pillars',
      color: (['teal', 'purple', 'green', 'orange', 'blue'] as const)[idx % 5],
      description: firstSentenceOf(s.markdown).slice(0, 120),
    })),
  ];

  const diagramEdges = parsed.sections.slice(0, 8).map((_, idx) => ({
    from: idx === 0 ? 'topic_root' : `sec_${idx}`,
    to: `sec_${idx + 1}`,
    label: idx === 0 ? 'analyzes' : 'leads to',
  }));

  const slides: ResearchSlideBlueprint[] = [
    {
      id: 'title',
      layout: 'title',
      kicker: 'Research briefing',
      title: parsed.title.slice(0, 110),
      subtitle: parsed.subtitle || `${parsed.sections.length} sections · ${parsed.tables.length} tables · ${parsed.citations.length} cited sources`,
      notes: `Overview briefing extracted from ${parsed.fileName}.`,
    },
    {
      id: 'executive_summary',
      layout: 'points',
      kicker: 'Key sections',
      title: `Core themes from ${parsed.title.slice(0, 64)}`,
      points: keyInsights.slice(0, 4).map((k) => ({ title: k.title, text: k.summary })),
      notes: 'Summary of the main analytical sections in the report.',
    },
    {
      id: 'depth_chart',
      layout: 'chart',
      kicker: 'Coverage',
      title: 'Research depth across sections',
      widget_id: 'section_depth',
      source: `Source: ${parsed.fileName}`,
      notes: 'Breakdown of analytical coverage across sections.',
    },
    ...parsed.tables.slice(0, 2).map((t, idx): ResearchSlideBlueprint => ({
      id: `table_${idx + 1}`,
      layout: 'table',
      kicker: t.sectionHeading.slice(0, 36),
      title: (t.caption || t.sectionHeading).slice(0, 96),
      columns: t.columns.slice(0, 6),
      rows: t.rows.slice(0, 8).map((r) => r.slice(0, 6)),
      source: `Source: ${parsed.fileName}`,
      notes: `Structured comparison extracted from ${t.sectionHeading}.`,
    })),
    {
      id: 'closing',
      layout: 'closing',
      kicker: 'Takeaways',
      title: 'Next steps & discussion',
      takeaways: keyInsights.slice(0, 4).map((k) => `${k.title}: ${k.summary}`).map((s) => s.slice(0, 155)),
      notes: 'Connect a Gemini API key in Settings to unlock full multimodal chart & diagram extraction.',
    },
  ];

  const suggestedRepo = slug(parsed.title, 'research-project').replace(/_/g, '-').slice(0, 48);

  return {
    projectName,
    brief,
    headline: lead,
    buildSpec: {
      productName: projectName,
      objective: lead || `Implement the strategy and analytical platform described in ${parsed.fileName}.`,
      modules: parsed.sections.slice(0, 5).map((s) => ({
        name: s.heading.slice(0, 80),
        purpose: firstSentenceOf(s.markdown) || `Deliverables and analysis for ${s.heading}.`,
      })),
      techStack: ['SQLite / BigQuery', 'Python / TypeScript', 'Cloud Run'],
      dataModels: tables.map((t) => `${t.name} (${t.columns.map((c) => c.name).join(', ')})`),
      suggestedRepoName: suggestedRepo,
      sourceFileName: parsed.fileName,
    },
    keyInsights,
    tables,
    dashboard: {
      title: `${parsed.title.slice(0, 64)} — Research Dashboard`,
      subtitle: `Structured tables & metrics extracted from ${parsed.fileName}`,
      widgets,
    },
    diagrams: [
      {
        title: `${parsed.title.slice(0, 56)} — Research Map`,
        subtitle: `Conceptual flow across ${parsed.sections.length} research sections`,
        diagram_type: 'architecture',
        direction: 'LR',
        groups: [{ id: 'research_pillars', label: 'Research Pillars', kind: 'system', color: 'blue' }],
        nodes: diagramNodes,
        edges: diagramEdges,
      },
    ],
    deck: {
      title: parsed.title.slice(0, 100),
      subtitle: `Extracted from ${parsed.fileName}`,
      theme: 'midnight',
      slides,
    },
    chapters: [],
  };
}
