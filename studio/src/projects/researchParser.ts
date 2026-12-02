/**
 * Unified research document parser:
 *   - Markdown (`.md`, `.markdown`, `.txt`, or pasted Markdown text) — primary format
 *     (including Google Docs "Download as Markdown" exports with embedded base64 figures)
 *   - Google Docs / Word (`.docx`) — also supported seamlessly
 */
import { parseDocx } from './docxParser';
import { parseMarkdownResearch, type ParsedResearchDocument } from './markdownParser';

export type { ParsedResearchDocument };

export const SUPPORTED_RESEARCH_EXTENSIONS = ['.md', '.markdown', '.txt', '.docx'] as const;

export function isSupportedResearchFileName(name: string): boolean {
  return /\.(md|markdown|txt|docx)$/i.test(name.trim());
}

export async function parseResearchFile(
  input: string | Uint8Array | ArrayBuffer,
  fileName = 'research.md',
): Promise<ParsedResearchDocument> {
  if (typeof input === 'string') {
    const parsed = parseMarkdownResearch(input, fileName);
    if (parsed.sections.length === 0 && parsed.tables.length === 0) {
      throw new Error('This Markdown document does not contain any readable sections or tables.');
    }
    return parsed;
  }

  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const isZipHeader = bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (/\.docx$/i.test(fileName) || isZipHeader) {
    return parseDocx(bytes, fileName);
  }

  const text = new TextDecoder('utf-8').decode(bytes);
  const parsed = parseMarkdownResearch(text, fileName);
  if (parsed.sections.length === 0 && parsed.tables.length === 0) {
    throw new Error('This Markdown file does not contain any readable sections or tables.');
  }
  return parsed;
}
