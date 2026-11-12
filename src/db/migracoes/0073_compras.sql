-- =====================================================================================
-- 0073 — Compras na API (antes ficavam só no navegador)
--
-- Mesmo esquema da OS (0044): colunas próprias para o que tem regra, busca ou ordenação (número, tipo de movimento,
-- fornecedor, NF/chave, datas, total, conta a pagar) e o resto da compra (itens, transporte, observações…) em
-- `dados`. O id é o que o front gerava. Número por empresa (sequência 'compra'), único; a chave da NF-e também
-- (a mesma nota não entra duas vezes).
-- =====================================================================================

create table compras (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants (id) on delete cascade,
  codigo            bigint not null,
  criado_em         timestamptz not null default now(),
  atualizado_em     timestamptz not null default now(),
  criado_por        uuid,
  atualizado_por    uuid,
  numero            integer not null check (numero > 0),
  movimento         text not null default 'compra' check (movimento in ('cotacao', 'pedido', 'compra')),
  tipo_compra       text not null default 'produtos',
  fornecedor_id     uuid references pessoas (id) on delete set null,
  fornecedor_nome   text not null default '',
  nf                text not null default '',
  referencia        text not null default '',
  chave_nfe         text,
  data_compra       date not null,
  data_recebimento  date,
  total             numeric(15, 2) not null default 0,
  -- Conta a pagar gerada ("Gerar contas a pagar")
  despesa_id        uuid references lancamentos (id) on delete set null,
  dados             jsonb not null default '{}',
  unique (tenant_id, codigo),
  unique (tenant_id, numero)
);
create unique index compras_chave_nfe_uk on compras (tenant_id, chave_nfe) where chave_nfe is not null;
create index compras_movimento_idx on compras (tenant_id, movimento);
create index compras_criado_idx on compras (tenant_id, criado_em);
create index compras_fornecedor_idx on compras (fornecedor_id);
select registrar_tabela_tenant('compras');

select conceder_app();
