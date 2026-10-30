-- =====================================================================================
-- 0059 — Grade do produto com variação acertada e ficha técnica por variação
--
-- Acerto: a 0057 foi reescrita depois de aplicada em bancos que já existiam. Nesses bancos ficou o desenho
-- antigo (variação = produto filho, com pai_id/opcao1_id/opcao2_id em estoque_produtos) e não existe a
-- estoque_produto_grade. Aqui a grade é criada se faltar e as colunas antigas saem (o desenho antigo nunca
-- gravou produto: as tabelas de produto estavam vazias). Num banco novo (0057 atual) só entra a ficha.
--
-- Ficha por variação: cada linha da grade (ex.: MILKSHAKE MORANGO - 300 ML e - 500 ML) tem a sua ficha
-- técnica, com os insumos e quantidades daquele tamanho/sabor. Ela dá o custo da linha e, quando o produto
-- não controla estoque, o que sai na venda daquela variação. null = a linha não tem ficha.
-- =====================================================================================

create table if not exists estoque_produto_grade (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             uuid not null references tenants (id) on delete cascade,
  codigo                bigint not null,
  criado_em             timestamptz not null default now(),
  atualizado_em         timestamptz not null default now(),
  criado_por            uuid,
  atualizado_por        uuid,
  produto_id            uuid not null references estoque_produtos (id) on delete cascade,
  opcao1_id             uuid not null references estoque_variacao_opcoes (id) on delete restrict,
  opcao2_id             uuid references estoque_variacao_opcoes (id) on delete restrict,
  ean                   text not null default '',
  custo_atual           numeric(14, 4),
  valor                 numeric(14, 2) not null default 0,
  valor_manual          boolean not null default false,
  estoque               numeric(14, 3) not null default 0,
  custo_medio           numeric(14, 4),
  custo_ultima_compra   numeric(14, 4),
  ativo                 boolean not null default true,
  unique (tenant_id, codigo)
);
create unique index if not exists estoque_produto_grade_combinacao_uk
  on estoque_produto_grade (produto_id, opcao1_id, coalesce(opcao2_id, '00000000-0000-0000-0000-000000000000'::uuid));
-- Reaplicar é seguro: refaz a política de isolamento e os gatilhos da tabela
select registrar_tabela_tenant('estoque_produto_grade');

alter table estoque_produto_grade add column if not exists ficha_tecnica jsonb;

-- Desenho antigo (variação como produto filho): sai
alter table estoque_produtos drop column if exists pai_id, drop column if exists opcao1_id, drop column if exists opcao2_id;

select conceder_app();
