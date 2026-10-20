-- =====================================================================================
-- 0020 — Contas financeiras e formas de pagamento (por empresa)
--
-- Contas financeiras: onde o dinheiro está (conta corrente, caixinha, cartão de crédito…), com o saldo
-- inicial a partir de uma data. Duas contas de sistema servem a frente de caixa: "Caixa (gaveta)"
-- (o dinheiro físico do caixa) e "Cofre" (origem do suprimento e destino da sangria).
--
-- Formas de pagamento: cada uma aponta para a conta financeira onde o valor cai (vazio = conta padrão
-- da empresa) e para o meio de pagamento da NF-e/NFC-e (tPag), usado na emissão.
--
-- Toda empresa nova recebe os cadastros padrão (criar_financeiro_padrao), chamada pela API ao criar o
-- tenant; as empresas já existentes recebem aqui.
-- =====================================================================================

create table contas_financeiras (
  id                         uuid primary key default gen_random_uuid(),
  tenant_id                  uuid not null references tenants (id) on delete cascade,
  codigo                     bigint not null,
  criado_em                  timestamptz not null default now(),
  atualizado_em              timestamptz not null default now(),
  criado_por                 uuid,
  atualizado_por             uuid,
  tipo                       text not null check (tipo in ('corrente', 'caixinha', 'cartao', 'investimento', 'poupanca', 'recebimento', 'aplicacao', 'outras')),
  nome                       text not null,
  -- Conta de sistema da frente de caixa ('' = conta comum). Não se exclui nem muda de tipo.
  sistema                    text not null default '' check (sistema in ('', 'caixa', 'cofre')),
  padrao                     boolean not null default false,
  ativo                      boolean not null default true,
  banco                      text not null default '',
  agencia                    text not null default '',
  numero_conta               text not null default '',
  modalidade                 text not null default '' check (modalidade in ('', 'PJ', 'PF')),
  integracao                 text not null default 'manual' check (integracao in ('manual', 'automatica')),
  -- Saldo inicial: saldo final da conta no dia anterior ao início dos lançamentos
  inicio_lancamentos         date not null default current_date,
  saldo_inicial              numeric(15, 2) not null default 0,
  -- Cartão de crédito
  cartao_ultimos4            text not null default '',
  cartao_bandeira            text not null default '',
  cartao_emissor             text not null default '',
  cartao_conta_pagamento_id  uuid references contas_financeiras (id),
  cartao_dia_fechamento      smallint check (cartao_dia_fechamento between 1 and 31),
  cartao_dia_vencimento      smallint check (cartao_dia_vencimento between 1 and 31),
  -- Investimento / poupança / aplicação automática
  conta_vinculada_id         uuid references contas_financeiras (id),
  -- Conta de recebimento (Stone, PagSeguro…)
  empresa_recebimento        text not null default '',
  unique (tenant_id, codigo)
);
create unique index contas_financeiras_nome_uk on contas_financeiras (tenant_id, lower(nome));
-- Uma só conta padrão e uma só conta de cada tipo de sistema por empresa
create unique index contas_financeiras_padrao_uk on contas_financeiras (tenant_id) where padrao;
create unique index contas_financeiras_sistema_uk on contas_financeiras (tenant_id, sistema) where sistema <> '';
select registrar_tabela_tenant('contas_financeiras');

create table formas_pagamento (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants (id) on delete cascade,
  codigo               bigint not null,
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now(),
  criado_por           uuid,
  atualizado_por       uuid,
  nome                 text not null,
  -- Meio de pagamento da NF-e/NFC-e (tPag): 01 Dinheiro, 03 Cartão de crédito, 17 PIX…
  meio_nfe             text not null default '99' check (meio_nfe ~ '^\d{2}$'),
  -- Conta onde o valor cai; vazio = conta padrão da empresa
  conta_financeira_id  uuid references contas_financeiras (id),
  ativo                boolean not null default true,
  -- Criada pelo sistema: não se exclui (pode inativar, renomear e trocar a conta)
  sistema              boolean not null default false,
  ordem                integer not null default 0,
  unique (tenant_id, codigo)
);
create unique index formas_pagamento_nome_uk on formas_pagamento (tenant_id, lower(nome));
create index formas_pagamento_conta_idx on formas_pagamento (conta_financeira_id);
select registrar_tabela_tenant('formas_pagamento');

/*
 * Cadastros financeiros padrão de uma empresa (idempotente: só cria o que falta).
 * Roda no contexto da plataforma (criação do tenant) ou do próprio tenant.
 */
create or replace function criar_financeiro_padrao(p_tenant uuid) returns void language plpgsql as $$
declare
  v_caixa uuid;
begin
  if not exists (select 1 from contas_financeiras where tenant_id = p_tenant and padrao) then
    insert into contas_financeiras (tenant_id, tipo, nome, padrao)
    select p_tenant, 'corrente', 'Conta padrão', true
    where not exists (select 1 from contas_financeiras where tenant_id = p_tenant and lower(nome) = 'conta padrão');
  end if;
  insert into contas_financeiras (tenant_id, tipo, nome, sistema)
  select p_tenant, 'caixinha', 'Caixa (gaveta)', 'caixa'
  where not exists (select 1 from contas_financeiras where tenant_id = p_tenant and sistema = 'caixa');
  insert into contas_financeiras (tenant_id, tipo, nome, sistema)
  select p_tenant, 'caixinha', 'Cofre', 'cofre'
  where not exists (select 1 from contas_financeiras where tenant_id = p_tenant and sistema = 'cofre');

  select id into v_caixa from contas_financeiras where tenant_id = p_tenant and sistema = 'caixa';

  insert into formas_pagamento (tenant_id, nome, meio_nfe, conta_financeira_id, sistema, ordem)
  select p_tenant, f.nome, f.meio, case when f.meio = '01' then v_caixa end, true, f.ordem
  from (values
    ('Dinheiro', '01', 1),
    ('Pix', '17', 2),
    ('Cartão de Crédito', '03', 3),
    ('Cartão de Débito', '04', 4),
    ('Boleto bancário', '15', 5),
    ('Transferência Bancária', '18', 6),
    ('Depósito Bancário', '16', 7),
    ('Cheque', '02', 8),
    ('Crédito da Loja', '05', 9),
    ('Cartão de Crédito via Link', '03', 10),
    ('Carteira Digital', '18', 11),
    ('Débito Automático', '99', 12),
    ('Vale Alimentação', '10', 13),
    ('Vale Refeição', '11', 14),
    ('Vale Presente', '12', 15),
    ('Vale Combustível', '13', 16),
    ('Programa de Fidelidade', '19', 17),
    ('Cashback', '19', 18),
    ('Crédito Virtual', '19', 19),
    ('Sem Pagamento', '90', 20),
    ('Outros', '99', 21)
  ) as f(nome, meio, ordem)
  where not exists (select 1 from formas_pagamento fp where fp.tenant_id = p_tenant and lower(fp.nome) = lower(f.nome));
end $$;

-- Empresas já cadastradas
select set_config('app.plataforma', 'on', true);
select criar_financeiro_padrao(id) from tenants;

select conceder_app();
