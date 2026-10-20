-- =====================================================================================
-- 0032 — Frente de caixa: caixas, aberturas (sessões) e movimentos
--
-- Um caixa é uma conta financeira do tipo "caixinha" marcada como caixa da frente de caixa
-- (contas_financeiras.frente_caixa). Toda empresa já tem um: a conta de sistema "Caixa (gaveta)".
-- Outras caixinhas podem virar caixas (ex.: "PDV 2"); cada caixa tem a sua abertura e a sua gaveta.
--
-- Usuários do caixa (conta_caixa_usuarios): quem pode abrir, operar e fechar aquele caixa.
-- Sem nenhum usuário vinculado, qualquer usuário da empresa pode operar o caixa.
--
-- Sessão (caixa_sessoes): uma abertura do caixa até o fechamento. Só uma sessão aberta por caixa.
-- Movimentos (caixa_movimentos): abertura, suprimento, sangria, vendas do PDV e recebimentos
-- (ex.: OS faturada à vista). "grupo" é a forma resumida (dinheiro, crédito, débito, Pix, outros):
-- só o dinheiro mexe na gaveta.
-- =====================================================================================

alter table contas_financeiras add column frente_caixa boolean not null default false;
update contas_financeiras set frente_caixa = true where sistema = 'caixa';

-- A conta de sistema "Caixa (gaveta)" é sempre caixa e o "Cofre" nunca (inclusive nas empresas novas)
create or replace function contas_financeiras_caixa_sistema() returns trigger language plpgsql as $$
begin
  if new.sistema = 'caixa' then new.frente_caixa := true; end if;
  if new.sistema = 'cofre' then new.frente_caixa := false; end if;
  return new;
end $$;
create trigger contas_financeiras_caixa_sistema before insert or update on contas_financeiras
  for each row execute function contas_financeiras_caixa_sistema();

create table conta_caixa_usuarios (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  conta_id        uuid not null references contas_financeiras (id) on delete cascade,
  usuario_id      uuid not null references usuarios (id) on delete cascade,
  unique (tenant_id, codigo),
  unique (conta_id, usuario_id)
);
select registrar_tabela_tenant('conta_caixa_usuarios');

create table caixa_sessoes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  conta_id        uuid not null references contas_financeiras (id),
  aberta_em       timestamptz not null default now(),
  aberta_por      uuid references usuarios (id) on delete set null,
  -- Valor na gaveta no fechamento anterior (saldo inicial desta sessão)
  valor_inicial   numeric(15, 2) not null default 0,
  fechada_em      timestamptz,
  fechada_por     uuid references usuarios (id) on delete set null,
  -- Valor contado na gaveta ao fechar e o calculado pelo sistema
  conferido       numeric(15, 2),
  sistema         numeric(15, 2),
  unique (tenant_id, codigo)
);
select registrar_tabela_tenant('caixa_sessoes');
-- Um caixa só tem uma abertura em andamento
create unique index caixa_sessoes_aberta_uk on caixa_sessoes (conta_id) where fechada_em is null;
create index caixa_sessoes_conta_idx on caixa_sessoes (tenant_id, conta_id, aberta_em desc);

create table caixa_movimentos (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id) on delete cascade,
  codigo              bigint not null,
  criado_em           timestamptz not null default now(),
  atualizado_em       timestamptz not null default now(),
  criado_por          uuid,
  atualizado_por      uuid,
  sessao_id           uuid not null references caixa_sessoes (id) on delete cascade,
  data                timestamptz not null default now(),
  tipo                text not null check (tipo in ('abertura', 'suprimento', 'sangria', 'venda', 'recebimento')),
  grupo               text not null default 'dinheiro' check (grupo in ('dinheiro', 'credito', 'debito', 'pix', 'outros')),
  descricao           text not null,
  observacao          text not null default '',
  valor               numeric(15, 2) not null check (valor >= 0),
  forma_pagamento_id  uuid references formas_pagamento (id) on delete set null,
  -- Conta de origem (suprimento) ou destino (sangria) do dinheiro
  conta_id            uuid references contas_financeiras (id) on delete set null,
  -- De onde veio: venda do PDV, ordem de serviço…
  origem              text not null default 'manual' check (origem in ('manual', 'pdv', 'ordem_servico')),
  origem_id           text not null default '',
  lancamento_id       uuid references lancamentos (id) on delete set null,
  unique (tenant_id, codigo)
);
select registrar_tabela_tenant('caixa_movimentos');
create index caixa_movimentos_sessao_idx on caixa_movimentos (sessao_id, data);
create index caixa_movimentos_lancamento_idx on caixa_movimentos (lancamento_id);

select conceder_app();
