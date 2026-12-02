import { useEffect, useRef, useState } from 'react';
import type { QueryExecutionResult } from '../data/sqlEngine';
import { AccountMenu } from './AccountMenu';
import {
  dashboardToGrafanaJson,
  dashboardToSqlBundle,
  dashboardToStandaloneHtml,
  dashboardToVegaLiteHandoff,
} from '../engine/dashboard';
import { hasDashboard, hasDeck, hasDiagram, isBlankScene } from '../engine/types';
import { DECK_THEME_LABELS } from '../engine/deck';
import { downloadDeckPptx, openDeckInGoogleSlides } from './deck/deckActions';
import { bookToMarkdown, bookToStandaloneHtml } from '../engine/book';
import { addChapter } from './chapters';
import { Icon, IconButton, useStoreRevision, useStudio, useWorkspaceRevision } from './context';
import { usePopoverMenu } from './domTransitions';
import { dataUrlToBlob, exportDiagramImage, type ImageFormat } from './canvas/imageExport';
import { download, downloadDataUrl, fileName, pagesFromJson, pagesToJson, toDrawio } from './export';
import { ProjectSwitcher } from './projects/ProjectSwitcher';

const TYPE_LABEL: Record<string, string> = {
  architecture: 'Architecture', flowchart: 'Flowchart', c4: 'C4', network: 'Network', generic: 'Diagram',
};

export function TopBar({
  panelOpen,
  togglePanel,
  dashboardResults,
}: {
  panelOpen: boolean;
  togglePanel: () => void;
  dashboardResults?: Record<string, QueryExecutionResult | undefined>;
}) {
  const { project, workspace, store, notify, openSettings, openDataSources, openImplement, openGithubSync, googleClientId } = useStudio();
  useStoreRevision(store);
  useWorkspaceRevision(workspace);
  const scene = store.scene;
  const pages = workspace.pages.map((p) => p.store.scene);
  const nothing = pages.every(isBlankScene);
  const docName = pages.length > 1 ? { ...scene, title: pages[0].title || scene.title } : scene;
  const [title, setTitle] = useState(scene.title);
  const [menu, setMenu] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => setTitle(scene.title), [scene.title]);
  usePopoverMenu({
    open: menu,
    onOpenChange: setMenu,
    menuRef,
    triggerRef,
    placement: 'bottom-end',
  });

  const saveImage = (format: ImageFormat) => {
    setMenu(false);
    exportDiagramImage(format)
      .then((url) => downloadDataUrl(fileName(scene, format), url))
      .catch((e: unknown) => notify(e instanceof Error ? e.message : String(e)));
  };
  // The clipboard write starts within the click, with the picture still on its way (Safari needs that)
  const copyImage = () => {
    setMenu(false);
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      notify('This browser cannot copy pictures; export a PNG instead.');
      return;
    }
    const png = exportDiagramImage('png').then(dataUrlToBlob);
    navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
      .then(() => notify('Copied the diagram as a picture — paste it into a document or a chat.'))
      .catch((e: unknown) => notify(`The picture could not be copied (${e instanceof Error ? e.message : String(e)}).`));
  };

  const commitTitle = () => {
    const t = title.trim();
    if (t !== scene.title) {
      const fallback = hasDashboard(scene) ? 'Untitled dashboard' : hasDeck(scene) ? 'Untitled presentation' : 'Untitled diagram';
      store.edit({ title: t || fallback }, { source: 'manual', label: 'Renamed the page' });
    }
  };
  const empty = scene.nodes.length === 0;
  const view = workspace.view;
  const docOpen = view === 'doc';
  const diagramOpen = view === 'diagram';
  const chapters = scene.blocks.length;

  let chipLabel: string | null = null;
  if (view === 'dashboard' && scene.dashboard) {
    chipLabel = `Live SQL · ${scene.dashboard.widgets.length} ${scene.dashboard.widgets.length === 1 ? 'widget' : 'widgets'}`;
  } else if (view === 'board' && scene.board) {
    const pinned = scene.board.widgets.filter((w) => w.promotedAs != null).length;
    chipLabel = `Board · ${scene.board.widgets.length} ${scene.board.widgets.length === 1 ? 'chart' : 'charts'}${pinned > 0 ? ` · ${pinned} on dashboard` : ''}`;
  } else if (view === 'deck' && scene.deck) {
    chipLabel = `Deck · ${scene.deck.slides.length} ${scene.deck.slides.length === 1 ? 'slide' : 'slides'} · ${DECK_THEME_LABELS[scene.deck.theme] ?? DECK_THEME_LABELS.midnight}`;
  } else if (!empty && diagramOpen) {
    chipLabel = `${TYPE_LABEL[scene.type]} · ${scene.direction === 'LR' ? 'left to right' : 'top to bottom'}`;
  }

  return (
    <header className="top-bar">
      <div className="brand" aria-hidden="true"><Icon name="graphic_eq" size={22} /></div>
      <ProjectSwitcher />
      <span className="crumb-sep" aria-hidden="true">/</span>
      <input
        className="title-input"
        value={title}
        placeholder="Untitled page"
        aria-label="Diagram title"
        onChange={(e) => setTitle(e.target.value)}
        onBlur={commitTitle}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            setTitle(scene.title);
            e.currentTarget.blur();
          }
        }}
      />
      {chipLabel && <span className="type-chip">{chipLabel}</span>}
      <div className="spacer" />
      <div className="toolbar-group">
        <IconButton icon="undo" label="Undo" shortcut="⌘Z" disabled={!store.canUndo()} onClick={() => store.undo()} />
        <IconButton icon="redo" label="Redo" shortcut="⇧⌘Z" disabled={!store.canRedo()} onClick={() => store.redo()} />
        <span className="divider" role="separator" aria-orientation="vertical" />
        {diagramOpen && (
          <>
            <IconButton icon="auto_awesome_mosaic" label="Tidy up layout" disabled={empty}
              onClick={() => store.relayout({ source: 'manual' }).catch((e) => notify(String(e)))} />
            <IconButton icon={scene.direction === 'LR' ? 'swap_vert' : 'swap_horiz'} label={scene.direction === 'LR' ? 'Lay out top to bottom' : 'Lay out left to right'} disabled={empty}
              onClick={() => store.relayout({ source: 'manual' }, scene.direction === 'LR' ? 'TB' : 'LR').catch((e) => notify(String(e)))} />
            <span className="divider" role="separator" aria-orientation="vertical" />
          </>
        )}
        <IconButton icon="menu_book" label={docOpen ? 'Show the diagram' : chapters > 0 ? 'Documentation' : 'Write documentation'} selected={docOpen}
          onClick={() => workspace.showView(docOpen ? 'diagram' : 'doc')} />
        <IconButton icon="rocket_launch" label="Data-first architecture, Terraform & live GCP logs"
          onClick={() => openImplement()} />
        {project.github ? (
          <button
            type="button"
            className="tonal-btn topbar-github-btn"
            onClick={() => openGithubSync()}
            data-tooltip={`Linked to ${project.github.repo} — click to sync`}
            aria-label={`Sync GitHub repository ${project.github.repo}`}
          >
            <Icon name="cloud_sync" size={17} />
            <span className="topbar-github-label">{project.github.repo.split('/')[1] || project.github.repo}</span>
          </button>
        ) : (
          <IconButton icon="cloud_sync" label="GitHub repository sync"
            onClick={() => openGithubSync()} />
        )}
        <IconButton icon="note_add" label="Add a chapter to the documentation" onClick={() => addChapter(workspace, store, 'text')} />
        <IconButton icon="table_chart" label="Add a table to the documentation" onClick={() => addChapter(workspace, store, 'table')} />
        <IconButton icon="database" label="BigQuery Catalog & Data Sources" onClick={() => openDataSources('bigquery')} />
        <span className="divider" role="separator" aria-orientation="vertical" />
        <div className="menu-anchor">
          <button
            ref={triggerRef}
            type="button"
            className="tonal-btn export-trigger-btn"
            onClick={() => setMenu((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={menu}
          >
            <Icon name="download" size={18} /> <span className="export-trigger-label">Export</span>
          </button>
          <div ref={menuRef} popover="auto" className="menu menu-popover menu-end" role="menu" aria-label="Export and file actions">
            {hasDashboard(scene) && scene.dashboard && (
              <>
                <button type="button" role="menuitem" onClick={() => {
                  download(fileName(scene, 'html'), dashboardToStandaloneHtml(scene.dashboard!, dashboardResults ?? {}), 'text/html');
                  setMenu(false);
                }}>
                  <Icon name="dashboard" size={20} />
                  <span>Dashboard HTML (.html)<small>Interactive report with transparent SQL per widget</small></span>
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  download(fileName(scene, 'sql'), dashboardToSqlBundle(scene.dashboard!), 'application/sql');
                  setMenu(false);
                }}>
                  <Icon name="table_chart" size={20} />
                  <span>SQL Queries (.sql)<small>Annotated read-only queries &amp; filter bindings</small></span>
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  download(fileName(scene, 'vg.json'), dashboardToVegaLiteHandoff(scene.dashboard!, dashboardResults ?? {}), 'application/json');
                  setMenu(false);
                }}>
                  <Icon name="show_chart" size={20} />
                  <span>Vega-Lite Spec (.vg.json)<small>BI handoff for Hex, Observable, or Jupyter</small></span>
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  download(fileName(scene, 'grafana.json'), dashboardToGrafanaJson(scene.dashboard!), 'application/json');
                  setMenu(false);
                }}>
                  <Icon name="pie_chart" size={20} />
                  <span>Grafana Dashboard (.grafana.json)<small>24-column observability JSON model</small></span>
                </button>
                <hr className="menu-divider" />
              </>
            )}
            {hasDeck(scene) && scene.deck && (
              <>
                <button type="button" role="menuitem" onClick={() => {
                  setMenu(false);
                  void downloadDeckPptx(scene.deck!, notify);
                }}>
                  <Icon name="slideshow" size={20} />
                  <span>PowerPoint (.pptx)<small>The deck: editable slides, native charts, speaker notes</small></span>
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  setMenu(false);
                  void openDeckInGoogleSlides(scene.deck!, googleClientId, notify);
                }}>
                  <Icon name="add_to_drive" size={20} />
                  <span>Google Slides<small>{googleClientId ? 'Saves the deck to your Google Drive' : 'Needs GOOGLE_CLIENT_ID on the studio server'}</small></span>
                </button>
                <hr className="menu-divider" />
              </>
            )}
            <button type="button" role="menuitem" onClick={() => { setMenu(false); openImplement(); }}>
              <Icon name="rocket_launch" size={20} />
              <span>Implement Architecture (.zip)<small>Data audit, Terraform, GCP references &amp; live logs</small></span>
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenu(false); openGithubSync(); }}>
              <Icon name="cloud_sync" size={20} />
              <span>Sync to GitHub repository…<small>{project.github ? `Push latest changes to ${project.github.repo}` : 'Create a new repo or push to an existing one'}</small></span>
            </button>
            <button type="button" role="menuitem" disabled={!hasDiagram(scene) && pages.every((p) => !hasDiagram(p))} onClick={() => { download(fileName(docName, 'drawio'), toDrawio(pages), 'application/xml'); setMenu(false); }}>
              <Icon name="account_tree" size={20} />
              <span>draw.io file{pages.length > 1 ? ` · ${pages.length} pages` : ''}<small>Open and fine-tune in draw.io</small></span>
            </button>
            {pages.length > 1 && (
              <button type="button" role="menuitem" disabled={isBlankScene(scene)} onClick={() => { download(fileName(scene, 'drawio'), toDrawio(scene), 'application/xml'); setMenu(false); }}>
                <Icon name="account_tree" size={20} /><span>draw.io file · this page<small>Only “{workspace.pageTitle(workspace.active)}”</small></span>
              </button>
            )}
            <button type="button" role="menuitem" disabled={!hasDiagram(scene)} onClick={() => saveImage('png')}>
              <Icon name="image" size={20} /><span>PNG image<small>This page’s diagram, sharp on any screen</small></span>
            </button>
            <button type="button" role="menuitem" disabled={!hasDiagram(scene)} onClick={() => saveImage('svg')}>
              <Icon name="image" size={20} /><span>SVG image<small>Scales without blur, for the web</small></span>
            </button>
            <button type="button" role="menuitem" disabled={!hasDiagram(scene)} onClick={copyImage}>
              <Icon name="content_copy" size={20} /><span>Copy as image<small>Paste into Docs, Slides or a chat</small></span>
            </button>
            <hr className="menu-divider" />
            <button type="button" role="menuitem" disabled={chapters === 0} onClick={() => {
              const name = fileName(scene, 'md').replace(/\.md$/, '-documentation.md');
              download(name, bookToMarkdown(scene, { includeDiagram: true }), 'text/markdown');
              setMenu(false);
            }}>
              <Icon name="menu_book" size={20} />
              <span>Documentation (.md)<small>{chapters > 0 ? `${chapters} ${chapters === 1 ? 'chapter' : 'chapters'} + Mermaid diagram of “${workspace.pageTitle(workspace.active)}”` : 'This page has no documentation yet'}</small></span>
            </button>
            <button type="button" role="menuitem" disabled={chapters === 0} onClick={() => {
              const name = fileName(scene, 'html').replace(/\.html$/, '-documentation.html');
              download(name, bookToStandaloneHtml(scene), 'text/html');
              setMenu(false);
            }}>
              <Icon name="article" size={20} />
              <span>Documentation HTML (.html)<small>{chapters > 0 ? 'Standalone guide with embedded vector architecture SVG' : 'This page has no documentation yet'}</small></span>
            </button>
            <button type="button" role="menuitem" disabled={nothing} onClick={() => { download(fileName(docName, 'json'), pagesToJson(pages), 'application/json'); setMenu(false); }}>
              <Icon name="data_object" size={20} /><span>Studio file (.json)<small>All pages, to open again here later</small></span>
            </button>
            <hr className="menu-divider" />
            <button type="button" role="menuitem" onClick={() => { fileRef.current?.click(); setMenu(false); }}>
              <Icon name="upload_file" size={20} /><span>Open a studio file…<small>Its pages open as new pages</small></span>
            </button>
            <button type="button" role="menuitem" onClick={() => {
              workspace.addPage({ label: 'New page' });
              setMenu(false);
            }}>
              <Icon name="add" size={20} /><span>New page</span>
            </button>
          </div>
          <input
            ref={fileRef} type="file" accept=".json,application/json" hidden
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file == null) return;
              const opened = pagesFromJson(await file.text());
              if (opened == null) {
                notify('That file is not a studio diagram.');
                return;
              }
              // Each new page goes after the previous one, in the order of the file
              const added = opened.map((s) => workspace.addPage({ scene: s, label: `Opened ${file.name}` }));
              workspace.switchTo(added[0].id);
              notify(opened.length === 1 ? `Opened “${opened[0].title || file.name}”` : `Opened ${opened.length} pages from ${file.name}`);
            }}
          />
        </div>
        <IconButton icon={panelOpen ? 'right_panel_close' : 'history'} label={panelOpen ? 'Hide history' : 'History'} selected={panelOpen} onClick={togglePanel} />
        <IconButton icon="settings" label="Settings" onClick={openSettings} />
        <AccountMenu />
      </div>
    </header>
  );
}
