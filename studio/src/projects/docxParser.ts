/**
 * Pure TypeScript Google Docs / Microsoft Word (.docx) parser designed for
 * Gemini Deep Research exports. Runs identically in the browser and in Node
 * (Vitest) using `jszip` with a lightweight OOXML parser — no DOM dependency.
 *
 * Extracts:
 *   - Document title, subtitle, and word count
 *   - Structured sections (headings, bold/italic prose, lists, hyperlinks,
 *     clean `[n]` citation superscripts, and inline Markdown tables)
 *   - Structured tables with column headers, rows, and section context
 *   - Embedded visual figures/charts/diagrams (`word/media/*`) with their
 *     exact section and surrounding prose context for multimodal Gemini analysis
 *   - Numbered Works Cited / References entries with validated external URLs
 */
import JSZip from 'jszip';

export interface ParsedDocxTable {
  index: number;
  sectionHeading: string;
  caption?: string;
  columns: string[];
  rows: string[][];
}

export interface ParsedDocxImage {
  /** 1-based visual index in document reading order. */
  index: number;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  sectionHeading: string;
  surroundingText: string;
  altText?: string;
}

export interface ParsedDocxCitation {
  index: number;
  text: string;
  url?: string;
}

export interface ParsedDocxSection {
  heading: string;
  level: number;
  /** Clean Markdown for the Studio Docs book (headings, paragraphs, lists, inline tables). */
  markdown: string;
  /** Markdown with `[Visual #N]` markers at the exact spots embedded charts/diagrams appeared. */
  promptMarkdown: string;
  tableIndices: number[];
  imageIndices: number[];
}

export interface ParsedDocx {
  fileName: string;
  title: string;
  subtitle?: string;
  sections: ParsedDocxSection[];
  tables: ParsedDocxTable[];
  images: ParsedDocxImage[];
  citations: ParsedDocxCitation[];
  /** Full readable Markdown (without the Works Cited block). */
  fullMarkdown: string;
  /** Full Markdown with `[Visual #N]` anchors for multimodal extraction. */
  promptMarkdown: string;
  wordCount: number;
}

const MAX_XML_BYTES = 8 * 1024 * 1024;
const MAX_IMAGES = 12;
const MAX_TOTAL_IMAGE_BYTES = 18 * 1024 * 1024;
const MIN_IMAGE_BYTES = 1_500;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const CITATION_HEADING_RE = /^(works?\s+cited|lucrari\s+citate|references?|bibliography|bibliografie|sources?|surse|citations?|cited\s+works?|endnotes?)$/i;

// ---------------------------------------------------------------------------
// Minimal, safe OOXML tree parser (zero external XML deps, Node + Browser)
// ---------------------------------------------------------------------------

interface XmlNode {
  /** Local element name (namespace prefix stripped, e.g. "w:p" -> "p"). */
  name: string;
  /** Attributes keyed by both raw name and local name for convenient lookup. */
  attrs: Record<string, string>;
  children: (XmlNode | string)[];
}

function decodeXmlEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, ent: string) => {
    switch (ent) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'nbsp': return ' ';
      default: {
        if (ent.startsWith('#x') || ent.startsWith('#X')) {
          const code = Number.parseInt(ent.slice(2), 16);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
        }
        if (ent.startsWith('#')) {
          const code = Number.parseInt(ent.slice(1), 10);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
        }
        return full;
      }
    }
  });
}

function localName(raw: string): string {
  const idx = raw.indexOf(':');
  return idx >= 0 ? raw.slice(idx + 1) : raw;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const key = m[1];
    const val = decodeXmlEntities(m[2] ?? m[3] ?? '');
    attrs[key] = val;
    const local = localName(key);
    if (!(local in attrs)) attrs[local] = val;
  }
  return attrs;
}

function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, children: [] };
  const stack: XmlNode[] = [root];
  let pos = 0;
  const len = xml.length;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      const tail = xml.slice(pos);
      if (tail) stack[stack.length - 1].children.push(decodeXmlEntities(tail));
      break;
    }
    if (lt > pos) {
      stack[stack.length - 1].children.push(decodeXmlEntities(xml.slice(pos, lt)));
    }
    // Comments: <!-- ... -->
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      pos = end < 0 ? len : end + 3;
      continue;
    }
    // CDATA: <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const data = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      stack[stack.length - 1].children.push(data);
      pos = end < 0 ? len : end + 3;
      continue;
    }
    // Processing instructions <?...?> or declarations <!...>
    if (xml[lt + 1] === '?' || xml[lt + 1] === '!') {
      const gt = xml.indexOf('>', lt + 2);
      pos = gt < 0 ? len : gt + 1;
      continue;
    }
    // Find closing '>' outside quoted attribute values
    let gt = -1;
    let quote: string | null = null;
    for (let i = lt + 1; i < len; i++) {
      const ch = xml[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = i;
        break;
      }
    }
    if (gt < 0) break;

    const rawTag = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag) continue;

    // Closing tag </name>
    if (rawTag.startsWith('/')) {
      const closing = localName(rawTag.slice(1).trim());
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].name === closing) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = body.search(/[\s/]/);
    const tagName = localName(spaceIdx < 0 ? body : body.slice(0, spaceIdx));
    const attrStr = spaceIdx < 0 ? '' : body.slice(spaceIdx);
    const node: XmlNode = { name: tagName, attrs: attrStr ? parseAttributes(attrStr) : {}, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

function childElements(node: XmlNode, name?: string): XmlNode[] {
  const out: XmlNode[] = [];
  for (const ch of node.children) {
    if (typeof ch !== 'string' && (name == null || ch.name === name)) out.push(ch);
  }
  return out;
}

function firstChild(node: XmlNode, name: string): XmlNode | undefined {
  for (const ch of node.children) {
    if (typeof ch !== 'string' && ch.name === name) return ch;
  }
  return undefined;
}

function findAll(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const ch of node.children) {
    if (typeof ch !== 'string') {
      if (ch.name === name) out.push(ch);
      findAll(ch, name, out);
    }
  }
  return out;
}

function plainTextOf(node: XmlNode): string {
  let out = '';
  for (const ch of node.children) {
    if (typeof ch === 'string') out += ch;
    else if (ch.name === 'br' || ch.name === 'cr') out += '\n';
    else if (ch.name === 'tab') out += ' ';
    else out += plainTextOf(ch);
  }
  return out;
}

// ---------------------------------------------------------------------------
// OOXML metadata helpers (relationships, numbering, styles)
// ---------------------------------------------------------------------------

interface RelEntry {
  type: string;
  target: string;
  external: boolean;
}

function parseRelationships(xml: string | null): Map<string, RelEntry> {
  const map = new Map<string, RelEntry>();
  if (!xml) return map;
  const root = parseXml(xml);
  for (const rel of findAll(root, 'Relationship')) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target;
    if (!id || !target) continue;
    map.set(id, {
      type: rel.attrs.Type ?? '',
      target,
      external: (rel.attrs.TargetMode ?? '').toLowerCase() === 'external',
    });
  }
  return map;
}

/** Maps `numId` -> per `ilvl` whether the list is ordered (true) or bulleted (false). */
function parseNumbering(xml: string | null): Map<string, Map<number, boolean>> {
  const result = new Map<string, Map<number, boolean>>();
  if (!xml) return result;
  const root = parseXml(xml);
  const abstractFormats = new Map<string, Map<number, boolean>>();
  for (const abs of findAll(root, 'abstractNum')) {
    const absId = abs.attrs.abstractNumId;
    if (!absId) continue;
    const levels = new Map<number, boolean>();
    for (const lvl of childElements(abs, 'lvl')) {
      const ilvl = Number.parseInt(lvl.attrs.ilvl ?? '0', 10);
      const fmt = firstChild(lvl, 'numFmt')?.attrs.val?.toLowerCase() ?? 'bullet';
      const ordered = fmt !== 'bullet' && fmt !== 'none';
      levels.set(Number.isFinite(ilvl) ? ilvl : 0, ordered);
    }
    abstractFormats.set(absId, levels);
  }
  for (const num of findAll(root, 'num')) {
    const numId = num.attrs.numId;
    const absId = firstChild(num, 'abstractNumId')?.attrs.val;
    if (!numId || !absId) continue;
    const levels = abstractFormats.get(absId);
    if (levels) result.set(numId, levels);
  }
  return result;
}

/** Maps `styleId` -> heading level (1..6, or 0 for Title). */
function parseStyleHeadings(xml: string | null): Map<string, number> {
  const map = new Map<string, number>();
  if (!xml) return map;
  const root = parseXml(xml);
  for (const st of findAll(root, 'style')) {
    const id = st.attrs.styleId;
    if (!id) continue;
    const name = firstChild(st, 'name')?.attrs.val ?? '';
    const pPr = firstChild(st, 'pPr');
    const outline = pPr ? firstChild(pPr, 'outlineLvl')?.attrs.val : undefined;
    if (outline != null && /^\d+$/.test(outline)) {
      const lvl = Number.parseInt(outline, 10) + 1;
      if (lvl >= 1 && lvl <= 6) {
        map.set(id, lvl);
        continue;
      }
    }
    const inferred = headingLevelFromStyleName(id) ?? headingLevelFromStyleName(name);
    if (inferred != null) map.set(id, inferred);
  }
  return map;
}

function headingLevelFromStyleName(name: string | undefined): number | null {
  if (!name) return null;
  const trimmed = name.trim();
  if (/^title$/i.test(trimmed)) return 1;
  const m = /^(?:heading|titlu|titre|uberschrift|encabezado)\s*([1-6])$/i.exec(
    trimmed.normalize('NFD').replace(/[\u0300-\u036f]/g, ''),
  );
  if (m) return Number.parseInt(m[1], 10);
  return null;
}

function isSafeHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  // Filter Google Docs' broken citation placeholder
  if (/^https?:\/\/docs\.google\.com\/unknown_url\b/i.test(trimmed)) return false;
  return true;
}

function normalizeAsciiHeading(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isBoolPropEnabled(rPr: XmlNode | undefined, tag: string): boolean {
  if (!rPr) return false;
  const el = firstChild(rPr, tag);
  if (!el) return false;
  const val = el.attrs.val;
  if (val == null) return true;
  return val !== '0' && val.toLowerCase() !== 'false';
}

interface InlineRun {
  text: string;
  bold: boolean;
  italic: boolean;
  superscript: boolean;
  href?: string;
}

function extractRunsFromContainer(node: XmlNode, rels: Map<string, RelEntry>, inheritedHref?: string): InlineRun[] {
  const runs: InlineRun[] = [];
  for (const ch of node.children) {
    if (typeof ch === 'string') continue;
    if (ch.name === 'hyperlink') {
      const rid = ch.attrs['r:id'] ?? ch.attrs.id;
      const rel = rid ? rels.get(rid) : undefined;
      const href = rel?.external && isSafeHttpUrl(rel.target) ? rel.target : inheritedHref;
      runs.push(...extractRunsFromContainer(ch, rels, href));
      continue;
    }
    if (ch.name === 'smartTag' || ch.name === 'sdt' || ch.name === 'sdtContent' || ch.name === 'ins') {
      runs.push(...extractRunsFromContainer(ch, rels, inheritedHref));
      continue;
    }
    if (ch.name !== 'r') continue;

    const rPr = firstChild(ch, 'rPr');
    const bold = isBoolPropEnabled(rPr, 'b');
    const italic = isBoolPropEnabled(rPr, 'i');
    const vertAlign = rPr ? firstChild(rPr, 'vertAlign')?.attrs.val?.toLowerCase() : undefined;
    const superscript = vertAlign === 'superscript';

    let text = '';
    for (const rChild of ch.children) {
      if (typeof rChild === 'string') continue;
      if (rChild.name === 't' || rChild.name === 'delText') {
        if (rChild.name === 't') text += plainTextOf(rChild);
      } else if (rChild.name === 'tab') {
        text += ' ';
      } else if (rChild.name === 'br' || rChild.name === 'cr') {
        text += '\n';
      } else if (rChild.name === 'noBreakHyphen') {
        text += '-';
      }
    }
    if (!text) continue;
    runs.push({ text, bold, italic, superscript, href: inheritedHref });
  }
  return runs;
}

function formatMarkdownRuns(runs: InlineRun[], opts: { stripFormatting?: boolean } = {}): string {
  // Coalesce adjacent runs with the same style & link so Markdown markers stay clean
  const merged: InlineRun[] = [];
  for (const r of runs) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.bold === r.bold &&
      prev.italic === r.italic &&
      prev.superscript === r.superscript &&
      prev.href === r.href
    ) {
      prev.text += r.text;
    } else {
      merged.push({ ...r });
    }
  }

  const parts: string[] = [];
  for (const r of merged) {
    // Gemini Deep Research marks inline citations as superscript digits (e.g. "1", "14", "3, 6")
    if (r.superscript) {
      const trimmed = r.text.trim();
      if (/^\d+(?:[,\s–-]+\d+)*$/.test(trimmed)) {
        if (opts.stripFormatting) {
          parts.push(` [${trimmed}]`);
        } else {
          parts.push(` [${trimmed}]`);
        }
        continue;
      }
    }
    if (opts.stripFormatting) {
      parts.push(r.text);
      continue;
    }
    const leadMatch = /^(\s*)/.exec(r.text);
    const trailMatch = /(\s*)$/.exec(r.text);
    const lead = leadMatch ? leadMatch[1] : '';
    const trail = trailMatch ? trailMatch[1] : '';
    const core = r.text.slice(lead.length, r.text.length - trail.length);
    if (!core) {
      parts.push(r.text);
      continue;
    }

    let formatted = core;
    if (r.href) {
      // Avoid ugly [unknown_url](...) or double-wrapping if core has brackets
      const safeLabel = core.replace(/\[/g, '(').replace(/\]/g, ')');
      formatted = `[${safeLabel}](${r.href})`;
    } else if (r.bold && r.italic) {
      formatted = `***${core}***`;
    } else if (r.bold) {
      formatted = `**${core}**`;
    } else if (r.italic) {
      formatted = `*${core}*`;
    }
    parts.push(`${lead}${formatted}${trail}`);
  }

  return parts
    .join('')
    .replace(/\s+\[/g, ' [')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function extractImageRefsFromParagraph(p: XmlNode): { embedId: string; altText?: string }[] {
  const refs: { embedId: string; altText?: string }[] = [];
  for (const drawing of findAll(p, 'drawing')) {
    const docPr = findAll(drawing, 'docPr')[0];
    const alt = docPr?.attrs.descr?.trim() || docPr?.attrs.title?.trim() || undefined;
    for (const blip of findAll(drawing, 'blip')) {
      const embedId = blip.attrs['r:embed'] ?? blip.attrs.embed;
      if (embedId) refs.push({ embedId, altText: alt });
    }
  }
  for (const pict of findAll(p, 'pict')) {
    for (const img of findAll(pict, 'imagedata')) {
      const embedId = img.attrs['r:id'] ?? img.attrs.id;
      if (embedId) refs.push({ embedId });
    }
  }
  return refs;
}

function escapeMdCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function buildPipeTable(columns: string[], rows: string[][]): string {
  const header = `| ${columns.map(escapeMdCell).join(' | ')} |`;
  const sep = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${columns.map((_, i) => escapeMdCell(r[i] ?? '')).join(' | ')} |`);
  return [header, sep, ...body].join('\n');
}

function resolveWordTargetPath(target: string): string {
  const clean = target.replace(/^\/+/, '');
  if (clean.startsWith('word/')) return clean;
  if (clean.startsWith('../')) return clean.replace(/^\.\.\//, '');
  return `word/${clean}`;
}

function titleFromFileName(fileName: string): string {
  return fileName
    .replace(/\.docx$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Research Report';
}

async function readZipTextSafe(zip: JSZip, path: string): Promise<string | null> {
  const file = zip.file(path);
  if (!file) return null;
  const bytes = await file.async('uint8array');
  if (bytes.byteLength > MAX_XML_BYTES) {
    throw new Error(`The file "${path}" inside this .docx exceeds the ${Math.round(MAX_XML_BYTES / (1024 * 1024))} MB safety limit.`);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * Parses a Google Docs / Word `.docx` archive into structured sections,
 * tables, embedded visual images, and citations.
 */
export async function parseDocx(input: Uint8Array | ArrayBuffer, fileName = 'research.docx'): Promise<ParsedDocx> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('This file does not appear to be a valid .docx document (invalid ZIP header).');
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new Error('Could not open this .docx archive. Export the document again as Microsoft Word (.docx) from Google Docs.');
  }

  const documentXml = await readZipTextSafe(zip, 'word/document.xml');
  if (!documentXml) {
    throw new Error('This archive is missing word/document.xml and is not a valid .docx document.');
  }

  const [relsXml, numberingXml, stylesXml, coreXml] = await Promise.all([
    readZipTextSafe(zip, 'word/_rels/document.xml.rels'),
    readZipTextSafe(zip, 'word/numbering.xml'),
    readZipTextSafe(zip, 'word/styles.xml'),
    readZipTextSafe(zip, 'docProps/core.xml'),
  ]);

  const rels = parseRelationships(relsXml);
  const numbering = parseNumbering(numberingXml);
  const styleHeadings = parseStyleHeadings(stylesXml);

  let coreTitle = '';
  if (coreXml) {
    const coreRoot = parseXml(coreXml);
    coreTitle = plainTextOf(findAll(coreRoot, 'title')[0] ?? { name: '', attrs: {}, children: [] }).trim();
  }

  const docRoot = parseXml(documentXml);
  const body = findAll(docRoot, 'body')[0];
  if (!body) {
    throw new Error('Could not find document body inside word/document.xml.');
  }

  let docTitle = '';
  let docSubtitle: string | undefined;

  interface WorkingSection {
    heading: string;
    level: number;
    mdParts: string[];
    promptParts: string[];
    tableIndices: number[];
    imageIndices: number[];
  }

  const workingSections: WorkingSection[] = [];
  const tables: ParsedDocxTable[] = [];
  const images: ParsedDocxImage[] = [];
  const citations: ParsedDocxCitation[] = [];
  let totalImageBytes = 0;
  let inCitations = false;
  let lastNonEmptyText = '';

  const ensureSection = (heading: string, level: number): WorkingSection => {
    const sec: WorkingSection = {
      heading,
      level,
      mdParts: [],
      promptParts: [],
      tableIndices: [],
      imageIndices: [],
    };
    workingSections.push(sec);
    return sec;
  };

  let currentSection: WorkingSection | null = null;
  const activeSection = (): WorkingSection => {
    if (currentSection == null) {
      currentSection = ensureSection('Overview', 2);
    }
    return currentSection;
  };

  const listCounters = new Map<string, number>();

  for (const el of childElements(body)) {
    if (el.name === 'p') {
      const pPr = firstChild(el, 'pPr');
      const styleId = pPr ? firstChild(pPr, 'pStyle')?.attrs.val : undefined;
      const directOutline = pPr ? firstChild(pPr, 'outlineLvl')?.attrs.val : undefined;
      let headingLevel: number | null = null;
      if (directOutline != null && /^\d+$/.test(directOutline)) {
        const lvl = Number.parseInt(directOutline, 10) + 1;
        if (lvl >= 1 && lvl <= 6) headingLevel = lvl;
      }
      if (headingLevel == null && styleId) {
        headingLevel = styleHeadings.get(styleId) ?? headingLevelFromStyleName(styleId);
      }
      const isSubtitleStyle = styleId != null && /^subtitle$/i.test(styleId);

      const runs = extractRunsFromContainer(el, rels);
      const plain = formatMarkdownRuns(runs, { stripFormatting: true });
      const md = formatMarkdownRuns(runs);
      const imgRefs = extractImageRefsFromParagraph(el);

      // Extract embedded images in exact reading order
      for (const ref of imgRefs) {
        if (images.length >= MAX_IMAGES) continue;
        const rel = rels.get(ref.embedId);
        if (!rel || rel.external) continue;
        const targetPath = resolveWordTargetPath(rel.target);
        const mediaEntry = zip.file(targetPath);
        if (!mediaEntry) continue;
        const ext = targetPath.split('.').pop()?.toLowerCase() ?? '';
        const mimeType = IMAGE_MIME_BY_EXT[ext];
        if (!mimeType) continue;
        const imgBytes = await mediaEntry.async('uint8array');
        if (imgBytes.byteLength < MIN_IMAGE_BYTES) continue;
        if (totalImageBytes + imgBytes.byteLength > MAX_TOTAL_IMAGE_BYTES) continue;
        totalImageBytes += imgBytes.byteLength;
        const idx = images.length + 1;
        const sec = activeSection();
        images.push({
          index: idx,
          fileName: targetPath.split('/').pop() ?? `image_${idx}.${ext}`,
          mimeType,
          bytes: imgBytes,
          sectionHeading: sec.heading,
          surroundingText: lastNonEmptyText.slice(0, 400),
          ...(ref.altText ? { altText: ref.altText } : {}),
        });
        sec.imageIndices.push(idx);
        sec.promptParts.push(
          `[Embedded Visual #${idx} (${targetPath.split('/').pop()}) in section "${sec.heading}"${ref.altText ? ` — ${ref.altText}` : ''}]`,
        );
      }

      if (!plain) continue;

      // Detect citations / Works Cited section
      if (headingLevel != null && CITATION_HEADING_RE.test(normalizeAsciiHeading(plain))) {
        inCitations = true;
        continue;
      }

      if (inCitations) {
        // If another top-level heading appears after citations, exit citations mode
        if (headingLevel != null && headingLevel <= 2) {
          inCitations = false;
        } else {
          const urlRun = runs.find((r) => isSafeHttpUrl(r.href));
          const textUrlMatch = /https?:\/\/[^\s)>\]]+/i.exec(plain);
          const candidateUrl = urlRun?.href ?? (textUrlMatch && isSafeHttpUrl(textUrlMatch[0]) ? textUrlMatch[0] : undefined);
          // Skip broken Google Docs unknown_url-only placeholders
          if (plain.trim().toLowerCase() === 'unknown_url') continue;
          const cleanLabel = plain
            .replace(/,?\s*https?:\/\/[^\s]+/gi, '')
            .replace(/^[-•*\d.)\s]+/, '')
            .trim();
          citations.push({
            index: citations.length + 1,
            text: cleanLabel || candidateUrl || plain,
            ...(candidateUrl ? { url: candidateUrl } : {}),
          });
          continue;
        }
      }

      // First Heading1 / Title becomes the document title
      if (!docTitle && headingLevel === 1) {
        docTitle = plain;
        currentSection = ensureSection('Executive Overview', 2);
        lastNonEmptyText = plain;
        continue;
      }
      if (isSubtitleStyle && !docSubtitle && workingSections.length <= 1) {
        docSubtitle = plain;
        lastNonEmptyText = plain;
        continue;
      }

      // Major section heading (H1 / H2) starts a new section
      if (headingLevel != null && headingLevel <= 2) {
        currentSection = ensureSection(plain, headingLevel);
        lastNonEmptyText = plain;
        continue;
      }

      // Subheading (H3..H6) stays inside the current section
      if (headingLevel != null && headingLevel >= 3) {
        const sec = activeSection();
        const hashes = headingLevel === 3 ? '##' : '###';
        sec.mdParts.push(`${hashes} ${plain}`);
        sec.promptParts.push(`${hashes} ${plain}`);
        lastNonEmptyText = plain;
        continue;
      }

      // List items
      const numPr = pPr ? firstChild(pPr, 'numPr') : undefined;
      if (numPr) {
        const sec = activeSection();
        const numId = firstChild(numPr, 'numId')?.attrs.val ?? '0';
        const ilvlRaw = firstChild(numPr, 'ilvl')?.attrs.val ?? '0';
        const depth = Math.max(0, Math.min(3, Number.parseInt(ilvlRaw, 10) || 0));
        const ordered = numbering.get(numId)?.get(depth) ?? false;
        const indent = '  '.repeat(depth);
        let prefix: string;
        if (ordered) {
          const key = `${sec.heading}:${numId}:${depth}`;
          const next = (listCounters.get(key) ?? 0) + 1;
          listCounters.set(key, next);
          prefix = `${indent}${next}. `;
        } else {
          prefix = `${indent}- `;
        }
        const line = `${prefix}${md}`;
        const prevMd = sec.mdParts[sec.mdParts.length - 1];
        if (prevMd != null && /^\s*(?:[-*]|\d+\.)\s/.test(prevMd.split('\n').pop() ?? '')) {
          sec.mdParts[sec.mdParts.length - 1] = `${prevMd}\n${line}`;
          sec.promptParts[sec.promptParts.length - 1] = `${sec.promptParts[sec.promptParts.length - 1]}\n${line}`;
        } else {
          sec.mdParts.push(line);
          sec.promptParts.push(line);
        }
        lastNonEmptyText = plain;
        continue;
      }

      // Normal paragraph
      const sec = activeSection();
      sec.mdParts.push(md);
      sec.promptParts.push(md);
      lastNonEmptyText = plain;
      continue;
    }

    if (el.name === 'tbl') {
      const trNodes = childElements(el, 'tr');
      const grid: string[][] = [];
      for (const tr of trNodes) {
        const rowCells: string[] = [];
        for (const tc of childElements(tr, 'tc')) {
          const pTexts: string[] = [];
          for (const p of childElements(tc, 'p')) {
            const cellRuns = extractRunsFromContainer(p, rels);
            const cellPlain = formatMarkdownRuns(cellRuns, { stripFormatting: true });
            if (cellPlain) pTexts.push(cellPlain);
          }
          rowCells.push(pTexts.join(' ').trim());
        }
        if (rowCells.some((c) => c !== '')) grid.push(rowCells);
      }
      if (grid.length < 2) continue;
      const width = Math.max(...grid.map((r) => r.length));
      if (width === 0) continue;
      const columns = Array.from({ length: width }, (_, i) => grid[0][i]?.trim() || `Column ${i + 1}`);
      const rows = grid.slice(1).map((r) => Array.from({ length: width }, (_, i) => r[i]?.trim() ?? ''));

      const sec = activeSection();
      const tblIdx = tables.length + 1;
      tables.push({
        index: tblIdx,
        sectionHeading: sec.heading,
        ...(lastNonEmptyText && lastNonEmptyText.length <= 160 ? { caption: lastNonEmptyText } : {}),
        columns,
        rows,
      });
      sec.tableIndices.push(tblIdx);
      const pipe = buildPipeTable(columns, rows);
      sec.mdParts.push(pipe);
      sec.promptParts.push(pipe);
    }
  }

  const sections: ParsedDocxSection[] = workingSections
    .filter((s) => s.mdParts.length > 0 || s.promptParts.length > 0)
    .map((s) => ({
      heading: s.heading,
      level: s.level,
      markdown: s.mdParts.join('\n\n'),
      promptMarkdown: s.promptParts.join('\n\n'),
      tableIndices: s.tableIndices,
      imageIndices: s.imageIndices,
    }));

  const title = docTitle || coreTitle || titleFromFileName(fileName);
  const fullMarkdown = [
    `# ${title}`,
    ...(docSubtitle ? [`_${docSubtitle}_`] : []),
    ...sections.map((s) => `## ${s.heading}\n\n${s.markdown}`),
  ].join('\n\n');

  const promptMarkdown = [
    `# ${title}`,
    ...(docSubtitle ? [`_${docSubtitle}_`] : []),
    ...sections.map((s) => `## ${s.heading}\n\n${s.promptMarkdown}`),
  ].join('\n\n');

  const wordCount = fullMarkdown.split(/\s+/).filter(Boolean).length;

  return {
    fileName,
    title,
    ...(docSubtitle ? { subtitle: docSubtitle } : {}),
    sections,
    tables,
    images,
    citations,
    fullMarkdown,
    promptMarkdown,
    wordCount,
  };
}
