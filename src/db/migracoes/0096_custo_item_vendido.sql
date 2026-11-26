-- =====================================================================================
-- 0096 — Custo do item vendido (CMV, lucro bruto e margem)
--
-- O custo de cada item é gravado NA HORA DA VENDA (o custo médio muda com as compras seguintes):
--   custo_unitario_item(item) = o consumo de estoque do item — o mesmo da baixa (pdv_consumo): kit → componentes;
--   produto que não controla estoque → insumos da ficha técnica; os demais → o próprio produto / linha da grade —
--   × o custo médio de cada produto consumido (sem custo médio, nunca comprado: o custo atual da precificação),
--   ÷ a quantidade do item. Sem consumo (sem controle de estoque e sem ficha): o custo do próprio produto.
--
-- Venda do PDV: gatilho antes de gravar/alterar vendas_pdv carimba `custo` em cada item de dados.itens — a função
-- da venda (registrar_venda_pdv / alterar_venda_pdv) não muda e continua numa ida ao banco.
-- OS: a API carimba os itens ao concluir (itens_com_custo), como a comissão.
-- =====================================================================================

create or replace function custo_unitario_item(p_item jsonb) returns numeric language plpgsql stable as $$
declare
  v_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_custo numeric;
begin
  -- Id que não é de produto (dado antigo ou digitado): custo 0, sem derrubar a gravação da venda
  if coalesce(p_item->>'produtoId', '') !~* v_uuid then
    return 0;
  end if;
  if coalesce(p_item->>'gradeId', '') <> '' and p_item->>'gradeId' !~* v_uuid then
    p_item := p_item - 'gradeId';
  end if;
  with consumo as (
    select c.quantidade, coalesce(g.custo_medio, g.custo_atual, ep.custo_medio, ep.custo_atual, 0) as custo
    from pdv_consumo(jsonb_build_array(p_item)) c
    join estoque_produtos ep on ep.id = c.produto_id
    left join estoque_produto_grade g on g.id = c.grade_id
  ),
  proprio as (
    select coalesce(g.custo_medio, g.custo_atual, ep.custo_medio, ep.custo_atual, 0) as custo
    from estoque_produtos ep
    left join estoque_produto_grade g on g.id = nullif(p_item->>'gradeId', '')::uuid
    where ep.id = (p_item->>'produtoId')::uuid
  )
  select round(
    case
      when exists (select 1 from consumo) and coalesce((p_item->>'quantidade')::numeric, 0) > 0
        then (select sum(quantidade * custo) from consumo) / (p_item->>'quantidade')::numeric
      else coalesce((select custo from proprio), 0)
    end,
    4)
    into v_custo;
  return v_custo;
end $$;

/* Os itens (produtoId, gradeId, quantidade…) com o `custo` unitário de hoje, na mesma ordem */
create or replace function itens_com_custo(p_itens jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(e.i || jsonb_build_object('custo', custo_unitario_item(e.i)) order by e.o), '[]'::jsonb)
  from jsonb_array_elements(coalesce(p_itens, '[]'::jsonb)) with ordinality as e(i, o)
$$;

/* Venda do PDV gravada ou alterada: o custo de hoje em cada item */
create or replace function vendas_pdv_custos() returns trigger language plpgsql as $$
begin
  if jsonb_typeof(new.dados -> 'itens') = 'array' then
    new.dados := jsonb_set(new.dados, '{itens}', itens_com_custo(new.dados -> 'itens'));
  end if;
  return new;
end $$;

drop trigger if exists vendas_pdv_custos on vendas_pdv;
create trigger vendas_pdv_custos before insert or update of dados on vendas_pdv
  for each row execute function vendas_pdv_custos();

select conceder_app();
