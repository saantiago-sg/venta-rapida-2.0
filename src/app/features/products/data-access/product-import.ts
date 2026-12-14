import { Category, Product, SaleType } from './models';
import { normalizeText, parseNumberCell } from './product-import-mapping';

// Plantilla opcional para descargar. El import ya no depende de este orden: los encabezados
// se reconocen por sinonimos (ver product-import-mapping.ts), asi que la plantilla se
// auto-asigna completa.
const TEMPLATE_HEADERS = [
  'Nombre',
  'Código de barras',
  'Categoría',
  'Precio',
  'Costo',
  'Tipo de venta (Unidad/Peso)',
  'Impuesto',
  'Stock inicial',
  'Trackea stock (Sí/No)'
];

const TEMPLATE_EXAMPLE_ROW = [
  'Coca-Cola 1.5L',
  '7790895000782',
  'Bebidas',
  1200,
  700,
  'Unidad',
  '',
  10,
  'Sí'
];

export interface ProductImportRawRow {
  rowNumber: number;
  name: string;
  barcode: string | null;
  categoryName: string | null;
  price: number | null;
  cost: number | null;
  saleTypeRaw: string | null;
  taxName: string | null;
  initialStock: number | null;
  trackStockRaw: string | null;
  // Valor de "Controla stock" cuando la celda esta vacia o la columna no se asigno.
  trackStockDefault: boolean;
  // Celdas con contenido que no se pudo interpretar (ej. precio "consultar"). Se muestran tal
  // cual en la revision, en vez de un generico "Falta el precio".
  cellErrors: Partial<Record<'price' | 'cost' | 'stock' | 'barcode', string>>;
}

// 'unchanged': coincide con un producto existente y la fila no cambia nada -- no se guarda.
export type ProductImportRowAction = 'create' | 'update' | 'unchanged' | 'error';

// Campos que el import puede cambiar en un producto existente. Solo viajan a la base los que
// cambian: una columna no asignada o una celda vacia no tocan el dato guardado (si no, una
// lista de proveedor con solo Nombre y Precio borraria categoria, costo e impuesto).
export interface ProductImportPatch {
  name?: string;
  barcode?: string;
  categoryId?: string;
  // Categoria nueva (se crea al guardar).
  categoryName?: string;
  taxId?: string;
  price?: number;
  cost?: number;
  saleType?: SaleType;
}

export interface ProductImportChange {
  label: string;
  from: string;
  to: string;
}

export interface ProductImportPreviewRow {
  rowNumber: number;
  name: string;
  barcode: string | null;
  categoryName: string | null;
  categoryId: string | null;
  categoryIsNew: boolean;
  taxName: string | null;
  taxId: string | null;
  price: number;
  cost: number;
  saleType: SaleType;
  initialStock: number;
  trackStock: boolean;
  action: ProductImportRowAction;
  matchedProductId: string | null;
  // El producto que coincidio estaba desactivado -- al confirmar se actualiza y se reactiva.
  reactivate: boolean;
  // Solo en 'update': que se manda a guardar y como se muestra en la revision.
  patch: ProductImportPatch;
  changes: ProductImportChange[];
  errors: string[];
  // No bloquean la fila (se importa igual), solo avisan algo que conviene revisar.
  warnings: string[];
}

const UNIT_WORDS = new Set(['unidad', 'unidades', 'unid', 'uni', 'un', 'u', 'unit', 'c u', 'cu', 'por unidad']);
const WEIGHT_WORDS = new Set(['peso', 'por peso', 'pesable', 'kg', 'kgs', 'kilo', 'kilos', 'x kg', 'granel', 'weight']);

function parseSaleType(raw: string | null, errors: string[]): SaleType {
  if (!raw) return 'unit';
  const normalized = normalizeText(raw);
  if (UNIT_WORDS.has(normalized)) return 'unit';
  if (WEIGHT_WORDS.has(normalized)) return 'weight';
  errors.push(`Tipo de venta no reconocido: "${raw}" (usar "Unidad" o "Peso")`);
  return 'unit';
}

const YES_WORDS = new Set(['si', 's', 'x', '1', 'yes', 'true', 'verdadero']);
const NO_WORDS = new Set(['no', 'n', '0', 'false', 'falso']);

function parseTrackStock(raw: string | null, fallback: boolean, errors: string[]): boolean {
  if (!raw) return fallback;
  const normalized = normalizeText(raw);
  if (YES_WORDS.has(normalized)) return true;
  if (NO_WORDS.has(normalized)) return false;
  errors.push(`Valor no reconocido en "Controla stock": "${raw}" (usar "Sí" o "No")`);
  return fallback;
}

// Clave para comparar categorias: "BEBIDAS", "Bebida" y "bebidas" son la misma. Solo se saca
// una "s" final (no "es": "carnes" -> "carne" coincide con "carne", pero "carn" no).
export function categoryKey(name: string): string {
  const normalized = normalizeText(name);
  return normalized.length > 3 && normalized.endsWith('s') ? normalized.slice(0, -1) : normalized;
}

// Primero por nombre exacto (como siempre). Si no hay y el valor es un numero ("21", "21%",
// "10,5"), por alicuota.
function findTaxId(raw: string, taxes: { id: string; name: string; rate?: number }[]): string | null {
  const byName = taxes.find((t) => normalizeText(t.name) === normalizeText(raw));
  if (byName) return byName.id;
  const { value: rate } = parseNumberCell(raw.replace('%', ''));
  if (rate === null) return null;
  return taxes.find((t) => t.rate === rate)?.id ?? null;
}

// Para matchear por nombre: "Milanesa  de Pollo " == "milanesa de pollo", "Jamón" == "jamon".
function normalizeName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

// La base guarda precio/costo con 2 decimales: 1600.5 y 1600.50 son lo mismo, y 1600.504
// (ej. resultado de una formula) se guardaria como 1600.50.
function sameMoney(a: number, b: number): boolean {
  return Math.round(a * 100) === Math.round(b * 100);
}

function formatMoney(value: number): string {
  const decimals = Number.isInteger(value) ? 0 : 2;
  return `$${value.toLocaleString('es-AR', { minimumFractionDigits: decimals, maximumFractionDigits: 2 })}`;
}

const SALE_TYPE_LABELS: Record<SaleType, string> = { unit: 'Unidad', weight: 'Peso' };

interface ResolvedImportValues {
  name: string;
  barcode: string | null;
  categoryId: string | null;
  categoryName: string | null;
  categoryIsNew: boolean;
  taxId: string | null;
  taxName: string | null;
  price: number;
  cost: number;
  saleType: SaleType;
}

// Compara la fila contra el producto existente, considerando solo los campos que vinieron en
// el archivo (columna asignada y celda con valor).
function diffAgainstProduct(
  raw: ProductImportRawRow,
  values: ResolvedImportValues,
  product: Product
): { patch: ProductImportPatch; changes: ProductImportChange[] } {
  const patch: ProductImportPatch = {};
  const changes: ProductImportChange[] = [];

  if (values.name !== product.name) {
    patch.name = values.name;
    changes.push({ label: 'Nombre', from: product.name, to: values.name });
  }
  if (values.barcode !== null && values.barcode !== product.barcode) {
    patch.barcode = values.barcode;
    changes.push({ label: 'Código', from: product.barcode ?? '—', to: values.barcode });
  }
  if (values.categoryName !== null) {
    if (values.categoryIsNew) {
      patch.categoryName = values.categoryName;
      changes.push({ label: 'Categoría', from: product.categoryName ?? '—', to: `${values.categoryName} (nueva)` });
    } else if (values.categoryId !== product.categoryId) {
      patch.categoryId = values.categoryId!;
      changes.push({ label: 'Categoría', from: product.categoryName ?? '—', to: values.categoryName });
    }
  }
  if (values.taxId !== null && values.taxId !== product.taxId) {
    patch.taxId = values.taxId;
    changes.push({ label: 'Impuesto', from: product.taxName ?? '—', to: values.taxName ?? '' });
  }
  if (raw.price !== null && !sameMoney(values.price, product.price)) {
    patch.price = values.price;
    changes.push({ label: 'Precio', from: formatMoney(product.price), to: formatMoney(values.price) });
  }
  if (raw.cost !== null && !sameMoney(values.cost, product.cost)) {
    patch.cost = values.cost;
    changes.push({ label: 'Costo', from: formatMoney(product.cost), to: formatMoney(values.cost) });
  }
  if (raw.saleTypeRaw !== null && values.saleType !== product.saleType) {
    patch.saleType = values.saleType;
    changes.push({ label: 'Se vende por', from: SALE_TYPE_LABELS[product.saleType], to: SALE_TYPE_LABELS[values.saleType] });
  }
  return { patch, changes };
}

function describeProduct(product: Product): string {
  const parts = [product.barcode ? `código ${product.barcode}` : 'sin código', `$${product.price}`];
  if (!product.active) parts.push('desactivado');
  return `"${product.name}" (${parts.join(', ')})`;
}

// Construye la previsualizacion: valida cada fila y resuelve categoria/impuesto/match contra
// el estado actual (categorias, impuestos y productos ya cargados) -- no escribe nada en la
// base, eso pasa recien al confirmar (ver ProductImportDialog.onConfirm).
export function buildProductImportPreview(
  rawRows: ProductImportRawRow[],
  products: Product[],
  categories: Category[],
  taxes: { id: string; name: string; rate?: number }[]
): ProductImportPreviewRow[] {
  const seenBarcodes = new Map<string, number>(); // barcode -> primera fila donde aparecio
  const seenNames = new Map<string, number>(); // nombre normalizado -> primera fila sin codigo donde aparecio
  const matchedRows = new Map<string, number>(); // producto -> fila que ya lo actualiza

  // Incluye desactivados (list() solo excluye los eliminados) -- si coincide uno, se reactiva.
  const productsByName = new Map<string, Product[]>();
  for (const product of products) {
    const key = normalizeName(product.name);
    productsByName.set(key, [...(productsByName.get(key) ?? []), product]);
  }

  const categoriesByKey = new Map(categories.map((c) => [categoryKey(c.name), c] as const));

  // Categorias nuevas escritas de varias formas en el archivo ("BEBIDAS", "Bebidas"): se crea
  // una sola, con la forma que mas se repite.
  const spellingCounts = new Map<string, Map<string, number>>();
  for (const raw of rawRows) {
    const name = raw.categoryName?.trim();
    if (!name) continue;
    const key = categoryKey(name);
    if (categoriesByKey.has(key)) continue;
    const counts = spellingCounts.get(key) ?? new Map<string, number>();
    counts.set(name, (counts.get(name) ?? 0) + 1);
    spellingCounts.set(key, counts);
  }
  const newCategoryNames = new Map<string, string>();
  for (const [key, counts] of spellingCounts) {
    newCategoryNames.set(key, [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  }

  return rawRows.map((raw) => {
    const errors = Object.values(raw.cellErrors).filter((error): error is string => !!error);
    const warnings: string[] = [];

    const name = raw.name.trim();
    if (!name) errors.push('Falta el nombre');

    const price = raw.price ?? 0;
    if (raw.price === null && !raw.cellErrors.price) errors.push('Falta el precio');
    else if (price < 0) errors.push('El precio no puede ser negativo');

    const cost = raw.cost ?? 0;
    if (cost < 0) errors.push('El costo no puede ser negativo');

    const saleType = parseSaleType(raw.saleTypeRaw, errors);
    const trackStock = parseTrackStock(raw.trackStockRaw, raw.trackStockDefault, errors);

    const initialStock = raw.initialStock ?? 0;
    if (initialStock < 0) errors.push('El stock inicial no puede ser negativo');

    const rawCategory = raw.categoryName?.trim() || null;
    const existingCategory = rawCategory ? categoriesByKey.get(categoryKey(rawCategory)) : undefined;
    const categoryId = existingCategory?.id ?? null;
    const categoryName = existingCategory?.name ?? (rawCategory ? newCategoryNames.get(categoryKey(rawCategory))! : null);
    const categoryIsNew = categoryName !== null && categoryId === null;

    const taxName = raw.taxName;
    const taxId = taxName ? findTaxId(taxName, taxes) : null;
    if (taxName && !taxId) warnings.push(`Impuesto "${taxName}" no encontrado: se ignora`);

    const barcode = raw.barcode;
    let matched: Product | null = null;

    // 1) Por codigo de barras. 2) Si la fila no trae codigo, o trae uno que no existe, por nombre.
    if (barcode) {
      const firstSeenRow = seenBarcodes.get(barcode);
      if (firstSeenRow !== undefined) {
        errors.push(`Código de barras duplicado en el archivo (ya aparece en la fila ${firstSeenRow})`);
      } else {
        seenBarcodes.set(barcode, raw.rowNumber);
        matched = products.find((p) => p.barcode === barcode) ?? null;
      }
    } else if (name) {
      const firstSeenRow = seenNames.get(normalizeName(name));
      if (firstSeenRow !== undefined) {
        errors.push(`Nombre repetido en el archivo sin código de barras (ya aparece en la fila ${firstSeenRow})`);
      } else {
        seenNames.set(normalizeName(name), raw.rowNumber);
      }
    }

    if (!matched && name && errors.length === 0) {
      const candidates = productsByName.get(normalizeName(name)) ?? [];
      if (candidates.length > 1) {
        errors.push(
          `Hay ${candidates.length} productos cargados con este nombre: ${candidates.map(describeProduct).join('; ')}. ` +
            'Eliminá los duplicados y volvé a importar.'
        );
      } else if (candidates.length === 1) {
        const candidate = candidates[0];
        if (!candidate.isCombo && barcode && candidate.barcode && candidate.barcode !== barcode) {
          warnings.push(`Ya existe ${describeProduct(candidate)} con otro código: se creará aparte`);
        } else {
          matched = candidate;
        }
      }
    }

    // El import pisa isCombo/componentes -- un combo se romperia, asi que no se toca desde aca.
    if (matched?.isCombo) {
      errors.push(`"${matched.name}" es un combo: los combos se editan a mano desde Productos, no por importación`);
      matched = null;
    }

    if (matched && errors.length === 0) {
      const otherRow = matchedRows.get(matched.id);
      if (otherRow !== undefined) {
        errors.push(`La fila ${otherRow} ya actualiza el producto "${matched.name}"`);
        matched = null;
      } else {
        matchedRows.set(matched.id, raw.rowNumber);
      }
    }

    let action: ProductImportRowAction = errors.length > 0 ? 'error' : matched ? 'update' : 'create';
    let patch: ProductImportPatch = {};
    let changes: ProductImportChange[] = [];
    if (action === 'update') {
      const taxNameResolved = taxId ? (taxes.find((t) => t.id === taxId)?.name ?? taxName) : null;
      ({ patch, changes } = diffAgainstProduct(
        raw,
        { name, barcode, categoryId, categoryName, categoryIsNew, taxId, taxName: taxNameResolved, price, cost, saleType },
        matched!
      ));
      if (!matched!.active) changes.push({ label: 'Estado', from: 'Desactivado', to: 'Activo' });
      if (changes.length === 0) action = 'unchanged';
    }

    return {
      rowNumber: raw.rowNumber,
      name,
      barcode,
      categoryName,
      categoryId,
      categoryIsNew,
      taxName,
      taxId,
      price,
      cost,
      saleType,
      initialStock,
      trackStock,
      action,
      matchedProductId: action === 'update' || action === 'unchanged' ? matched!.id : null,
      reactivate: action === 'update' && !matched!.active,
      patch,
      changes,
      errors,
      warnings
    };
  });
}

// Fila de la vista previa -> elemento de p_rows para la RPC import_products. En update solo van
// las claves de los campos que cambian (ver ProductImportPatch).
export function buildImportPayload(row: ProductImportPreviewRow): Record<string, unknown> {
  if (row.action === 'create') {
    return {
      row_number: row.rowNumber,
      action: 'create',
      name: row.name,
      barcode: row.barcode,
      ...(row.categoryIsNew ? { category_name: row.categoryName } : row.categoryId ? { category_id: row.categoryId } : {}),
      tax_id: row.taxId,
      price: row.price,
      cost: row.cost,
      sale_type: row.saleType,
      track_stock: row.trackStock,
      initial_stock: row.initialStock
    };
  }

  const { patch } = row;
  const payload: Record<string, unknown> = {
    row_number: row.rowNumber,
    action: 'update',
    product_id: row.matchedProductId,
    reactivate: row.reactivate
  };
  if (patch.name !== undefined) payload['name'] = patch.name;
  if (patch.barcode !== undefined) payload['barcode'] = patch.barcode;
  if (patch.categoryName !== undefined) payload['category_name'] = patch.categoryName;
  else if (patch.categoryId !== undefined) payload['category_id'] = patch.categoryId;
  if (patch.taxId !== undefined) payload['tax_id'] = patch.taxId;
  if (patch.price !== undefined) payload['price'] = patch.price;
  if (patch.cost !== undefined) payload['cost'] = patch.cost;
  if (patch.saleType !== undefined) payload['sale_type'] = patch.saleType;
  return payload;
}

export async function buildProductImportTemplate(): Promise<Blob> {
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Productos');

  const headerRow = sheet.addRow(TEMPLATE_HEADERS);
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF97316' } };
  });
  sheet.addRow(TEMPLATE_EXAMPLE_ROW);

  sheet.columns.forEach((column) => {
    column.width = 22;
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
