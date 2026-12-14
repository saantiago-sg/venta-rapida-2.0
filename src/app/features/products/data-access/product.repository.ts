import { Injectable, inject } from '@angular/core';

import { fetchAllPages } from '../../../core/supabase/fetch-all-pages';
import { SupabaseClientService } from '../../../core/supabase/supabase-client.service';
import { todayIso } from '../../../shared/utils/date';
import { expiringSoonLimitIso } from '../../../shared/utils/expiration';
import { Product, ProductComponent, ProductFormValue } from './models';

interface ProductRow {
  id: string;
  business_id: string;
  category_id: string | null;
  tax_id: string | null;
  name: string;
  barcode: string | null;
  sale_type: 'unit' | 'weight';
  price: number;
  cost: number;
  stock: number;
  track_stock: boolean;
  active: boolean;
  is_combo: boolean;
  expiration_date: string | null;
  categories: { name: string } | { name: string }[] | null;
  taxes: { name: string; rate: number } | { name: string; rate: number }[] | null;
}

interface ProductComponentRow {
  component_product_id: string;
  quantity: number;
  products: { name: string } | { name: string }[] | null;
}

const SELECT_COLUMNS =
  'id, business_id, category_id, tax_id, name, barcode, sale_type, price, cost, stock, track_stock, active, is_combo, expiration_date, categories(name), taxes(name, rate)';

// Resultado por fila de la RPC import_products (ver migracion 20261214120000_import_products).
export interface ProductImportOutcome {
  row_number: number;
  outcome: 'created' | 'updated' | 'error';
  product_id?: string;
  error?: string;
}

export class ProductInComboError extends Error {
  constructor(readonly comboName: string) {
    super(`Es parte del combo "${comboName}"`);
  }
}

function first<T>(value: T | T[] | null): T | null {
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function mapRow(row: ProductRow): Product {
  const category = first(row.categories);
  const tax = first(row.taxes);
  return {
    id: row.id,
    businessId: row.business_id,
    categoryId: row.category_id,
    categoryName: category?.name ?? null,
    taxId: row.tax_id,
    taxName: tax?.name ?? null,
    taxRate: tax?.rate ?? null,
    name: row.name,
    barcode: row.barcode,
    saleType: row.sale_type,
    price: row.price,
    cost: row.cost,
    stock: row.stock,
    trackStock: row.track_stock,
    active: row.active,
    isCombo: row.is_combo,
    expirationDate: row.expiration_date,
    components: []
  };
}

@Injectable({ providedIn: 'root' })
export class ProductRepository {
  private readonly supabase = inject(SupabaseClientService).client;

  // Paginado: con una sola consulta, un negocio con mas de 1000 productos perdia los ultimos
  // en orden alfabetico (no aparecian en el POS y el escaneo decia "no se encontro").
  async list(businessId: string): Promise<Product[]> {
    const rows = await fetchAllPages((from, to, withCount) =>
      this.supabase
        .from('products')
        .select(SELECT_COLUMNS, withCount ? { count: 'exact' } : undefined)
        .eq('business_id', businessId)
        .is('deleted_at', null)
        .order('name')
        .order('id')
        .range(from, to)
    );
    return (rows as unknown as ProductRow[]).map(mapRow);
  }

  async create(businessId: string, input: ProductFormValue): Promise<Product> {
    const { data, error } = await this.supabase
      .from('products')
      .insert({
        business_id: businessId,
        category_id: input.categoryId,
        tax_id: input.taxId,
        name: input.name,
        barcode: input.barcode || null,
        sale_type: input.saleType,
        price: input.price,
        cost: input.cost,
        track_stock: input.trackStock,
        is_combo: input.isCombo,
        expiration_date: input.expirationDate
      })
      .select(SELECT_COLUMNS)
      .single();
    if (error) throw error;

    const product = mapRow(data as unknown as ProductRow);

    if (input.isCombo) {
      await this.saveComponents(businessId, product.id, input.components);
    } else if (input.trackStock && input.initialStock) {
      await this.adjustStock(businessId, product.id, input.initialStock, 'initial', 'Stock inicial de carga');
      product.stock = input.initialStock;
    }

    return product;
  }

  async update(id: string, businessId: string, input: ProductFormValue, previousStock: number): Promise<Product> {
    const { error } = await this.supabase
      .from('products')
      .update({
        category_id: input.categoryId,
        tax_id: input.taxId,
        name: input.name,
        barcode: input.barcode || null,
        sale_type: input.saleType,
        price: input.price,
        cost: input.cost,
        track_stock: input.trackStock,
        is_combo: input.isCombo,
        expiration_date: input.expirationDate
      })
      .eq('id', id);
    if (error) throw error;

    if (input.isCombo) {
      await this.saveComponents(businessId, id, input.components);
    } else if (input.trackStock) {
      const delta = input.initialStock - previousStock;
      if (delta !== 0) {
        await this.adjustStock(businessId, id, delta, 'adjustment', 'Ajuste de stock');
      }
    }

    // Se pide de nuevo la fila (en vez de armar el Product a mano) para traer categoryName/
    // taxName/taxRate ya resueltos por el join y el stock ya actualizado por adjustStock --
    // reconstruirlos a mano en el store quedaba desincronizado del join real (ver bug: cambiar
    // de categoria no actualizaba el nombre mostrado en la tabla).
    const { data, error: fetchError } = await this.supabase
      .from('products')
      .select(SELECT_COLUMNS)
      .eq('id', id)
      .single();
    if (fetchError) throw fetchError;
    return mapRow(data as unknown as ProductRow);
  }

  // Una tanda del import (hasta 200 filas) en un solo request. Cada fila se guarda o falla por
  // separado del lado de la base; el formato de cada fila lo arma buildImportPayload.
  async importBatch(businessId: string, rows: Record<string, unknown>[]): Promise<ProductImportOutcome[]> {
    const { data, error } = await this.supabase.rpc('import_products', { p_business_id: businessId, p_rows: rows });
    if (error) throw error;
    return (data ?? []) as ProductImportOutcome[];
  }

  async setActive(id: string, active: boolean): Promise<void> {
    const { error } = await this.supabase.from('products').update({ active }).eq('id', id);
    if (error) throw error;
  }

  // Dos caminos, para no dejar filas al pedo en la tabla:
  // - Nunca se vendio: se borra de verdad (sus stock_movements se van en cascada).
  // - Ya se vendio: sale_items/sale_item_components lo referencian sin "on delete" (el historial
  //   no puede apuntar a la nada) y Postgres rechaza el borrado con 23503. Entonces se marca
  //   deleted_at (ver migracion 20261008120000_product_soft_delete) y active = false, que es lo
  //   que hace que process_sale lo rechace igual que a un inactivo.
  // Antes de todo: si es componente de un combo vigente no se toca -- el combo se seguiria
  // vendiendo y descontando stock de un producto que ya no se ve en ningun lado.
  // .select() en cada escritura para enterarse si la RLS la filtro (sin permiso no hay error,
  // solo 0 filas afectadas).
  async delete(id: string): Promise<void> {
    const { data: usages, error: usageError } = await this.supabase
      .from('product_components')
      .select('products!parent_product_id(name, deleted_at)')
      .eq('component_product_id', id);
    if (usageError) throw usageError;
    const activeCombo = (usages as unknown as { products: { name: string; deleted_at: string | null } | null }[])
      .map((row) => row.products)
      .find((combo) => combo && !combo.deleted_at);
    if (activeCombo) throw new ProductInComboError(activeCombo.name);

    const { data, error } = await this.supabase.from('products').delete().eq('id', id).select('id');
    if (!error) {
      if (!data?.length) throw new Error('No tenés permiso para eliminar este producto.');
      return;
    }
    if (error.code !== '23503') throw error;

    const { data: softDeleted, error: softError } = await this.supabase
      .from('products')
      .update({ deleted_at: new Date().toISOString(), active: false })
      .eq('id', id)
      .select('id');
    if (softError) throw softError;
    if (!softDeleted?.length) throw new Error('No tenés permiso para eliminar este producto.');
  }

  // Conteos para el aviso del dashboard -- filtrado por count: 'exact', head: true (no trae
  // filas) en vez de traer todos los productos y filtrar en el cliente.
  async countExpirationAlerts(businessId: string): Promise<{ expired: number; expiringSoon: number }> {
    const today = todayIso();
    const [expired, expiringSoon] = await Promise.all([
      this.supabase
        .from('products')
        .select('id', { count: 'exact', head: true })
        .eq('business_id', businessId)
        .eq('active', true)
        .lt('expiration_date', today),
      this.supabase
        .from('products')
        .select('id', { count: 'exact', head: true })
        .eq('business_id', businessId)
        .eq('active', true)
        .gte('expiration_date', today)
        .lte('expiration_date', expiringSoonLimitIso())
    ]);
    if (expired.error) throw expired.error;
    if (expiringSoon.error) throw expiringSoon.error;
    return { expired: expired.count ?? 0, expiringSoon: expiringSoon.count ?? 0 };
  }

  async adjustStock(
    businessId: string,
    productId: string,
    delta: number,
    type: 'initial' | 'adjustment' = 'adjustment',
    notes?: string
  ): Promise<void> {
    const { error } = await this.supabase
      .from('stock_movements')
      .insert({ business_id: businessId, product_id: productId, type, quantity: delta, notes });
    if (error) throw error;
  }

  // delete+insert atomico via RPC (save_product_components) -- evita que la receta quede a
  // medio guardar si algo falla a mitad de camino.
  async saveComponents(
    businessId: string,
    productId: string,
    components: { componentProductId: string; quantity: number }[]
  ): Promise<void> {
    const { error } = await this.supabase.rpc('save_product_components', {
      p_product_id: productId,
      p_business_id: businessId,
      p_components: components.map((c) => ({ component_product_id: c.componentProductId, quantity: c.quantity }))
    });
    if (error) throw error;
  }

  // Solo se llama al abrir el modal de edicion de un combo -- list() no trae esto para no
  // cargar el listado general con datos que casi nunca hacen falta.
  async getComponents(productId: string): Promise<ProductComponent[]> {
    const { data, error } = await this.supabase
      .from('product_components')
      .select('component_product_id, quantity, products!component_product_id(name)')
      .eq('parent_product_id', productId);
    if (error) throw error;

    return (data as unknown as ProductComponentRow[]).map((row) => ({
      componentProductId: row.component_product_id,
      componentProductName: first(row.products)?.name ?? '',
      quantity: row.quantity
    }));
  }
}
