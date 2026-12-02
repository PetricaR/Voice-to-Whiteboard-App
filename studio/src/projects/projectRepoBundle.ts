/**
 * Compiles a complete Voice Whiteboard Studio project into a clean, structured
 * GitHub repository file bundle:
 *   - Tailored `README.md` + `AGENT_PROMPT.md` grounded in `project.buildSpec`
 *   - `spec/PROJECT_BUILD_SPEC.md` & `spec/project-build-spec.json`
 *   - `spec/architecture*.mmd` Mermaid architecture diagrams
 *   - `docs/DOCUMENTATION.md` (and per-page docs)
 *   - `dashboard/queries.sql` (live SQL dashboard & exploration board queries)
 *   - `deck/deck-outline.md` (executive slide deck outline & speaker notes)
 *   - `data/*.csv` (structured project tables as clean RFC-4180 CSVs)
 *   - Reference-grounded Terraform IaC + app scaffold (`infra/`, `app/`, `Makefile`, `SETUP_GUIDE.md`)
 *   - `.studio/project.json` (re-importable Studio snapshot)
 */
import { bookToMarkdown } from '../engine/book';
import { dashboardToSqlBundle } from '../engine/dashboard';
import type { DeckSpec, Slide } from '../engine/deck';
import { sceneToMermaid } from '../engine/diagramSvg';
import { generateImplementationBundle, type ImplementationOptions } from '../engine/implement';
import { hasDiagram, type Scene } from '../engine/types';
import type { SavedWorkspace } from '../engine/workspace';
import { projectToFile } from './projectFile';
import type { NewTable, ProjectBuildSpec, ProjectMeta, StoredTable } from './projectStore';

export type RepoFileCategory = 'root' | 'spec' | 'docs' | 'data' | 'analytics' | 'infra' | 'app' | 'ops' | 'studio';

export interface RepoBundleFile {
  path: string;
  content: string;
  category: RepoFileCategory;
  description: string;
}

export interface ProjectRepoBundleInput {
  project: ProjectMeta;
  workspace: SavedWorkspace | null;
  tables: (StoredTable | NewTable)[];
  implementationOptions?: Partial<ImplementationOptions>;
}

interface DecodedTableSummary {
  tableName: string;
  filePath: string;
  columns: string[];
  rowCount: number;
  description?: string;
  content: string;
}

const MAX_TEXT_DATA_FILE_BYTES = 1.5 * 1024 * 1024;
const MAX_STUDIO_SNAPSHOT_BYTES = 5 * 1024 * 1024;

/** Suggests a clean, GitHub-safe repository slug for a project. */
export function suggestedGithubRepoSlug(project: Pick<ProjectMeta, 'name' | 'buildSpec' | 'github'>): string {
  if (project.github?.repo) {
    const parts = project.github.repo.split('/');
    if (parts[1]) return parts[1];
  }
  const raw = project.buildSpec?.suggestedRepoName || project.buildSpec?.productName || project.name || 'studio-project';
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'studio-project';
}

function safeSlug(text: string, fallback: string, maxLen = 48): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return s || fallback;
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function rowsToCsv(columns: string[], rows: unknown[][]): string {
  const lines = [columns.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(columns.map((_, i) => escapeCsvCell(row[i])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function decodeTablesForRepo(tables: (StoredTable | NewTable)[]): DecodedTableSummary[] {
  const decoder = new TextDecoder();
  const out: DecodedTableSummary[] = [];
  const usedPaths = new Set<string>();

  for (const t of tables) {
    const baseName = safeSlug(t.tableName, 'table', 60);
    if (t.kind === 'rows') {
      try {
        const parsed = JSON.parse(decoder.decode(t.bytes)) as {
          columns?: unknown;
          rows?: unknown;
          description?: unknown;
        };
        const columns = Array.isArray(parsed.columns)
          ? parsed.columns.map((c) => String(c))
          : [];
        const rows = Array.isArray(parsed.rows)
          ? parsed.rows.filter((r): r is unknown[] => Array.isArray(r))
          : [];
        if (columns.length === 0) continue;
        const csv = rowsToCsv(columns, rows);
        if (csv.length > MAX_TEXT_DATA_FILE_BYTES) continue;
        let filePath = `data/${baseName}.csv`;
        let n = 2;
        while (usedPaths.has(filePath)) filePath = `data/${baseName}_${n++}.csv`;
        usedPaths.add(filePath);
        out.push({
          tableName: t.tableName,
          filePath,
          columns,
          rowCount: rows.length,
          description: t.description || (typeof parsed.description === 'string' ? parsed.description : undefined),
          content: csv,
        });
      } catch {
        // Ignore corrupt JSON rows blob
      }
      continue;
    }

    // Raw uploaded text files (.csv, .tsv, .json, .jsonl)
    const extMatch = /\.([a-z0-9]+)$/i.exec(t.fileName || '');
    const ext = extMatch ? extMatch[1].toLowerCase() : '';
    if (!['csv', 'tsv', 'json', 'jsonl'].includes(ext)) continue;
    if (t.bytes.byteLength > MAX_TEXT_DATA_FILE_BYTES) continue;
    const text = decoder.decode(t.bytes);
    let filePath = `data/${baseName}.${ext}`;
    let n = 2;
    while (usedPaths.has(filePath)) filePath = `data/${baseName}_${n++}.${ext}`;
    usedPaths.add(filePath);
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const firstLineCols = ext === 'csv' || ext === 'tsv'
      ? lines[0]?.split(ext === 'tsv' ? '\t' : ',').map((c) => c.trim().replace(/^"|"$/g, '')).filter(Boolean) ?? []
      : [];
    out.push({
      tableName: t.tableName,
      filePath,
      columns: firstLineCols,
      rowCount: ext === 'csv' || ext === 'tsv' ? Math.max(0, lines.length - 1) : lines.length,
      description: t.description,
      content: text.endsWith('\n') ? text : `${text}\n`,
    });
  }

  return out;
}

function renderBuildSpecMarkdown(project: ProjectMeta, spec: ProjectBuildSpec, tableSummaries: DecodedTableSummary[]): string {
  const lines: string[] = [
    `# ${spec.productName || project.name} — Project Build Specification`,
    '',
    `> Generated by **Voice Whiteboard Studio**${spec.sourceFileName ? ` from \`${spec.sourceFileName}\`` : ''}.`,
    '',
    '## Objective',
    '',
    spec.objective || project.brief || 'Deliver the system designed in Voice Whiteboard Studio.',
    '',
  ];

  if (spec.targetUsers) {
    lines.push('## Target Users & Buyers', '', spec.targetUsers, '');
  }

  if (spec.architectureSummary) {
    lines.push('## Architecture Overview', '', spec.architectureSummary, '');
  }

  if (spec.modules.length > 0) {
    lines.push('## Core Modules & Deliverables', '');
    lines.push('| Module | Purpose | Tech | Key Deliverables |');
    lines.push('| --- | --- | --- | --- |');
    for (const m of spec.modules) {
      lines.push(
        `| **${escapeMdCell(m.name)}** | ${escapeMdCell(m.purpose)} | ${escapeMdCell((m.tech ?? []).join(', ') || '—')} | ${escapeMdCell((m.deliverables ?? []).join('; ') || '—')} |`,
      );
    }
    lines.push('');
  }

  if (spec.techStack.length > 0) {
    lines.push('## Technology Stack', '');
    for (const t of spec.techStack) lines.push(`- ${t}`);
    lines.push('');
  }

  if (spec.dataModels && spec.dataModels.length > 0) {
    lines.push('## Core Data Models', '');
    for (const d of spec.dataModels) lines.push(`- ${d}`);
    lines.push('');
  }

  if (tableSummaries.length > 0) {
    lines.push('## Structured Project Datasets (`data/`)', '');
    lines.push('| Table | File | Rows | Columns |');
    lines.push('| --- | --- | ---: | --- |');
    for (const t of tableSummaries) {
      lines.push(`| \`${t.tableName}\` | \`${t.filePath}\` | ${t.rowCount} | ${escapeMdCell(t.columns.join(', ') || '—')} |`);
    }
    lines.push('');
  }

  if (spec.milestones && spec.milestones.length > 0) {
    lines.push('## Build Milestones', '');
    spec.milestones.forEach((m, i) => lines.push(`${i + 1}. ${m}`));
    lines.push('');
  }

  if (spec.guardrails && spec.guardrails.length > 0) {
    lines.push('## Guardrails, Compliance & Non-Functional Requirements', '');
    for (const g of spec.guardrails) lines.push(`- ${g}`);
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

function renderSlideMarkdown(slide: Slide, index: number): string {
  const out: string[] = [`## Slide ${index + 1}: ${slide.title} _(${slide.layout})_`];
  if (slide.kicker) out.push(`**Kicker:** ${slide.kicker}`);
  if (slide.subtitle) out.push(`_${slide.subtitle}_`);
  out.push('');

  if (slide.metrics && slide.metrics.length > 0) {
    out.push('| Metric | Value | Delta | Note |');
    out.push('| --- | --- | --- | --- |');
    for (const m of slide.metrics) {
      out.push(`| ${escapeMdCell(m.label)} | **${escapeMdCell(m.value)}** | ${escapeMdCell(m.delta ?? '—')} | ${escapeMdCell(m.note ?? '—')} |`);
    }
    out.push('');
  }

  if (slide.chart && slide.chart.categories.length > 0 && slide.chart.series.length > 0) {
    const header = ['Category', ...slide.chart.series.map((s) => s.name)];
    out.push(`| ${header.map(escapeMdCell).join(' | ')} |`);
    out.push(`| ${header.map(() => '---').join(' | ')} |`);
    slide.chart.categories.forEach((cat, idx) => {
      const vals = slide.chart!.series.map((s) => String(s.values[idx] ?? ''));
      out.push(`| ${[cat, ...vals].map(escapeMdCell).join(' | ')} |`);
    });
    out.push('');
  }

  if (slide.points && slide.points.length > 0) {
    for (const p of slide.points) {
      out.push(p.text ? `- **${p.title}**: ${p.text}` : `- **${p.title}**`);
    }
    out.push('');
  }

  if (slide.columns && slide.columns.length > 0 && slide.rows && slide.rows.length > 0) {
    out.push(`| ${slide.columns.map(escapeMdCell).join(' | ')} |`);
    out.push(`| ${slide.columns.map(() => '---').join(' | ')} |`);
    for (const r of slide.rows) {
      out.push(`| ${slide.columns.map((_, i) => escapeMdCell(r[i] ?? '')).join(' | ')} |`);
    }
    out.push('');
  }

  if (slide.takeaways && slide.takeaways.length > 0) {
    out.push('**Key Takeaways:**');
    for (const tk of slide.takeaways) out.push(`- ${tk}`);
    out.push('');
  }

  if (slide.notes) {
    out.push(`> **Speaker notes:** ${slide.notes.replace(/\r?\n/g, ' ')}`);
    out.push('');
  }

  if (slide.source) {
    out.push(`_Source: ${slide.source}_`);
    out.push('');
  }

  return out.join('\n');
}

function renderDeckMarkdown(decks: { pageTitle: string; deck: DeckSpec }[]): string {
  const lines: string[] = [];
  for (const { pageTitle, deck } of decks) {
    lines.push(`# ${deck.title || pageTitle || 'Executive Presentation Deck'}`);
    lines.push('');
    lines.push(`_Theme: ${deck.theme} · ${deck.slides.length} slides_`);
    lines.push('');
    deck.slides.forEach((s, i) => {
      lines.push(renderSlideMarkdown(s, i));
    });
  }
  return `${lines.join('\n').trim()}\n`;
}

function renderProjectReadme(opts: {
  project: ProjectMeta;
  primaryMermaid: string;
  tableSummaries: DecodedTableSummary[];
  hasInfra: boolean;
  hasDocs: boolean;
  hasDashboard: boolean;
  hasDeck: boolean;
  diagramPages: { path: string; title: string }[];
}): string {
  const { project, primaryMermaid, tableSummaries, hasInfra, hasDocs, hasDashboard, hasDeck, diagramPages } = opts;
  const spec = project.buildSpec;
  const title = spec?.productName || project.name;
  const lines: string[] = [
    `# ${title}`,
    '',
    spec?.objective || project.brief || 'Architecture, data analytics, documentation, and implementation blueprint generated with Voice Whiteboard Studio.',
    '',
  ];

  if (spec?.targetUsers) {
    lines.push(`**Target Users:** ${spec.targetUsers}`, '');
  }

  if (spec?.architectureSummary) {
    lines.push('## Architecture Summary', '', spec.architectureSummary, '');
  }

  if (primaryMermaid) {
    lines.push('## System Architecture', '', '```mermaid', primaryMermaid, '```', '');
  }

  if (spec && spec.modules.length > 0) {
    lines.push('## What Needs To Be Built', '');
    lines.push('| Module | Responsibility | Stack | Deliverables |');
    lines.push('| --- | --- | --- | --- |');
    for (const m of spec.modules) {
      lines.push(
        `| **${escapeMdCell(m.name)}** | ${escapeMdCell(m.purpose)} | ${escapeMdCell((m.tech ?? []).join(', ') || '—')} | ${escapeMdCell((m.deliverables ?? []).join('; ') || '—')} |`,
      );
    }
    lines.push('');
  }

  if (spec && spec.techStack.length > 0) {
    lines.push('## Technology Stack', '', spec.techStack.map((t) => `\`${t}\``).join(' · '), '');
  }

  if (spec?.milestones && spec.milestones.length > 0) {
    lines.push('## Execution Roadmap', '');
    spec.milestones.forEach((m, i) => lines.push(`${i + 1}. ${m}`));
    lines.push('');
  }

  if (spec?.guardrails && spec.guardrails.length > 0) {
    lines.push('## Key Guardrails', '');
    for (const g of spec.guardrails) lines.push(`- ${g}`);
    lines.push('');
  }

  lines.push('## Repository Structure', '');
  lines.push('| Path | Contents |');
  lines.push('| --- | --- |');
  lines.push('| `AGENT_PROMPT.md` | Engineering brief & build instructions for AI coding agents (Antigravity, Gemini CLI, Claude Code, Codex) |');
  if (spec) {
    lines.push('| `spec/PROJECT_BUILD_SPEC.md` | Full product & engineering build specification (plus `spec/project-build-spec.json`) |');
  }
  for (const d of diagramPages) {
    lines.push(`| \`${d.path}\` | Mermaid diagram — ${escapeMdCell(d.title)} |`);
  }
  if (hasDocs) lines.push('| `docs/DOCUMENTATION.md` | Complete project documentation book, insights & works cited |');
  if (hasDashboard) lines.push('| `dashboard/queries.sql` | Verified live SQL queries for KPI cards, charts & exploration boards |');
  if (hasDeck) lines.push('| `deck/deck-outline.md` | Executive slide deck outline with metrics, tables & speaker notes |');
  if (tableSummaries.length > 0) {
    lines.push(`| \`data/\` | ${tableSummaries.length} structured CSV dataset${tableSummaries.length === 1 ? '' : 's'} powering the analytics layer |`);
  }
  if (hasInfra) {
    lines.push('| `infra/` & `app/` | Reference-grounded Google Cloud Terraform IaC, service scaffold & `SETUP_GUIDE.md` |');
  }
  lines.push('| `.studio/project.json` | Re-openable Voice Whiteboard Studio project snapshot |');
  lines.push('');

  if (tableSummaries.length > 0) {
    lines.push('## Project Datasets (`data/`)', '');
    for (const t of tableSummaries) {
      lines.push(`- **\`${t.tableName}\`** (\`${t.filePath}\`, ${t.rowCount} rows): ${t.description || t.columns.join(', ')}`);
    }
    lines.push('');
  }

  lines.push('## Getting Started', '');
  lines.push('1. **Build with an AI Coding Agent**: Open this repository in Antigravity, Gemini CLI, Claude Code, or Codex and point it to `AGENT_PROMPT.md` and `spec/PROJECT_BUILD_SPEC.md`.');
  if (hasInfra) {
    lines.push('2. **Validate Cloud Infrastructure**: Run `make tf-fmt && make tf-validate` (see `SETUP_GUIDE.md` before running `make tf-plan`).');
  }
  lines.push(`${hasInfra ? '3' : '2'}. **Re-open Visually**: Import \`.studio/project.json\` back into Voice Whiteboard Studio to inspect or evolve diagrams, dashboards, decks, and docs.`);
  lines.push('');

  return `${lines.join('\n').trim()}\n`;
}

function renderAgentPrompt(opts: {
  project: ProjectMeta;
  primaryMermaid: string;
  tableSummaries: DecodedTableSummary[];
  dashboardWidgets: { title: string; kind: string; sql: string }[];
  infraAgentPrompt?: string;
}): string {
  const { project, primaryMermaid, tableSummaries, dashboardWidgets, infraAgentPrompt } = opts;
  const spec = project.buildSpec;
  const title = spec?.productName || project.name;

  const lines: string[] = [
    `# AI Engineering Agent Brief — ${title}`,
    '',
    'You are building the project specified below. Read this brief together with `spec/PROJECT_BUILD_SPEC.md`, `docs/DOCUMENTATION.md`, and `data/*.csv` before writing code.',
    '',
    '## 1. Mission & Product Objective',
    '',
    `- **Project:** ${title}`,
    `- **Objective:** ${spec?.objective || project.brief || 'Implement the system architecture and analytics specified in this repository.'}`,
  ];
  if (spec?.targetUsers) lines.push(`- **Target Users:** ${spec.targetUsers}`);
  if (spec?.architectureSummary) lines.push(`- **Architecture Summary:** ${spec.architectureSummary}`);
  if (spec?.sourceFileName) lines.push(`- **Source Research Document:** \`${spec.sourceFileName}\``);
  lines.push('');

  if (spec && spec.modules.length > 0) {
    lines.push('## 2. Modules To Implement', '');
    spec.modules.forEach((m, i) => {
      lines.push(`### ${i + 1}. ${m.name}`);
      lines.push(`- **Purpose:** ${m.purpose}`);
      if (m.tech && m.tech.length > 0) lines.push(`- **Stack:** ${m.tech.join(', ')}`);
      if (m.deliverables && m.deliverables.length > 0) {
        lines.push('- **Deliverables:**');
        for (const d of m.deliverables) lines.push(`  - [ ] ${d}`);
      }
      lines.push('');
    });
  }

  if (spec && spec.techStack.length > 0) {
    lines.push('## 3. Target Technology Stack', '');
    for (const t of spec.techStack) lines.push(`- ${t}`);
    lines.push('');
  }

  if ((spec?.dataModels && spec.dataModels.length > 0) || tableSummaries.length > 0) {
    lines.push('## 4. Data Models & Structured Tables', '');
    if (spec?.dataModels && spec.dataModels.length > 0) {
      for (const dm of spec.dataModels) lines.push(`- ${dm}`);
      lines.push('');
    }
    if (tableSummaries.length > 0) {
      lines.push('Seed / benchmark CSV datasets are checked into `data/`:', '');
      for (const t of tableSummaries) {
        lines.push(`- \`${t.tableName}\` (\`${t.filePath}\`, ${t.rowCount} rows) — columns: \`${t.columns.join('`, `') || 'raw'}\``);
      }
      lines.push('');
    }
  }

  if (primaryMermaid) {
    lines.push('## 5. System Topology (Mermaid)', '', '```mermaid', primaryMermaid, '```', '');
  }

  if (dashboardWidgets.length > 0) {
    lines.push('## 6. Reference KPI & Analytics Queries (`dashboard/queries.sql`)', '');
    for (const w of dashboardWidgets.slice(0, 12)) {
      lines.push(`- **${w.title}** (\`${w.kind}\`): \`${w.sql.replace(/\s+/g, ' ').trim().slice(0, 180)}\``);
    }
    lines.push('');
  }

  if (spec?.milestones && spec.milestones.length > 0) {
    lines.push('## 7. Implementation Milestones', '');
    spec.milestones.forEach((m, i) => lines.push(`${i + 1}. ${m}`));
    lines.push('');
  }

  if (spec?.guardrails && spec.guardrails.length > 0) {
    lines.push('## 8. Non-Negotiable Guardrails', '');
    for (const g of spec.guardrails) lines.push(`- ${g}`);
    lines.push('');
  }

  if (infraAgentPrompt) {
    lines.push('---', '', '## Cloud Infrastructure & Reference Scaffold Notes', '', infraAgentPrompt.trim(), '');
  }

  return `${lines.join('\n').trim()}\n`;
}

/**
 * Compiles the full project into files ready for atomic GitHub repository sync.
 */
export function buildProjectRepoFiles(input: ProjectRepoBundleInput): RepoBundleFile[] {
  const { project, workspace, tables, implementationOptions } = input;
  const pages = workspace?.pages ?? [];
  const tableSummaries = decodeTablesForRepo(tables);
  const files: RepoBundleFile[] = [];
  const usedPaths = new Set<string>();

  const addFile = (file: RepoBundleFile) => {
    if (usedPaths.has(file.path)) return;
    usedPaths.add(file.path);
    files.push(file);
  };

  // Identify diagram pages & primary architecture scene
  const diagramScenes: { scene: Scene; title: string; path: string; mermaid: string }[] = [];
  for (let i = 0; i < pages.length; i++) {
    const scene = pages[i].scene;
    if (!hasDiagram(scene)) continue;
    const mermaid = sceneToMermaid(scene);
    if (!mermaid) continue;
    const path = diagramScenes.length === 0
      ? 'spec/architecture.mmd'
      : `spec/architecture-${safeSlug(scene.title || `page-${i + 1}`, `page-${i + 1}`, 32)}.mmd`;
    diagramScenes.push({ scene, title: scene.title || `Page ${i + 1}`, path, mermaid });
  }
  const primaryDiagramScene = diagramScenes[0]?.scene ?? null;
  const primaryMermaid = diagramScenes[0]?.mermaid ?? '';

  // Compile GCP Terraform + App scaffold when there is a diagram
  let infraBundleFiles: RepoBundleFile[] = [];
  let infraAgentPrompt: string | undefined;
  if (primaryDiagramScene) {
    try {
      const impl = generateImplementationBundle(primaryDiagramScene, implementationOptions);
      for (const f of impl.files) {
        if (f.path === 'AGENT_PROMPT.md') {
          infraAgentPrompt = f.content;
          continue;
        }
        // We emit richer project-level README.md, AGENT_PROMPT.md, and docs/DOCUMENTATION.md
        if (f.path === 'README.md' || f.path === 'spec/architecture.md') continue;
        const category: RepoFileCategory =
          f.category === 'infra' ? 'infra'
            : f.category === 'app' ? 'app'
              : f.category === 'ops' ? 'ops'
                : f.path === 'SETUP_GUIDE.md' ? 'root'
                  : 'spec';
        infraBundleFiles.push({
          path: f.path,
          content: f.content,
          category,
          description: f.description,
        });
      }
    } catch {
      // Non-fatal: still sync all project docs, data, dashboards, decks & spec
    }
  }

  // Collect docs, dashboards, board queries, and decks across pages
  const docFiles: RepoBundleFile[] = [];
  const sqlSections: string[] = [];
  const dashboardWidgets: { title: string; kind: string; sql: string }[] = [];
  const decks: { pageTitle: string; deck: DeckSpec }[] = [];

  for (let i = 0; i < pages.length; i++) {
    const scene = pages[i].scene;
    const pageTitle = scene.title || `Page ${i + 1}`;

    if (scene.blocks.length > 0) {
      const md = bookToMarkdown(scene, { includeDiagram: true });
      const path = docFiles.length === 0
        ? 'docs/DOCUMENTATION.md'
        : `docs/${safeSlug(pageTitle, `page-${i + 1}`, 40)}.md`;
      docFiles.push({
        path,
        content: md.endsWith('\n') ? md : `${md}\n`,
        category: 'docs',
        description: `Documentation book for ${pageTitle} (${scene.blocks.length} chapters)`,
      });
    }

    if (scene.dashboard && scene.dashboard.widgets.length > 0) {
      sqlSections.push(dashboardToSqlBundle(scene.dashboard));
      for (const w of scene.dashboard.widgets) {
        dashboardWidgets.push({ title: w.title, kind: w.kind, sql: w.sql });
      }
    }

    if (scene.board && scene.board.widgets.length > 0) {
      sqlSections.push(`-- Exploration Board: ${scene.board.title || pageTitle}\n${dashboardToSqlBundle(scene.board)}`);
    }

    if (scene.deck && scene.deck.slides.length > 0) {
      decks.push({ pageTitle, deck: scene.deck });
    }
  }

  // 1. Root README.md & AGENT_PROMPT.md
  addFile({
    path: 'README.md',
    content: renderProjectReadme({
      project,
      primaryMermaid,
      tableSummaries,
      hasInfra: infraBundleFiles.some((f) => f.category === 'infra'),
      hasDocs: docFiles.length > 0,
      hasDashboard: sqlSections.length > 0,
      hasDeck: decks.length > 0,
      diagramPages: diagramScenes.map((d) => ({ path: d.path, title: d.title })),
    }),
    category: 'root',
    description: 'Project overview, build plan, Mermaid architecture & repository map',
  });

  addFile({
    path: 'AGENT_PROMPT.md',
    content: renderAgentPrompt({
      project,
      primaryMermaid,
      tableSummaries,
      dashboardWidgets,
      infraAgentPrompt,
    }),
    category: 'root',
    description: 'Drop-in engineering brief so AI coding agents know exactly what to build',
  });

  // 2. Build Spec (Markdown + JSON)
  if (project.buildSpec) {
    addFile({
      path: 'spec/PROJECT_BUILD_SPEC.md',
      content: renderBuildSpecMarkdown(project, project.buildSpec, tableSummaries),
      category: 'spec',
      description: 'Structured product & engineering specification extracted from research',
    });
    addFile({
      path: 'spec/project-build-spec.json',
      content: `${JSON.stringify(project.buildSpec, null, 2)}\n`,
      category: 'spec',
      description: 'Machine-readable ProjectBuildSpec JSON for agents and tooling',
    });
  }

  // 3. Architecture Mermaid diagrams
  for (const d of diagramScenes) {
    addFile({
      path: d.path,
      content: `${d.mermaid.trim()}\n`,
      category: 'spec',
      description: `Mermaid architecture diagram — ${d.title}`,
    });
  }

  // 4. Documentation chapters
  for (const df of docFiles) addFile(df);

  // 5. Dashboard & Board SQL
  if (sqlSections.length > 0) {
    addFile({
      path: 'dashboard/queries.sql',
      content: `${sqlSections.join('\n\n').trim()}\n`,
      category: 'analytics',
      description: `Verified SQL queries (${dashboardWidgets.length} dashboard widgets)`,
    });
  }

  // 6. Executive Deck outline
  if (decks.length > 0) {
    const totalSlides = decks.reduce((sum, d) => sum + d.deck.slides.length, 0);
    addFile({
      path: 'deck/deck-outline.md',
      content: renderDeckMarkdown(decks),
      category: 'analytics',
      description: `Executive slide deck outline (${totalSlides} slides with speaker notes)`,
    });
  }

  // 7. Structured data tables as CSV
  for (const t of tableSummaries) {
    addFile({
      path: t.filePath,
      content: t.content,
      category: 'data',
      description: t.description || `Dataset table ${t.tableName} (${t.rowCount} rows)`,
    });
  }

  // 8. Terraform + App implementation scaffold
  for (const f of infraBundleFiles) addFile(f);

  // 9. Re-openable Studio project snapshot
  const storedTables: StoredTable[] = tables.map((t) => ('projectId' in t ? t : { ...t, projectId: project.id }));
  const fullSnapshot = projectToFile(project, workspace, storedTables);
  if (fullSnapshot.length <= MAX_STUDIO_SNAPSHOT_BYTES) {
    addFile({
      path: '.studio/project.json',
      content: `${fullSnapshot}\n`,
      category: 'studio',
      description: 'Complete Voice Whiteboard Studio project snapshot (re-importable)',
    });
  } else {
    // Keep workspace & metadata without large raw table payloads (already exported under data/)
    const slimSnapshot = projectToFile(project, workspace, []);
    if (slimSnapshot.length <= MAX_STUDIO_SNAPSHOT_BYTES) {
      addFile({
        path: '.studio/project.json',
        content: `${slimSnapshot}\n`,
        category: 'studio',
        description: 'Voice Whiteboard Studio workspace snapshot (datasets exported under data/)',
      });
    }
  }

  return files;
}
