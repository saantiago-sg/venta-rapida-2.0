import { Product } from './models';

// Export de productos a Excel con las mismas columnas que reconoce el import, asi el archivo
// se puede editar (ej. precios) y volver a subir con todas las columnas auto-asignadas.
//
// Las dos columnas de stock salen marcadas "(no se importa)": al reimportar, un producto que
// ya existe nunca cambia su stock ni su "controla stock" (para que una planilla vieja no pise
// el stock real), asi que el import las deja en "Ignorar" en vez de dar a entender que editarlas
// en Excel sirve de algo. Ver IGNORED_HEADER_MARKER en product-import-mapping.ts.
const EXPORT_HEADERS = [
  'Nombre',
  'Código de barras',
  'Categoría',
  'Precio',
  'Costo',
  'Tipo de venta (Unidad/Peso)',
  'Impuesto',
  'Stock actual (no se importa)',
  'Controla stock (no se importa)'
];

// Solo activos y sin combos: reimportar un producto desactivado lo reactiva, y los combos el
// import los rechaza.
export function exportableProducts(products: Product[]): Product[] {
  return products.filter((p) => p.active && !p.isCombo);
}

export async function buildProductExport(products: Product[]): Promise<Blob> {
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Productos');

  const headerRow = sheet.addRow(EXPORT_HEADERS);
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF97316' } };
  });

  const sorted = [...products].sort((a, b) => a.name.localeCompare(b.name, 'es'));
  for (const product of sorted) {
    sheet.addRow([
      product.name,
      product.barcode ?? '',
      product.categoryName ?? '',
      product.price,
      product.cost,
      product.saleType === 'weight' ? 'Peso' : 'Unidad',
      product.taxName ?? '',
      product.trackStock ? product.stock : '',
      product.trackStock ? 'Sí' : 'No'
    ]);
  }

  sheet.columns.forEach((column) => {
    column.width = 22;
  });
  sheet.getColumn(1).width = 40;
  // Codigo como texto: si no, Excel lo muestra en notacion cientifica (7,79E+12) y al
  // guardar como CSV se pierden los digitos.
  sheet.getColumn(2).numFmt = '@';
  sheet.getColumn(4).numFmt = '#,##0.00';
  sheet.getColumn(5).numFmt = '#,##0.00';
  // Encabezado fijo al scrollear.
  sheet.views = [{ state: 'frozen', ySplit: 1 }];

  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

export function productExportFilename(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `productos_${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.xlsx`;
}
