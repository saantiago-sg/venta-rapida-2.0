// Lectura del archivo subido (.xlsx o .csv) a una grilla de celdas planas, sin interpretar
// todavia que es cada columna -- eso pasa en product-import-mapping.ts.

export type ImportCell = string | number | boolean | Date | null;

export interface ImportSheet {
  name: string;
  // rows[i][j] = fila i+1, columna j+1 del archivo. Las filas pueden tener largos distintos.
  rows: ImportCell[][];
}

export const MAX_IMPORT_ROWS = 5000;
// Margen para titulos/encabezados por encima de los datos.
const MAX_SHEET_ROWS = MAX_IMPORT_ROWS + 20;

const TOO_MANY_ROWS_MESSAGE = `El archivo tiene más de ${MAX_IMPORT_ROWS} filas. Dividilo en partes de hasta ${MAX_IMPORT_ROWS} productos.`;

export async function readImportFile(file: File): Promise<ImportSheet[]> {
  const extension = file.name.split('.').pop()?.toLowerCase();
  if (extension === 'xls') {
    throw new Error('Los archivos .xls (Excel viejo) no se pueden leer. Abrilo en Excel y guardalo como .xlsx.');
  }
  if (extension === 'csv') return [await readCsv(file)];
  if (extension === 'xlsx') return readXlsx(file);
  throw new Error('Formato no soportado. Subí un archivo .xlsx o .csv.');
}

// ---------- xlsx ----------

// exceljs entrega cada celda como un valor "rico": formulas ({ formula, result }), texto con
// formato ({ richText: [...] }), links ({ text, hyperlink }), errores ({ error }). Se aplana
// todo a un valor simple -- de una formula se usa su resultado ya calculado.
function normalizeExcelValue(value: unknown): ImportCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    return text === '' ? null : text;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || value instanceof Date) return value;

  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ('formula' in obj || 'sharedFormula' in obj) return normalizeExcelValue(obj['result']);
    if (Array.isArray(obj['richText'])) {
      return normalizeExcelValue((obj['richText'] as { text?: string }[]).map((part) => part.text ?? '').join(''));
    }
    if ('hyperlink' in obj) return normalizeExcelValue(obj['text']);
    if ('error' in obj) return null;
  }
  return null;
}

async function readXlsx(file: File): Promise<ImportSheet[]> {
  // exceljs se importa via su build de browser (UMD), que esbuild solo expone como default
  // export -- destructurar { Workbook } de la promesa del import da undefined y "new Workbook()"
  // explota en runtime con "X is not a constructor" (el chequeo de tipos no lo detecta porque
  // los .d.ts de exceljs listan Workbook como named export).
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await file.arrayBuffer());

  const sheets: ImportSheet[] = [];
  for (const sheet of workbook.worksheets) {
    if (sheet.actualRowCount > MAX_SHEET_ROWS) throw new Error(TOO_MANY_ROWS_MESSAGE);

    const rows: ImportCell[][] = [];
    sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const values = row.values as unknown[]; // indice 0 vacio, las columnas arrancan en 1
      const cells: ImportCell[] = [];
      for (let col = 1; col < values.length; col++) cells.push(normalizeExcelValue(values[col]));
      rows[rowNumber - 1] = cells;
    });
    // eachRow saltea filas que nunca existieron en el archivo -- quedan como huecos.
    for (let i = 0; i < rows.length; i++) rows[i] ??= [];

    sheets.push({ name: sheet.name, rows });
  }

  if (sheets.length === 0) throw new Error('El archivo no tiene ninguna hoja.');
  return sheets;
}

// ---------- csv ----------

// Excel en español exporta CSV en windows-1252, no UTF-8 -- leido como UTF-8 las tildes salen
// rotas. Se intenta UTF-8 estricto y, si hay bytes invalidos, se cae a windows-1252.
function decodeText(buffer: ArrayBuffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    text = new TextDecoder('windows-1252').decode(buffer);
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // BOM
}

// El separador es el que mas aparece (fuera de comillas) en la primera linea con contenido.
// Excel en español usa ";" porque la coma es el separador decimal.
function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  let best = ',';
  let bestCount = -1;
  for (const candidate of [';', ',', '\t']) {
    let count = 0;
    let inQuotes = false;
    for (const char of firstLine) {
      if (char === '"') inQuotes = !inQuotes;
      else if (char === candidate && !inQuotes) count++;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

// Parser CSV estandar (RFC 4180): campos entre comillas pueden tener separadores, saltos de
// linea y comillas escapadas como "".
function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function readCsv(file: File): Promise<ImportSheet> {
  const text = decodeText(await file.arrayBuffer());
  const parsed = parseCsv(text, detectDelimiter(text));
  if (parsed.length > MAX_SHEET_ROWS) throw new Error(TOO_MANY_ROWS_MESSAGE);

  // En CSV todo es texto -- se deja asi y la conversion a numero la hace el mapeo, igual que
  // con una celda de texto de Excel.
  const rows = parsed.map((cells) =>
    cells.map((cell) => {
      const trimmed = cell.trim();
      return trimmed === '' ? null : trimmed;
    })
  );
  return { name: 'CSV', rows };
}
