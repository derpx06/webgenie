/**
 * Text out of a PDF, one entry per page, so a reported value can cite the page it came from. pdf.js does the reading
 * (unpdf is its build for workers): fonts, encodings, object streams and files encrypted without a password, which is
 * how banks publish theirs. The hand-written reader before it found 0% of the words of twelve ordinary PDFs.
 *
 * It runs inside the extension. ponytail: no OCR, so a scan has no text here.
 */
import { getDocumentProxy } from 'unpdf';

export interface PdfText {
  /** The text of each page read, in order; empty for a page without any. */
  pages: string[];
  /** Pages in the document, which is more than were read when `maxChars` ran out. */
  total: number;
}

/** A thousand-page file takes seconds; past this the pages read so far are the answer, and the caller says how many. */
const READ_MS = 20_000;

export async function pdfText(bytes: Uint8Array, maxChars = Infinity): Promise<PdfText> {
  // pdf.js takes ownership of what it is given, and the caller keeps the file for a second read.
  const document = await getDocumentProxy(bytes.slice(), { verbosity: 0 });
  const deadline = Date.now() + READ_MS;
  try {
    const pages: string[] = [];
    for (let number = 1, chars = 0; number <= document.numPages && chars < maxChars && Date.now() < deadline; number++) {
      // One damaged page does not cost the others.
      const page = await document.getPage(number).catch(() => null);
      const content = await page?.getTextContent().catch(() => null);
      const text = (content?.items ?? [])
        .map(item => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
        .join('')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      page?.cleanup();
      pages.push(text);
      chars += text.length;
    }
    return { pages, total: document.numPages };
  } finally {
    await document.loadingTask.destroy();
  }
}
