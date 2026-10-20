-- =====================================================================================
-- 0033 — Transferências entre contas financeiras
--
-- Dinheiro que muda de conta sem ser receita nem despesa (não entra na DRE): sai de uma conta e
-- entra em outra no mesmo dia. No extrato aparecem como "Transferência de Saída" e "de Entrada".
--
-- Por enquanto são geradas pelo caixa: suprimento (conta de origem → gaveta do caixa) e sangria
-- (gaveta → conta de destino), inclusive os automáticos da abertura. Excluir o movimento do caixa
-- exclui a transferência (caixa_movimento_id ... on delete cascade).
-- =====================================================================================

create table transferencias (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id) on delete cascade,
  codigo              bigint not null,
  criado_em           timestamptz not null default now(),
  atualizado_em       timestamptz not null default now(),
  criado_por          uuid,
  atualizado_por      uuid,
  data                date not null,
  conta_origem_id     uuid not null references contas_financeiras (id),
  conta_destino_id    uuid not null references contas_financeiras (id),
  valor               numeric(15, 2) not null check (valor > 0),
  descricao           text not null,
  observacao          text not null default '',
  caixa_movimento_id  uuid references caixa_movimentos (id) on delete cascade,
  check (conta_origem_id <> conta_destino_id),
  unique (tenant_id, codigo)
);
select registrar_tabela_tenant('transferencias');
create index transferencias_data_idx on transferencias (tenant_id, data);
create unique index transferencias_caixa_mov_uk on transferencias (caixa_movimento_id) where caixa_movimento_id is not null;

-- Suprimentos e sangrias já registrados viram transferências (data no fuso de Brasília).
-- Contexto da plataforma: grava em todas as empresas (RLS); o código sequencial vem do gatilho do tenant.
select set_config('app.plataforma', 'on', true);
insert into transferencias (tenant_id, criado_por, data, conta_origem_id, conta_destino_id, valor, descricao, observacao, caixa_movimento_id)
select
  m.tenant_id,
  m.criado_por,
  (m.data at time zone 'America/Sao_Paulo')::date,
  case when m.tipo = 'suprimento' then m.conta_id else s.conta_id end,
  case when m.tipo = 'suprimento' then s.conta_id else m.conta_id end,
  m.valor,
  m.descricao,
  m.observacao,
  m.id
from caixa_movimentos m
join caixa_sessoes s on s.id = m.sessao_id
where m.tipo in ('suprimento', 'sangria') and m.conta_id is not null and m.conta_id <> s.conta_id and m.valor > 0
order by m.data, m.codigo;

select conceder_app();
