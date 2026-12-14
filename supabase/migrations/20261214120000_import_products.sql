-- Import de productos en tandas (ver ProductImportDialog): antes cada fila eran 2-3 requests
-- secuenciales (insert/update + re-select + stock_movement), ~7000 requests para un catalogo
-- de 3000 productos. Ahora la app manda hasta 200 filas por llamada.
--
-- Solo una funcion nueva, no cambia ninguna tabla.
--
-- security invoker (no definer): corre con los permisos del usuario, asi que las mismas
-- policies RLS de products/categories/stock_movements siguen aplicando. Ademas cada escritura
-- filtra por p_business_id y los ids de categoria/impuesto se validan contra el negocio: alguien
-- con permiso en dos negocios no puede tocar los datos de uno desde el import del otro.
--
-- Cada fila va en su propio bloque begin/exception (subtransaccion): si una falla (ej. codigo
-- de barras repetido) se informa esa fila y las demas se guardan igual -- mismo comportamiento
-- que tenia el import fila por fila.
--
-- Formato de p_rows (cada elemento):
--   create: { row_number, action: 'create', name, barcode?, category_id? | category_name?,
--             tax_id?, price, cost?, sale_type?, track_stock?, initial_stock? }
--   update: { row_number, action: 'update', product_id, reactivate?, y SOLO las claves de los
--             campos que cambian: name, barcode, category_id | category_name, tax_id, price,
--             cost, sale_type }
-- En update, una clave ausente = ese campo no se toca (columna no asignada o celda vacia en el
-- archivo). Nunca se tocan stock, track_stock ni is_combo de un producto existente.
-- category_name = categoria nueva: se crea si no existe (o se reusa si ya la creo una tanda
-- anterior del mismo import).
--
-- Devuelve: [{ row_number, outcome: 'created' | 'updated' | 'error', product_id?, error? }]

create function public.import_products(p_business_id uuid, p_rows jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_row jsonb;
  v_results jsonb := '[]'::jsonb;
  v_action text;
  v_category_id uuid;
  v_tax_id uuid;
  v_product_id uuid;
  v_track_stock boolean;
  v_initial_stock numeric;
  v_constraint text;
begin
  if not public.has_permission(p_business_id, 'can_manage_products') then
    raise exception 'No tenés permiso para gestionar productos';
  end if;

  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then
    raise exception 'Formato de import inválido (máximo 500 filas por llamada)';
  end if;

  for v_row in select * from jsonb_array_elements(p_rows)
  loop
    v_action := v_row ->> 'action';
    v_category_id := null;
    v_tax_id := null;
    v_product_id := null;

    begin
      -- Categoria: nueva por nombre, o existente por id (validada contra el negocio).
      if v_row ? 'category_name' then
        insert into public.categories (business_id, name)
        values (p_business_id, v_row ->> 'category_name')
        on conflict (business_id, name) do nothing;

        select id into v_category_id
        from public.categories
        where business_id = p_business_id and name = v_row ->> 'category_name';
      elsif v_row ? 'category_id' and v_row ->> 'category_id' is not null then
        select id into v_category_id
        from public.categories
        where id = (v_row ->> 'category_id')::uuid and business_id = p_business_id;
        if v_category_id is null then
          raise exception 'La categoría ya no existe';
        end if;
      end if;

      if v_row ? 'tax_id' and v_row ->> 'tax_id' is not null then
        select id into v_tax_id
        from public.taxes
        where id = (v_row ->> 'tax_id')::uuid and business_id = p_business_id;
        if v_tax_id is null then
          raise exception 'El impuesto ya no existe';
        end if;
      end if;

      if v_action = 'create' then
        v_track_stock := coalesce((v_row ->> 'track_stock')::boolean, false);
        v_initial_stock := coalesce((v_row ->> 'initial_stock')::numeric, 0);

        insert into public.products (
          business_id, category_id, tax_id, name, barcode, sale_type, price, cost, track_stock, is_combo
        )
        values (
          p_business_id,
          v_category_id,
          v_tax_id,
          v_row ->> 'name',
          nullif(v_row ->> 'barcode', ''),
          coalesce(v_row ->> 'sale_type', 'unit'),
          (v_row ->> 'price')::numeric,
          coalesce((v_row ->> 'cost')::numeric, 0),
          v_track_stock,
          false
        )
        returning id into v_product_id;

        -- Igual que ProductRepository.create: el stock se carga via ledger (el trigger
        -- stock_movements_apply actualiza products.stock), nunca directo.
        if v_track_stock and v_initial_stock <> 0 then
          insert into public.stock_movements (business_id, product_id, type, quantity, notes)
          values (p_business_id, v_product_id, 'initial', v_initial_stock, 'Stock inicial de carga');
        end if;

        v_results := v_results || jsonb_build_object(
          'row_number', v_row -> 'row_number', 'outcome', 'created', 'product_id', v_product_id
        );

      elsif v_action = 'update' then
        update public.products
        set
          name = case when v_row ? 'name' then v_row ->> 'name' else name end,
          barcode = case when v_row ? 'barcode' then nullif(v_row ->> 'barcode', '') else barcode end,
          category_id = case when v_row ? 'category_id' or v_row ? 'category_name' then v_category_id else category_id end,
          tax_id = case when v_row ? 'tax_id' then v_tax_id else tax_id end,
          price = case when v_row ? 'price' then (v_row ->> 'price')::numeric else price end,
          cost = case when v_row ? 'cost' then (v_row ->> 'cost')::numeric else cost end,
          sale_type = case when v_row ? 'sale_type' then v_row ->> 'sale_type' else sale_type end,
          active = case when coalesce((v_row ->> 'reactivate')::boolean, false) then true else active end
        where id = (v_row ->> 'product_id')::uuid
          and business_id = p_business_id
          and deleted_at is null
          -- El import pisaria la receta de un combo: los combos se editan solo desde Productos.
          and not is_combo
        returning id into v_product_id;

        if v_product_id is null then
          raise exception 'El producto ya no existe o es un combo (¿se modificó mientras se armaba el import?)';
        end if;

        v_results := v_results || jsonb_build_object(
          'row_number', v_row -> 'row_number', 'outcome', 'updated', 'product_id', v_product_id
        );

      else
        raise exception 'Acción de import desconocida: %', coalesce(v_action, '(vacía)');
      end if;

    exception
      when unique_violation then
        get stacked diagnostics v_constraint = constraint_name;
        v_results := v_results || jsonb_build_object(
          'row_number', v_row -> 'row_number',
          'outcome', 'error',
          'error', case
            when v_constraint = 'products_business_barcode_key' then 'Ya existe otro producto con ese código de barras'
            else 'Dato duplicado (' || coalesce(v_constraint, 'desconocido') || ')'
          end
        );
      when others then
        v_results := v_results || jsonb_build_object(
          'row_number', v_row -> 'row_number', 'outcome', 'error', 'error', sqlerrm
        );
    end;
  end loop;

  return v_results;
end;
$$;

revoke execute on function public.import_products(uuid, jsonb) from public, anon;
grant execute on function public.import_products(uuid, jsonb) to authenticated;
