-- =====================================================================================
-- 0072 — Conversões de unidade de medida da empresa (cadastro global)
--
-- "1 Caixa (CX) = 12 Unidade (UN)": a conversão é da empresa, não do produto. O combo de conversão da compra
-- lista todas; o produto guarda só o histórico (estoque_produtos.conversoes = as que ele já usou, e o vínculo
-- com o fornecedor), que serve para a próxima compra já vir com a conversão escolhida.
-- =====================================================================================

create table estoque_conversoes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  unidade_compra  text not null,
  fator           numeric(15, 4) not null check (fator > 0),
  unidade_venda   text not null,
  unique (tenant_id, codigo)
);
create unique index estoque_conversoes_uk on estoque_conversoes (tenant_id, lower(unidade_compra), fator, lower(unidade_venda));
select registrar_tabela_tenant('estoque_conversoes');

-- As que os produtos já têm entram no cadastro
select set_config('app.plataforma', 'on', true);
insert into estoque_conversoes (tenant_id, unidade_compra, fator, unidade_venda)
select distinct p.tenant_id, e->>'unidadeCompra', (e->>'fator')::numeric, coalesce(nullif(p.unidade, ''), 'Unidade (UN)')
from estoque_produtos p, jsonb_array_elements(p.conversoes) e
where coalesce(e->>'unidadeCompra', '') <> '' and (e->>'fator')::numeric > 0
on conflict do nothing;

select conceder_app();
