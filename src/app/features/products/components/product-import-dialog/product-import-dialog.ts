import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { DialogModule } from 'primeng/dialog';
import { ProgressBarModule } from 'primeng/progressbar';
import { SelectModule } from 'primeng/select';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';

import {
  ProductImportPreviewRow,
  buildImportPayload,
  buildProductImportPreview,
  buildProductImportTemplate
} from '../../data-access/product-import';
import {
  ColumnMapping,
  IMPORT_FIELD_LABELS,
  ImportField,
  assignField,
  buildRawRows,
  countTitleRows,
  detectHeaderRow,
  listColumns,
  missingRequiredFields,
  pickDefaultSheet,
  proposeMapping
} from '../../data-access/product-import-mapping';
import { ImportSheet, MAX_IMPORT_ROWS, readImportFile } from '../../data-access/product-import-reader';
import { CategoriesStore } from '../../state/categories.store';
import { ProductsStore } from '../../state/products.store';
import { TaxesStore } from '../../../settings/state/taxes.store';
import { extractErrorMessage } from '../../../../shared/utils/error-message';
import { triggerDownload } from '../../../../shared/utils/download';

type ImportStep = 'upload' | 'mapping' | 'preview' | 'result';

interface ImportRowResult {
  rowNumber: number;
  name: string;
  outcome: 'created' | 'updated' | 'error';
  errorMessage: string | null;
}

// Filas por llamada a import_products. La RPC acepta hasta 500; 200 deja margen de tiempo por
// request y hace avanzar la barra de progreso en catalogos grandes.
const IMPORT_BATCH_SIZE = 200;

type PreviewFilter = 'changes' | 'errors' | 'all';

const PREVIEW_FILTER_OPTIONS: { label: string; value: PreviewFilter }[] = [
  { label: 'Solo lo que cambia', value: 'changes' },
  { label: 'Solo errores', value: 'errors' },
  { label: 'Todas las filas', value: 'all' }
];

const FIELD_OPTIONS: { label: string; value: ImportField | null }[] = [
  { label: 'Ignorar', value: null },
  ...(Object.entries(IMPORT_FIELD_LABELS) as [ImportField, string][]).map(([value, label]) => ({ label, value }))
];

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-product-import-dialog',
  imports: [DecimalPipe, FormsModule, ButtonModule, CheckboxModule, DialogModule, ProgressBarModule, SelectModule, TableModule, TagModule],
  templateUrl: './product-import-dialog.html'
})
export class ProductImportDialog {
  private readonly productsStore = inject(ProductsStore);
  private readonly categoriesStore = inject(CategoriesStore);
  private readonly taxesStore = inject(TaxesStore);

  readonly visible = input(false);
  readonly visibleChange = output<boolean>();
  // Cantidad de productos creados, al terminar -- el onboarding lo suma a su contador.
  readonly imported = output<number>();

  protected readonly fieldOptions = FIELD_OPTIONS;
  protected readonly fieldLabels = IMPORT_FIELD_LABELS;
  protected readonly maxRows = MAX_IMPORT_ROWS;

  protected readonly step = signal<ImportStep>('upload');
  protected readonly parsing = signal(false);
  protected readonly parseErrorMessage = signal<string | null>(null);

  // ---- paso "Asignar columnas" ----
  protected readonly sheets = signal<ImportSheet[]>([]);
  protected readonly sheetIndex = signal(0);
  protected readonly headerRow = signal(0);
  protected readonly mapping = signal<ColumnMapping>({});
  protected readonly autoDetected = signal<Set<number>>(new Set());
  protected readonly mappingWarnings = signal<string[]>([]);
  protected readonly useTitleRows = signal(false);
  private readonly mappingEditedByUser = signal(false);
  protected readonly redetectNotice = signal(false);

  protected readonly sheetOptions = computed(() => this.sheets().map((sheet, index) => ({ label: sheet.name, value: index })));
  private readonly currentRows = computed(() => this.sheets()[this.sheetIndex()]?.rows ?? []);
  protected readonly headerRowOptions = computed(() =>
    Array.from({ length: Math.min(this.currentRows().length, 15) }, (_, i) => ({ label: `Fila ${i + 1}`, value: i }))
  );
  protected readonly columns = computed(() => listColumns(this.currentRows(), this.headerRow()));
  protected readonly titleRowCount = computed(() => countTitleRows(this.currentRows(), this.headerRow(), this.mapping()));
  protected readonly missingFields = computed(() => missingRequiredFields(this.mapping()).map((f) => IMPORT_FIELD_LABELS[f]));

  // ---- paso "Revisar" ----
  protected readonly previewRows = signal<ProductImportPreviewRow[]>([]);
  protected readonly ignoredRowCount = signal(0);
  protected readonly previewFilterOptions = PREVIEW_FILTER_OPTIONS;
  // Por defecto se ocultan las filas "Sin cambios": al reimportar un export, son casi todas.
  protected readonly previewFilter = signal<PreviewFilter>('changes');
  protected readonly visiblePreviewRows = computed(() => {
    const rows = this.previewRows();
    switch (this.previewFilter()) {
      case 'errors':
        return rows.filter((r) => r.action === 'error');
      case 'changes':
        return rows.filter((r) => r.action !== 'unchanged');
      default:
        return rows;
    }
  });
  protected readonly newCategoryNames = computed(() => [
    ...new Set(this.previewRows()
      .filter((r) => (r.action === 'create' && r.categoryIsNew) || (r.action === 'update' && r.patch.categoryName))
      .map((r) => r.categoryName!))
  ]);

  protected readonly committing = signal(false);
  protected readonly commitProgress = signal(0);
  protected readonly results = signal<ImportRowResult[]>([]);

  protected readonly validRowCount = computed(
    () => this.previewRows().filter((r) => r.action === 'create' || r.action === 'update').length
  );
  protected readonly unchangedCount = computed(() => this.previewRows().filter((r) => r.action === 'unchanged').length);
  protected readonly createCount = computed(() => this.previewRows().filter((r) => r.action === 'create').length);
  protected readonly updateCount = computed(() => this.previewRows().filter((r) => r.action === 'update').length);
  protected readonly errorCount = computed(() => this.previewRows().filter((r) => r.action === 'error').length);

  protected readonly createdCount = computed(() => this.results().filter((r) => r.outcome === 'created').length);
  protected readonly updatedCount = computed(() => this.results().filter((r) => r.outcome === 'updated').length);
  protected readonly failedResults = computed(() => this.results().filter((r) => r.outcome === 'error'));

  protected onHide(): void {
    this.visibleChange.emit(false);
    // Se resetea al cerrar, no al abrir -- asi si el usuario reabre por error justo despues
    // de cerrar, no ve un parpadeo del estado inicial antes de que vuelva a montar.
    this.step.set('upload');
    this.parseErrorMessage.set(null);
    this.sheets.set([]);
    this.previewRows.set([]);
    this.previewFilter.set('changes');
    this.results.set([]);
    this.commitProgress.set(0);
  }

  protected async onDownloadTemplate(): Promise<void> {
    const blob = await buildProductImportTemplate();
    triggerDownload(blob, 'plantilla_productos.xlsx');
  }

  protected async onFileSelected(event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;

    this.parsing.set(true);
    this.parseErrorMessage.set(null);
    try {
      const sheets = await readImportFile(file);
      this.sheets.set(sheets);
      this.sheetIndex.set(pickDefaultSheet(sheets));
      this.detectMapping();
      this.redetectNotice.set(false);
      this.step.set('mapping');
    } catch (err) {
      this.parseErrorMessage.set(extractErrorMessage(err, 'No se pudo leer el archivo.'));
    } finally {
      this.parsing.set(false);
      (event.target as HTMLInputElement).value = '';
    }
  }

  // Deteccion desde cero para la hoja actual: fila de encabezados, columnas y filas de titulo.
  private detectMapping(headerRow = detectHeaderRow(this.currentRows())): void {
    this.headerRow.set(headerRow);
    const proposal = proposeMapping(this.currentRows(), headerRow, this.columns());
    this.mapping.set(proposal.mapping);
    this.autoDetected.set(proposal.autoDetected);
    this.mappingWarnings.set(proposal.warnings);
    this.mappingEditedByUser.set(false);

    // Filas de titulo como categoria: solo se prende sola si no hay columna de categoria y el
    // patron aparece mas de una vez (una sola fila suelta suele ser un titulo del archivo).
    const hasCategoryColumn = Object.values(proposal.mapping).includes('category');
    this.useTitleRows.set(!hasCategoryColumn && countTitleRows(this.currentRows(), headerRow, proposal.mapping) >= 2);
  }

  protected onSheetChange(index: number): void {
    this.redetectNotice.set(this.mappingEditedByUser());
    this.sheetIndex.set(index);
    this.detectMapping();
  }

  protected onHeaderRowChange(row: number): void {
    this.redetectNotice.set(this.mappingEditedByUser());
    this.detectMapping(row);
  }

  protected onFieldChange(columnIndex: number, field: ImportField | null): void {
    this.mapping.update((m) => assignField(m, columnIndex, field));
    this.autoDetected.update((set) => {
      const next = new Set(set);
      next.delete(columnIndex);
      return next;
    });
    this.mappingEditedByUser.set(true);
  }

  protected onBackToUpload(): void {
    this.step.set('upload');
    this.sheets.set([]);
  }

  protected async onContinueToPreview(): Promise<void> {
    if (this.missingFields().length > 0) return;

    this.parsing.set(true);
    try {
      // El import se puede abrir desde el onboarding, donde estas listas todavia no se
      // cargaron -- sin ellas todo saldria como "crear" y las categorias se duplicarian.
      await Promise.all([this.productsStore.load(), this.categoriesStore.load(), this.taxesStore.load()]);

      const { rows, ignoredCount } = buildRawRows(this.currentRows(), this.headerRow(), this.mapping(), {
        useTitleRowsAsCategory: this.useTitleRows()
      });
      if (rows.length > MAX_IMPORT_ROWS) {
        this.parseErrorMessage.set(`El archivo tiene más de ${MAX_IMPORT_ROWS} productos. Dividilo en partes.`);
        return;
      }
      this.parseErrorMessage.set(null);
      this.ignoredRowCount.set(ignoredCount);
      this.previewRows.set(
        buildProductImportPreview(rows, this.productsStore.products(), this.categoriesStore.categories(), this.taxesStore.taxes())
      );
      this.previewFilter.set('changes');
      this.step.set('preview');
    } catch (err) {
      this.parseErrorMessage.set(extractErrorMessage(err, 'No se pudo preparar la revisión.'));
    } finally {
      this.parsing.set(false);
    }
  }

  // Vuelve a "Asignar columnas" conservando la asignacion.
  protected onBackToMapping(): void {
    this.step.set('mapping');
    this.previewRows.set([]);
  }

  // En tandas de IMPORT_BATCH_SIZE filas, un request por tanda. Cada fila se guarda o falla
  // por separado del lado de la base (ver migracion import_products), asi que una fila con
  // error no frena al resto -- igual que cuando se guardaba fila por fila.
  protected async onConfirmImport(): Promise<void> {
    const rows = this.previewRows().filter((r) => r.action === 'create' || r.action === 'update');
    const namesByRow = new Map(rows.map((r) => [r.rowNumber, r.name]));
    const rowResults: ImportRowResult[] = [];

    this.committing.set(true);
    this.commitProgress.set(0);

    for (let start = 0; start < rows.length; start += IMPORT_BATCH_SIZE) {
      const batch = rows.slice(start, start + IMPORT_BATCH_SIZE);
      try {
        const outcomes = await this.productsStore.importBatch(batch.map(buildImportPayload));
        for (const outcome of outcomes) {
          rowResults.push({
            rowNumber: outcome.row_number,
            name: namesByRow.get(outcome.row_number) ?? '',
            outcome: outcome.outcome,
            errorMessage: outcome.error ?? null
          });
        }
      } catch (err) {
        // Si se corto la conexion, la tanda pudo haberse guardado igual: volver a importar el
        // mismo archivo es seguro (lo ya guardado aparece como "Sin cambios").
        const reason = extractErrorMessage(err, 'error desconocido');
        for (const row of batch) {
          rowResults.push({
            rowNumber: row.rowNumber,
            name: row.name,
            outcome: 'error',
            errorMessage: `No se pudo confirmar si se guardó (${reason}). Volvé a importar el archivo para completarlo.`
          });
        }
      } finally {
        this.commitProgress.update((n) => n + batch.length);
      }
    }

    // Un solo refresco al final, en vez de un merge por fila.
    try {
      await Promise.all([this.productsStore.load(true), this.categoriesStore.load(true)]);
    } catch (err) {
      console.error('No se pudo recargar el catálogo después del import', err);
    }

    this.results.set(rowResults);
    this.committing.set(false);
    this.step.set('result');
    this.imported.emit(rowResults.filter((r) => r.outcome === 'created').length);
  }

  protected onFinish(): void {
    this.onHide();
  }
}
