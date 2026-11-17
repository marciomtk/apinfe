-- =====================================================================================
-- 0078 — Orçamentos de serviço
--
-- Réplica da ordem de serviço (mesmos itens, campos personalizados, desconto e observações), mas sem
-- faturamento nem baixa de estoque. O orçamento aprovado vira OS: a tela da OS abre já preenchida e, ao
-- gravar, o orçamento fica "convertido" com o vínculo (os_id; some se a OS for excluída).
-- Colunas próprias para o que tem regra ou busca; o resto em `dados`. Número por empresa
-- (sequência 'orcamento_servico'), único.
-- =====================================================================================

create table orcamentos_servico (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  numero          integer not null check (numero > 0),
  situacao        text not null default 'aberto' check (situacao in ('aberto', 'aprovado', 'recusado', 'convertido')),
  cliente_id      uuid references pessoas (id) on delete set null,
  data            date not null,
  validade        date,
  -- OS gerada a partir do orçamento
  os_id           uuid references ordens_servico (id) on delete set null,
  dados           jsonb not null default '{}',
  unique (tenant_id, codigo),
  unique (tenant_id, numero)
);
create index orcamentos_servico_situacao_idx on orcamentos_servico (tenant_id, situacao);
create index orcamentos_servico_cliente_idx on orcamentos_servico (cliente_id);
select registrar_tabela_tenant('orcamentos_servico');

select conceder_app();
