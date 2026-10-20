-- =====================================================================================
-- 0044 — Ordens de serviço na API (antes ficavam só no navegador)
--
-- Colunas próprias para o que tem regra ou busca (número, situação, cliente, datas, conta a receber); o resto
-- da OS (itens, campos personalizados, pagamentos, observações…) fica em `dados`. O id é o mesmo que o front
-- gerava: a conta a receber da OS usa esse id como origem (lancamentos via caixa_movimentos.origem_id).
-- Número por empresa (sequência 'ordem_servico'), único.
-- =====================================================================================

create table ordens_servico (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  numero          integer not null check (numero > 0),
  situacao        text not null default 'aberta' check (situacao in ('aberta', 'andamento', 'concluida', 'cancelada')),
  cliente_id      uuid references pessoas (id) on delete set null,
  data_inicio     date not null,
  data_conclusao  date,
  -- Conta a receber da OS (criada no 1º pagamento)
  receita_id      uuid references lancamentos (id) on delete set null,
  dados           jsonb not null default '{}',
  unique (tenant_id, codigo),
  unique (tenant_id, numero)
);
create index ordens_servico_situacao_idx on ordens_servico (tenant_id, situacao);
create index ordens_servico_cliente_idx on ordens_servico (cliente_id);
select registrar_tabela_tenant('ordens_servico');

select conceder_app();
