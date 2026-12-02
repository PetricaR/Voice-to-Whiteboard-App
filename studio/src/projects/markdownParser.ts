/**
 * Pure TypeScript Markdown (`.md`) research document parser designed for
 * Gemini Deep Research exports (Google Docs → Download as Markdown, direct
 * Copy-as-Markdown, Obsidian/Notion/GitHub reports, or pasted Markdown text).
 *
 * Extracts:
 *   - Document title, subtitle (including optional YAML frontmatter), and word count
 *   - Structured sections split on top-level headings (never splitting inside fenced code blocks)
 *   - All Markdown pipe tables with column headers, rows, and section context
 *   - Embedded base64 images (both Google Docs reference-style `[image1]: <data:image/png;base64,...>`
 *     and inline `![alt](data:image/png;base64,...)`) stripped cleanly from prose and returned
 *     as raw bytes + section context for multimodal Gemini extraction
 *   - Numbered Works Cited / References entries with validated HTTP(S) URLs
 */
import type {
  ParsedDocx,
  ParsedDocxCitation,
  ParsedDocxImage,
  ParsedDocxSection,
  ParsedDocxTable,
} from './docxParser';
import { base64ToBytes } from './projectFile';

export type ParsedResearchDocument = ParsedDocx;
export type ParsedResearchSection = ParsedDocxSection;
export type ParsedResearchTable = ParsedDocxTable;
export type ParsedResearchImage = ParsedDocxImage;
export type ParsedResearchCitation = ParsedDocxCitation;

const MAX_IMAGES = 12;
const MAX_TOTAL_IMAGE_BYTES = 18 * 1024 * 1024;
const MIN_IMAGE_BYTES = 200;

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const CITATION_HEADING_RE = /^(works?\s+cited|lucrari\s+citate|references?|bibliography|bibliografie|sources?|surse|citations?|cited\s+works?|endnotes?)$/i;

function normalizeAsciiHeading(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleFromFileName(fileName: string): string {
  return (
    fileName
      .replace(/\.(md|markdown|txt)$/i, '')
      .replace(/[_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Research Report'
  );
}

function isSafeHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (/^https?:\/\/docs\.google\.com\/unknown_url\b/i.test(trimmed)) return false;
  return true;
}

/** Strips basic inline Markdown markers for plain table headers/cells and headings. */
function stripInlineMarkdown(s: string): string {
  return s
    .replace(/<sup>\s*\[?(\d+(?:[,\s–-]+\d+)*)\]?\s*<\/sup>/gi, ' [$1]')
    .replace(/<[^>]+>/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Cleans HTML superscript tags and Google Docs Markdown escape clutter while keeping valid Markdown. */
function cleanMarkdownLine(line: string): string {
  return line
    .replace(/<sup>\s*\[?(\d+(?:[,\s–-]+\d+)*)\]?\s*<\/sup>/gi, ' [$1]')
    .replace(/\s+\[(\d+(?:[,\s–-]+\d+)*)\]/g, ' [$1]')
    .replace(/\s+([.,;:!?])(?=\s|$)/g, '$1');
}

function splitPipeRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim();
  if (!t.includes('-')) return false;
  const cells = splitPipeRow(t);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s+/g, '')));
}

function looksLikeTableRow(line: string): boolean {
  const t = line.trim();
  return t.includes('|') && !t.startsWith('>') && !t.startsWith('#');
}

function parseDataUri(uri: string): { mimeType: string; bytes: Uint8Array } | null {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(uri.trim());
  if (!m) return null;
  let mimeType = m[1].toLowerCase();
  if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) return null;
  try {
    const bytes = base64ToBytes(m[2].replace(/\s+/g, ''));
    if (bytes.byteLength < MIN_IMAGE_BYTES) return null;
    return { mimeType, bytes };
  } catch {
    return null;
  }
}

function extOfMime(mime: string): string {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return 'png';
}

function parseFrontmatter(lines: string[]): { title?: string; subtitle?: string; bodyStart: number } {
  if (lines[0]?.trim() !== '---') return { bodyStart: 0 };
  let end = -1;
  for (let i = 1; i < Math.min(lines.length, 40); i++) {
    if (lines[i].trim() === '---' || lines[i].trim() === '...') {
      end = i;
      break;
    }
  }
  if (end < 0) return { bodyStart: 0 };
  let title: string | undefined;
  let subtitle: string | undefined;
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z_-]+)\s*:\s*(.+)$/.exec(lines[i].trim());
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim().replace(/^["']|["']$/g, '').trim();
    if (!val) continue;
    if (key === 'title') title = val;
    else if (key === 'subtitle' || key === 'description') subtitle = val;
  }
  return { title, subtitle, bodyStart: end + 1 };
}

/**
 * Parses a Markdown (`.md`) research document into the unified
 * `ParsedResearchDocument` representation.
 */
export function parseMarkdownResearch(rawText: string, fileName = 'research.md'): ParsedResearchDocument {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const allLines = normalized.split('\n');
  const fm = parseFrontmatter(allLines);
  const bodyLines = allLines.slice(fm.bodyStart);

  // Pass 1: Collect reference-style base64 image definitions (Google Docs .md export format)
  // e.g. `[image1]: <data:image/png;base64,...>` and omit those massive lines from prose.
  const imageRefDefs = new Map<string, { mimeType: string; bytes: Uint8Array }>();
  const refDefLineIndices = new Set<number>();
  {
    let inFence = false;
    for (let i = 0; i < bodyLines.length; i++) {
      const t = bodyLines[i].trim();
      if (t.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const m = /^\[([^\]]+)\]:\s*<?(data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+)>?\s*$/i.exec(t);
      if (m) {
        const key = m[1].trim().toLowerCase();
        const decoded = parseDataUri(m[2]);
        if (decoded) imageRefDefs.set(key, decoded);
        refDefLineIndices.add(i);
      }
    }
  }

  // Decide heading split level:
  // Normal Deep Research docs have one H1 title and H2 sections. If there are multiple H1s and no H2s, H1 splits sections.
  let h1Count = 0;
  let h2Count = 0;
  {
    let inFence = false;
    for (let i = 0; i < bodyLines.length; i++) {
      if (refDefLineIndices.has(i)) continue;
      const t = bodyLines[i].trim();
      if (t.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      if (/^#\s+\S/.test(t)) h1Count++;
      else if (/^##\s+\S/.test(t)) h2Count++;
    }
  }
  const sectionHeadingMaxLevel = h2Count > 0 ? 2 : 1;

  interface WorkingSection {
    heading: string;
    level: number;
    mdLines: string[];
    promptLines: string[];
    tableIndices: number[];
    imageIndices: number[];
  }

  let docTitle = fm.title ?? '';
  let docSubtitle = fm.subtitle;
  const workingSections: WorkingSection[] = [];
  const tables: ParsedResearchTable[] = [];
  const images: ParsedResearchImage[] = [];
  const citations: ParsedResearchCitation[] = [];
  let totalImageBytes = 0;
  let inCitations = false;
  let lastNonEmptyText = '';

  const ensureSection = (heading: string, level: number): WorkingSection => {
    const sec: WorkingSection = {
      heading,
      level,
      mdLines: [],
      promptLines: [],
      tableIndices: [],
      imageIndices: [],
    };
    workingSections.push(sec);
    return sec;
  };

  let currentSection: WorkingSection | null = null;
  const activeSection = (): WorkingSection => {
    if (currentSection == null) {
      currentSection = ensureSection('Executive Overview', 2);
    }
    return currentSection;
  };

  const registerImage = (decoded: { mimeType: string; bytes: Uint8Array }, altText: string | undefined, refName?: string) => {
    if (images.length >= MAX_IMAGES) return;
    if (totalImageBytes + decoded.bytes.byteLength > MAX_TOTAL_IMAGE_BYTES) return;
    totalImageBytes += decoded.bytes.byteLength;
    const idx = images.length + 1;
    const sec = activeSection();
    const ext = extOfMime(decoded.mimeType);
    const imgFileName = refName ? `${refName}.${ext}` : `visual_${idx}.${ext}`;
    images.push({
      index: idx,
      fileName: imgFileName,
      mimeType: decoded.mimeType,
      bytes: decoded.bytes,
      sectionHeading: sec.heading,
      surroundingText: lastNonEmptyText.slice(0, 400),
      ...(altText ? { altText } : {}),
    });
    sec.imageIndices.push(idx);
    sec.promptLines.push(
      `[Embedded Visual #${idx} (${imgFileName}) in section "${sec.heading}"${altText ? ` — ${altText}` : ''}]`,
    );
  };

  let inFence = false;
  for (let i = 0; i < bodyLines.length; i++) {
    if (refDefLineIndices.has(i)) continue;
    const rawLine = bodyLines[i];
    const trimmed = rawLine.trim();

    // Fenced code blocks pass straight through without heading/table splitting
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      const sec = activeSection();
      sec.mdLines.push(rawLine);
      sec.promptLines.push(rawLine);
      continue;
    }
    if (inFence) {
      const sec = activeSection();
      sec.mdLines.push(rawLine);
      sec.promptLines.push(rawLine);
      continue;
    }

    // Blank line
    if (!trimmed) {
      if (!inCitations && currentSection && currentSection.mdLines.length > 0) {
        if (currentSection.mdLines[currentSection.mdLines.length - 1] !== '') {
          currentSection.mdLines.push('');
          currentSection.promptLines.push('');
        }
      }
      continue;
    }

    // Headings (# .. ######)
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = stripInlineMarkdown(headingMatch[2]);
      if (!text) continue;

      if (CITATION_HEADING_RE.test(normalizeAsciiHeading(text))) {
        inCitations = true;
        continue;
      }

      if (inCitations) {
        if (level <= sectionHeadingMaxLevel) {
          inCitations = false;
        } else {
          continue;
        }
      }

      // First H1 becomes document title when document uses H2s for sections
      if (!docTitle && level === 1 && (h1Count === 1 || h2Count > 0)) {
        docTitle = text;
        currentSection = ensureSection('Executive Overview', 2);
        lastNonEmptyText = text;
        continue;
      }

      if (level <= sectionHeadingMaxLevel) {
        currentSection = ensureSection(text, level);
        lastNonEmptyText = text;
        continue;
      }

      // Subheading inside current section
      const sec = activeSection();
      const subHashes = level === 3 ? '##' : '###';
      sec.mdLines.push(`${subHashes} ${text}`);
      sec.promptLines.push(`${subHashes} ${text}`);
      lastNonEmptyText = text;
      continue;
    }

    // Standalone bold Works Cited marker (e.g. `**Works cited**`)
    const boldHeading = /^\*\*([^*]{3,40})\*\*$/.exec(trimmed);
    if (boldHeading && CITATION_HEADING_RE.test(normalizeAsciiHeading(boldHeading[1]))) {
      inCitations = true;
      continue;
    }

    // Citations mode
    if (inCitations) {
      const linkMatch = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/i.exec(trimmed);
      const bareUrlMatch = /https?:\/\/[^\s)>\]]+/i.exec(trimmed);
      const candidateUrl = linkMatch?.[2] ?? bareUrlMatch?.[0];
      const safeUrl = isSafeHttpUrl(candidateUrl) ? candidateUrl : undefined;
      const plain = stripInlineMarkdown(trimmed).replace(/^[-*•\d.)\s]+/, '').trim();
      if (!plain || plain.toLowerCase() === 'unknown_url') continue;
      const cleanLabel = (linkMatch?.[1] ? stripInlineMarkdown(linkMatch[1]) : plain)
        .replace(/,?\s*https?:\/\/[^\s]+/gi, '')
        .trim();
      citations.push({
        index: citations.length + 1,
        text: cleanLabel || safeUrl || plain,
        ...(safeUrl ? { url: safeUrl } : {}),
      });
      continue;
    }

    // Reference-style embedded image: `![alt][image1]`
    const refImgMatch = /^!\[([^\]]*)\]\[([^\]]+)\]\s*$/.exec(trimmed);
    if (refImgMatch) {
      const alt = refImgMatch[1].trim() || undefined;
      const refKey = refImgMatch[2].trim().toLowerCase();
      const decoded = imageRefDefs.get(refKey);
      if (decoded) {
        registerImage(decoded, alt, refKey);
      }
      continue;
    }

    // Inline base64 image: `![alt](data:image/png;base64,...)`
    const inlineImgMatch = /^!\[([^\]]*)\]\((data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+)\)\s*$/i.exec(trimmed);
    if (inlineImgMatch) {
      const alt = inlineImgMatch[1].trim() || undefined;
      const decoded = parseDataUri(inlineImgMatch[2]);
      if (decoded) {
        registerImage(decoded, alt);
      }
      continue;
    }

    // Markdown pipe table: header line + separator line + body rows
    if (looksLikeTableRow(rawLine) && i + 1 < bodyLines.length && isTableSeparatorLine(bodyLines[i + 1])) {
      const rawHeader = splitPipeRow(rawLine);
      const width = rawHeader.length;
      const columns = rawHeader.map((c, idx) => stripInlineMarkdown(c) || `Column ${idx + 1}`);
      const tableMdLines = [cleanMarkdownLine(rawLine), bodyLines[i + 1]];
      const rows: string[][] = [];
      let j = i + 2;
      for (; j < bodyLines.length; j++) {
        if (refDefLineIndices.has(j)) break;
        const rowLine = bodyLines[j];
        if (!rowLine.trim() || !looksLikeTableRow(rowLine)) break;
        tableMdLines.push(cleanMarkdownLine(rowLine));
        const cells = splitPipeRow(rowLine);
        rows.push(Array.from({ length: width }, (_, idx) => stripInlineMarkdown(cells[idx] ?? '')));
      }
      i = j - 1;

      const sec = activeSection();
      if (columns.length > 0 && rows.length > 0) {
        const tblIdx = tables.length + 1;
        tables.push({
          index: tblIdx,
          sectionHeading: sec.heading,
          ...(lastNonEmptyText && lastNonEmptyText.length <= 160 ? { caption: lastNonEmptyText } : {}),
          columns,
          rows,
        });
        sec.tableIndices.push(tblIdx);
      }
      const tableMd = tableMdLines.join('\n');
      sec.mdLines.push(tableMd);
      sec.promptLines.push(tableMd);
      continue;
    }

    // Strip any inline base64 data URI embedded mid-line so Docs stays clean
    let cleaned = cleanMarkdownLine(rawLine);
    cleaned = cleaned.replace(/!\[([^\]]*)\]\((data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+)\)/gi, (_full, alt: string, uri: string) => {
      const decoded = parseDataUri(uri);
      if (decoded) registerImage(decoded, alt.trim() || undefined);
      return '';
    });
    cleaned = cleaned.replace(/!\[([^\]]*)\]\[([^\]]+)\]/g, (full, alt: string, refKey: string) => {
      const decoded = imageRefDefs.get(refKey.trim().toLowerCase());
      if (!decoded) return full;
      registerImage(decoded, alt.trim() || undefined, refKey.trim().toLowerCase());
      return '';
    });

    if (!cleaned.trim()) continue;

    // Optional italic subtitle directly under H1 title before first prose paragraph
    if (
      !docSubtitle &&
      workingSections.length === 1 &&
      workingSections[0].heading === 'Executive Overview' &&
      workingSections[0].mdLines.length === 0 &&
      /^_[^_]{6,200}_$/.test(cleaned.trim())
    ) {
      docSubtitle = stripInlineMarkdown(cleaned.trim().slice(1, -1));
      continue;
    }

    const sec = activeSection();
    sec.mdLines.push(cleaned);
    sec.promptLines.push(cleaned);
    const plain = stripInlineMarkdown(cleaned);
    if (plain) lastNonEmptyText = plain;
  }

  const sections: ParsedResearchSection[] = workingSections
    .map((s) => ({
      heading: s.heading,
      level: s.level,
      markdown: s.mdLines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
      promptMarkdown: s.promptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
      tableIndices: s.tableIndices,
      imageIndices: s.imageIndices,
    }))
    .filter((s) => s.markdown.length > 0 || s.promptMarkdown.length > 0);

  const title = docTitle || titleFromFileName(fileName);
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
