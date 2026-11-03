-- =====================================================================================
-- 0061 — Movimentações manuais de estoque
--
-- Saem do navegador e passam a ficar na API: a movimentação é a origem do saldo (o cadastro não dá saldo
-- inicial). Uma linha por produto movimentado; as linhas salvas juntas na mesma "Nova movimentação"
-- (ex.: um balanço) dividem o grupo_id e a data/descrição, e cada uma tem o tipo dela:
--   entrada / saida — soma ou tira `quantidade` do saldo do produto (ou da linha da grade, grade_id)
--   ajuste          — troca o custo médio (guarda o anterior para desfazer ao editar/excluir)
-- Gravar, editar e excluir aplicam/desfazem o efeito no saldo na mesma transação. Produto com movimentação
-- não pode ser excluído (FK restrict; a API confere antes para dar a mensagem).
-- =====================================================================================

create table estoque_movimentacoes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  grupo_id        uuid not null,
  tipo            text not null check (tipo in ('entrada', 'saida', 'ajuste')),
  data            date not null,
  descricao       text not null default '',
  produto_id      uuid not null references estoque_produtos (id) on delete restrict,
  grade_id        uuid references estoque_produto_grade (id) on delete restrict,
  quantidade      numeric(14, 3) not null default 0,
  custo_anterior  numeric(14, 4),
  custo_novo      numeric(14, 4),
  unique (tenant_id, codigo)
);
create index estoque_movimentacoes_data_ix on estoque_movimentacoes (tenant_id, data);
create index estoque_movimentacoes_produto_ix on estoque_movimentacoes (produto_id);
select registrar_tabela_tenant('estoque_movimentacoes');

select conceder_app();
