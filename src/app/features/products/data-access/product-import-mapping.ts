// Paso "Asignar columnas" del import: detecta que columna del archivo corresponde a que campo
// de VentaRapida (por sinonimos en el encabezado, sin IA) y convierte la grilla en filas crudas
// segun la asignacion que confirme el usuario. Todo puro, sin acceso a la base ni a la UI.

import type { ImportCell, ImportSheet } from './product-import-reader';
import type { ProductImportRawRow } from './product-import';

export type ImportField = 'name' | 'barcode' | 'category' | 'price' | 'cost' | 'saleType' | 'tax' | 'stock' | 'trackStock';

export const IMPORT_FIELD_LABELS: Record<ImportField, string> = {
  name: 'Nombre',
  barcode: 'Código de barras',
  category: 'Categoría',
  price: 'Precio',
  cost: 'Costo',
  saleType: 'Tipo de venta',
  tax: 'Impuesto',
  stock: 'Stock',
  trackStock: 'Controla stock'
};

export const REQUIRED_IMPORT_FIELDS: ImportField[] = ['name', 'price'];

// columna (indice 0-based) -> campo asignado; null = "Ignorar".
export type ColumnMapping = Record<number, ImportField | null>;

export interface ImportColumn {
  index: number;
  letter: string;
  header: string | null;
  samples: string[];
}

export interface MappingProposal {
  mapping: ColumnMapping;
  autoDetected: Set<number>;
  warnings: string[];
}

// El orden importa: gana la primera regla que matchea, asi "precio costo" cae en Costo (antes
// que Precio) y "tipo de venta" en Tipo de venta (antes que Categoria por "tipo" o Precio por
// "venta"). Los sinonimos se comparan contra el encabezado normalizado, como palabras completas.
const FIELD_RULES: [ImportField, string[]][] = [
  ['trackStock', ['controla stock', 'trackea stock', 'control stock', 'control de stock']],
  ['cost', ['costo', 'compra', 'neto']],
  ['barcode', ['codigo de barras', 'codigo barras', 'cod barras', 'cod barra', 'ean', 'barcode', 'codigo', 'cod', 'sku']],
  ['saleType', ['tipo de venta', 'tipo venta', 'unidad de medida', 'unidad medida', 'um', 'u m', 'venta por', 'se vende']],
  ['tax', ['iva', 'impuesto', 'alicuota']],
  ['stock', ['stock', 'cantidad', 'existencia', 'existencias', 'cant', 'inventario']],
  ['category', ['categoria', 'rubro', 'familia', 'seccion', 'tipo', 'grupo']],
  ['price', ['precio', 'pvp', 'venta', 'p lista', 'lista', 'importe']],
  ['name', ['nombre', 'descripcion', 'producto', 'articulo', 'detalle', 'item']]
];

// Columnas que el export marca como informativas: nunca se auto-asignan al reimportar.
const IGNORED_HEADER_MARKER = ' no se importa ';

const HEADER_SEARCH_ROWS = 15;
const TOTAL_ROW_NAMES = new Set(['total', 'totales', 'subtotal', 'total general']);

// "Código de barras" -> "codigo de barras", "P. Lista" -> "p lista", "c/u" -> "c u".
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function columnLetter(index: number): string {
  let letter = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

export function matchHeaderField(header: string): ImportField | null {
  const padded = ` ${normalizeText(header)} `;
  if (padded.trim() === '' || padded.includes(IGNORED_HEADER_MARKER)) return null;
  for (const [field, synonyms] of FIELD_RULES) {
    if (synonyms.some((synonym) => padded.includes(` ${synonym} `))) return field;
  }
  return null;
}

// ---------- valores de celda ----------

export function cellToText(cell: ImportCell): string | null {
  if (cell === null) return null;
  if (typeof cell === 'boolean') return cell ? 'Sí' : 'No';
  if (cell instanceof Date) return cell.toLocaleDateString('es-AR');
  const text = String(cell).trim();
  return text === '' ? null : text;
}

export interface ParsedNumber {
  value: number | null;
  // La celda tenia algo pero no se pudo interpretar como numero ("consultar", "-", una fecha).
  invalid: boolean;
}

// Celda numerica de Excel: se usa tal cual. Celda de texto: se sacan "$", "ARS" y espacios, y
// se decide el separador decimal:
//  - con punto y coma, el que aparece ultimo es el decimal ("1.200,50" y "1,200.50");
//  - solo coma: es el decimal ("1200,5"), salvo varias comas, que son miles ("1,200,000");
//  - solo punto: con forma de miles ("1.200", "1.200.000") son miles; si no, decimal ("1.5").
export function parseNumberCell(cell: ImportCell): ParsedNumber {
  if (cell === null) return { value: null, invalid: false };
  if (typeof cell === 'number') return { value: cell, invalid: false };
  if (typeof cell !== 'string') return { value: null, invalid: true };

  let text = cell.replace(/ars/gi, '').replace(/[$\s ]/g, '');
  if (text === '') return { value: null, invalid: false };

  const lastDot = text.lastIndexOf('.');
  const lastComma = text.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    text = lastComma > lastDot ? text.replace(/\./g, '').replace(',', '.') : text.replace(/,/g, '');
  } else if (lastComma >= 0) {
    text = /^-?\d{1,3}(,\d{3}){2,}$/.test(text) ? text.replace(/,/g, '') : text.replace(',', '.');
  } else if (lastDot >= 0 && /^-?\d{1,3}(\.\d{3})+$/.test(text)) {
    text = text.replace(/\./g, '');
  }

  if (!/^-?\d+(\.\d+)?$/.test(text)) return { value: null, invalid: true };
  return { value: Number(text), invalid: false };
}

export interface ParsedBarcode {
  value: string | null;
  error: string | null;
}

export function parseBarcodeCell(cell: ImportCell): ParsedBarcode {
  if (cell === null) return { value: null, error: null };
  // Un EAN-13 entra de sobra en un double sin perder digitos; String() no usa notacion
  // cientifica por debajo de 1e21.
  if (typeof cell === 'number') {
    return Number.isInteger(cell) && cell >= 0
      ? { value: String(cell), error: null }
      : { value: null, error: `Código de barras no reconocido: "${cell}"` };
  }
  const text = cellToText(cell);
  if (text === null) return { value: null, error: null };
  // "7,79E+12": Excel mostraba el numero en notacion cientifica y se exporto asi (tipico de
  // CSV) -- los digitos reales ya se perdieron, no hay forma de recuperarlos.
  if (/^\d+([.,]\d+)?e\+?\d+$/i.test(text)) {
    return {
      value: null,
      error: 'Excel recortó el código de barras (aparece como "E+"): poné esa columna en formato Texto y volvé a cargar el archivo'
    };
  }
  return { value: text, error: null };
}

// ---------- deteccion ----------

function nonEmptyCount(row: ImportCell[] | undefined): number {
  return row ? row.filter((cell) => cell !== null).length : 0;
}

export function pickDefaultSheet(sheets: ImportSheet[]): number {
  let best = 0;
  let bestCount = -1;
  sheets.forEach((sheet, index) => {
    const count = sheet.rows.filter((row) => nonEmptyCount(row) > 0).length;
    if (count > bestCount) {
      best = index;
      bestCount = count;
    }
  });
  return best;
}

// Primera fila (de las primeras 15) donde al menos 2 celdas parecen encabezados conocidos.
// Si ninguna, la primera fila con contenido -- cubre archivos con titulos arriba ("Lista de
// precios Octubre") sin que el usuario tenga que tocar nada.
export function detectHeaderRow(rows: ImportCell[][]): number {
  const limit = Math.min(rows.length, HEADER_SEARCH_ROWS);
  for (let i = 0; i < limit; i++) {
    const fields = new Set<ImportField>();
    for (const cell of rows[i] ?? []) {
      if (typeof cell !== 'string') continue;
      const field = matchHeaderField(cell);
      if (field) fields.add(field);
    }
    if (fields.size >= 2) return i;
  }
  const firstWithContent = rows.findIndex((row) => nonEmptyCount(row) > 0);
  return firstWithContent === -1 ? 0 : firstWithContent;
}

// Columnas con algo en el encabezado o en los datos -- las totalmente vacias no se muestran.
export function listColumns(rows: ImportCell[][], headerRow: number): ImportColumn[] {
  const width = rows.slice(headerRow).reduce((max, row) => Math.max(max, row?.length ?? 0), 0);
  const columns: ImportColumn[] = [];

  for (let col = 0; col < width; col++) {
    const header = cellToText(rows[headerRow]?.[col] ?? null);
    const samples: string[] = [];
    let hasData = false;
    for (let r = headerRow + 1; r < rows.length; r++) {
      const text = cellToText(rows[r]?.[col] ?? null);
      if (text === null) continue;
      hasData = true;
      if (!samples.includes(text)) samples.push(text);
      if (samples.length === 3) break;
    }
    if (header !== null || hasData) columns.push({ index: col, letter: columnLetter(col), header, samples });
  }
  return columns;
}

function looksLikeBarcodeColumn(rows: ImportCell[][], headerRow: number, col: number): boolean {
  let total = 0;
  let matches = 0;
  for (let r = headerRow + 1; r < rows.length && total < 200; r++) {
    const cell = rows[r]?.[col] ?? null;
    if (cell === null) continue;
    total++;
    const { value } = parseBarcodeCell(cell);
    if (value !== null && /^\d{8,14}$/.test(value)) matches++;
  }
  return total >= 5 && matches / total > 0.8;
}

export function proposeMapping(rows: ImportCell[][], headerRow: number, columns: ImportColumn[]): MappingProposal {
  const mapping: ColumnMapping = {};
  const autoDetected = new Set<number>();
  const candidates = new Map<ImportField, ImportColumn[]>();

  for (const column of columns) {
    mapping[column.index] = null;
    const field = column.header ? matchHeaderField(column.header) : null;
    if (field) candidates.set(field, [...(candidates.get(field) ?? []), column]);
  }

  const warnings: string[] = [];
  for (const [field, matched] of candidates) {
    mapping[matched[0].index] = field;
    autoDetected.add(matched[0].index);
    if (matched.length > 1) {
      warnings.push(
        `Hay ${matched.length} columnas que parecen "${IMPORT_FIELD_LABELS[field]}" ` +
          `(${matched.map((c) => c.letter).join(', ')}): se usó la ${matched[0].letter}. Revisá que sea la correcta.`
      );
    }
  }

  // Unico respaldo por contenido: el codigo de barras es lo unico que se reconoce sin dudas
  // por como se ve el dato. Mas heuristicas = mas errores dificiles de explicar.
  if (!candidates.has('barcode')) {
    const column = columns.find((c) => mapping[c.index] === null && looksLikeBarcodeColumn(rows, headerRow, c.index));
    if (column) {
      mapping[column.index] = 'barcode';
      autoDetected.add(column.index);
    }
  }

  return { mapping, autoDetected, warnings };
}

// Asigna un campo a una columna; si ese campo ya estaba en otra, la otra pasa a "Ignorar".
export function assignField(mapping: ColumnMapping, columnIndex: number, field: ImportField | null): ColumnMapping {
  const next: ColumnMapping = { ...mapping };
  if (field) {
    for (const key of Object.keys(next)) {
      if (next[Number(key)] === field) next[Number(key)] = null;
    }
  }
  next[columnIndex] = field;
  return next;
}

export function missingRequiredFields(mapping: ColumnMapping): ImportField[] {
  const assigned = new Set(Object.values(mapping));
  return REQUIRED_IMPORT_FIELDS.filter((field) => !assigned.has(field));
}

function columnOf(mapping: ColumnMapping, field: ImportField): number | null {
  for (const [key, value] of Object.entries(mapping)) {
    if (value === field) return Number(key);
  }
  return null;
}

// Fila de titulo: una sola celda con texto y nada en la columna de precio -- tipico de listas
// de distribuidoras, donde "BEBIDAS" encabeza los productos de abajo.
function titleRowText(row: ImportCell[] | undefined, priceCol: number | null): string | null {
  if (!row || nonEmptyCount(row) !== 1) return null;
  if (priceCol !== null && row[priceCol] !== null && row[priceCol] !== undefined) return null;
  const cell = row.find((c) => c !== null);
  return typeof cell === 'string' ? cell.trim() : null;
}

export function countTitleRows(rows: ImportCell[][], headerRow: number, mapping: ColumnMapping): number {
  const priceCol = columnOf(mapping, 'price');
  let count = 0;
  for (let r = headerRow + 1; r < rows.length; r++) {
    if (titleRowText(rows[r], priceCol) !== null) count++;
  }
  return count;
}

export interface BuildRawRowsResult {
  rows: ProductImportRawRow[];
  // Filas de titulo o de totales que se saltearon a proposito (las vacias no cuentan).
  ignoredCount: number;
}

export function buildRawRows(
  rows: ImportCell[][],
  headerRow: number,
  mapping: ColumnMapping,
  options: { useTitleRowsAsCategory: boolean }
): BuildRawRowsResult {
  const col = (field: ImportField) => columnOf(mapping, field);
  const nameCol = col('name');
  const barcodeCol = col('barcode');
  const categoryCol = col('category');
  const priceCol = col('price');
  const costCol = col('cost');
  const saleTypeCol = col('saleType');
  const taxCol = col('tax');
  const stockCol = col('stock');
  const trackStockCol = col('trackStock');

  const cellAt = (row: ImportCell[], index: number | null): ImportCell => (index === null ? null : (row[index] ?? null));

  const result: ProductImportRawRow[] = [];
  let ignoredCount = 0;
  let currentTitle: string | null = null;

  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    if (nonEmptyCount(row) === 0) continue;

    const title = titleRowText(row, priceCol);
    if (title !== null) {
      ignoredCount++;
      if (options.useTitleRowsAsCategory) currentTitle = title;
      continue;
    }

    const name = cellToText(cellAt(row, nameCol));
    if (name && TOTAL_ROW_NAMES.has(normalizeText(name))) {
      ignoredCount++;
      continue;
    }

    const barcode = parseBarcodeCell(cellAt(row, barcodeCol));
    const price = parseNumberCell(cellAt(row, priceCol));
    // Sin nombre, codigo ni precio no es un producto (notas sueltas en otra columna, etc.).
    if (!name && barcode.value === null && !barcode.error && price.value === null && !price.invalid) continue;

    const cost = parseNumberCell(cellAt(row, costCol));
    const stock = parseNumberCell(cellAt(row, stockCol));

    const cellErrors: ProductImportRawRow['cellErrors'] = {};
    const rawText = (index: number | null) => cellToText(cellAt(row, index)) ?? '';
    if (price.invalid) cellErrors.price = `Precio no reconocido: "${rawText(priceCol)}"`;
    if (cost.invalid) cellErrors.cost = `Costo no reconocido: "${rawText(costCol)}"`;
    if (stock.invalid) cellErrors.stock = `Stock no reconocido: "${rawText(stockCol)}"`;
    if (barcode.error) cellErrors.barcode = barcode.error;

    result.push({
      rowNumber: r + 1,
      name: name ?? '',
      barcode: barcode.value,
      categoryName: cellToText(cellAt(row, categoryCol)) ?? (options.useTitleRowsAsCategory ? currentTitle : null),
      price: price.value,
      cost: cost.value,
      saleTypeRaw: cellToText(cellAt(row, saleTypeCol)),
      taxName: cellToText(cellAt(row, taxCol)),
      initialStock: stock.value,
      trackStockRaw: cellToText(cellAt(row, trackStockCol)),
      // Quien carga una cantidad es porque quiere controlarla. Por fila y no por columna: la
      // plantilla siempre trae "Stock inicial", aunque quede vacia.
      trackStockDefault: stock.value !== null,
      cellErrors
    });
  }

  return { rows: result, ignoredCount };
}
