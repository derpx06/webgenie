import { describe, expect, it } from 'vitest';
import { zipSync, zlibSync } from 'fflate';
import { columnOf, parseDelimited, parseDocx, parseFile, parseXlsx } from '../parse';
import { ENCRYPTED_PDF } from './encrypted-pdf';

const bytesOf = (text: string) => new TextEncoder().encode(text);
const latin1Bytes = (text: string) => Uint8Array.from([...text].map(char => char.charCodeAt(0)));

/** A PDF as a real one is built: a page tree, a standard font, and content streams in the zlib wrapping PDF asks for. */
function makePdf(pages: string[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const add = (...items: (string | Uint8Array)[]) => parts.push(...items.map(item => (typeof item === 'string' ? latin1Bytes(item) : item)));
  add('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  add(`2 0 obj\n<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] >>\nendobj\n`);
  add('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');
  pages.forEach((content, i) => {
    const packed = zlibSync(latin1Bytes(content));
    add(`${4 + 2 * i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>\nendobj\n`);
    add(`${5 + 2 * i} 0 obj\n<< /Length ${packed.length} /Filter /FlateDecode >>\nstream\n`, packed, '\nendstream\nendobj\n');
  });
  add('trailer\n<< /Root 1 0 R >>\n%%EOF');
  return Uint8Array.from(parts.flatMap(part => [...part]));
}

/** A minimal xlsx: the parts the parser reads and nothing else. */
function makeXlsx(): Uint8Array {
  return zipSync({
    'xl/workbook.xml': bytesOf('<workbook><sheets><sheet name="Q3 &amp; Q4" sheetId="1"/></sheets></workbook>'),
    'xl/sharedStrings.xml': bytesOf('<sst><si><t>Region</t></si><si><t>Revenue</t></si><si><t>North, inc.</t></si></sst>'),
    'xl/worksheets/sheet1.xml': bytesOf(
      '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
        // C skips B on purpose: an empty cell must not shift the column.
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>1200.5</v></c></row>' +
        '<row r="3"><c r="A3" t="inlineStr"><is><t>South</t></is></c><c r="B3"><v>900</v></c></row>' +
        '</sheetData></worksheet>',
    ),
  });
}

function makeDocx(): Uint8Array {
  return zipSync({
    'word/document.xml': bytesOf(
      '<w:document><w:body>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Invoice 42</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>Due </w:t></w:r><w:r><w:t>2026-01-31</w:t></w:r></w:p>' +
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Price</w:t></w:r></w:p></w:tc></w:tr>' +
        '<w:tr><w:tc><w:p><w:r><w:t>Desk</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>&#163;240</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
        '</w:body></w:document>',
    ),
  });
}

describe('csv', () => {
  it('honours quoted fields, so a comma inside one does not shift the columns', () => {
    const rows = parseDelimited('name,city,total\n"Ada, L.","Bath, UK",12\n"He said ""hi""",Rome,3\n');
    expect(rows).toEqual([
      ['name', 'city', 'total'],
      ['Ada, L.', 'Bath, UK', '12'],
      ['He said "hi"', 'Rome', '3'],
    ]);
  });

  it('picks the separator the file actually uses', () => {
    expect(parseDelimited('a\tb\tc\n1\t2\t3')).toEqual([['a', 'b', 'c'], ['1', '2', '3']]);
    expect(parseDelimited('a;b\n1;2')).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('reads a .csv file into rows the model can read', async () => {
    const parsed = await parseFile('sales.csv', bytesOf('region,total\nNorth,12\nSouth,9\n'));
    expect(parsed.text).toBe('region | total\nNorth | 12\nSouth | 9');
    expect(parsed.note).toContain('3 row(s)');
  });
});

describe('xlsx', () => {
  it('resolves shared and inline strings and keeps empty cells in their column', () => {
    const { sheets } = parseXlsx(makeXlsx());
    expect(sheets).toHaveLength(1);
    expect(sheets[0].name).toBe('Q3 & Q4');
    expect(sheets[0].rows).toEqual([
      ['Region', 'Revenue'],
      ['North, inc.', '', '1200.5'],
      ['South', '900'],
    ]);
  });

  it('names the sheet and counts the rows when read as a file', async () => {
    const parsed = await parseFile('report.xlsx', makeXlsx());
    expect(parsed.text).toContain('[sheet Q3 & Q4] 3 row(s)');
    expect(parsed.text).toContain('North, inc. |  | 1200.5');
    expect(parsed.note).toContain('1 sheet(s), 3 row(s)');
  });

  it('turns A1 notation into a column number', () => {
    expect([columnOf('A1'), columnOf('B2'), columnOf('Z9'), columnOf('AA1'), columnOf('AB100')]).toEqual([0, 1, 25, 26, 27]);
  });
});

describe('docx', () => {
  it('keeps headings, joins a paragraph split across runs, and renders tables as rows', () => {
    expect(parseDocx(makeDocx())).toBe('# Invoice 42\nDue 2026-01-31\nItem | Price\nDesk | £240');
  });
});

describe('pdf', () => {
  it('reads each page and marks it, so a value can cite the page it came from', async () => {
    const parsed = await parseFile('report.pdf', makePdf([
      'BT /F1 12 Tf 50 700 Td (Quarterly report) Tj 0 -20 Td (Revenue: 1,200 caf\\351 \\(open\\)) Tj ET',
      'q 1 0 0 1 0 0 cm Q',
      'BT /F1 12 Tf 50 700 Td (Appendix A) Tj ET',
    ]));
    // A page without text keeps its number: the next one is still page 3.
    expect(parsed.text).toBe('[page 1]\nQuarterly report\nRevenue: 1,200 café (open)\n\n[page 3]\nAppendix A');
    expect(parsed.note).toContain('3 page(s)');
  });

  it('reads a file encrypted without a password, as banks publish them', async () => {
    const bytes = Uint8Array.from(atob(ENCRYPTED_PDF), char => char.charCodeAt(0));
    expect((await parseFile('fees.pdf', bytes)).text).toContain('Foreign transaction fee: 3.5%');
    // The caller keeps the bytes for a second read.
    expect((await parseFile('fees.pdf', bytes)).text).toContain('3.5%');
  });

  it('stops at the limit but searches the whole file when asked to', async () => {
    const long = makePdf(Array.from({ length: 5 }, (_, i) => `BT /F1 12 Tf 50 700 Td (Page number ${i + 1} of the terms) Tj ET`));
    const cut = await parseFile('terms.pdf', long, 40);
    expect(cut.note).toContain('5 page(s), the first 2 read');
    expect((await parseFile('terms.pdf', long, Infinity)).text).toContain('Page number 5');
  });

  it('says so rather than inventing text when nothing is readable', async () => {
    const parsed = await parseFile('scan.pdf', makePdf(['q 1 0 0 1 0 0 cm Q']));
    expect(parsed.text).toBe('');
    expect(parsed.note).toContain('No text could be read');
  });
});
