-- =====================================================================================
-- 0024 — Centros de custo e lançamentos financeiros (contas a pagar e a receber)
--
-- Lançamento (despesa ou receita) → parcelas → baixas. A parcela guarda o valor ORIGINAL e cada
-- pagamento/recebimento é uma baixa (data, valor, juros, multa, desconto, conta, forma). Pagamento parcial
-- = baixa menor que o saldo: a parcela fica "parcial" e o restante em aberto. Estornar = remover a baixa.
-- Situação (calculada): em aberto · parcial · pago (soma das baixas >= valor da parcela).
-- Rateio: a categoria/centro de custo do lançamento dividido em linhas (a soma das linhas = valor).
-- =====================================================================================

create table centros_custo (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  nome            text not null,
  -- Código livre digitado pela empresa (ex.: "ADM-01"); "codigo" é o sequencial do sistema
  codigo_centro   text not null default '',
  ativo           boolean not null default true,
  unique (tenant_id, codigo)
);
create unique index centros_custo_nome_uk on centros_custo (tenant_id, lower(nome));
select registrar_tabela_tenant('centros_custo');

create table lancamentos (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants (id) on delete cascade,
  codigo               bigint not null,
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now(),
  criado_por           uuid,
  atualizado_por       uuid,
  tipo                 text not null check (tipo in ('despesa', 'receita')),
  pessoa_id            uuid references pessoas (id),
  competencia          date not null,
  descricao            text not null,
  valor                numeric(15, 2) not null check (valor > 0),
  categoria_id         uuid references categorias_financeiras (id),
  centro_id            uuid references centros_custo (id) on delete set null,
  rateio               boolean not null default false,
  codigo_referencia    text not null default '',
  repetir              boolean not null default false,
  -- { cada, frequencia: dia|semana|mes|ano, ocorrencias, diaCobranca }
  recorrencia          jsonb,
  parcelamento         smallint not null default 0,   -- 0 = à vista
  intervalo_dias       smallint not null default 30,
  forma_pagamento_id   uuid references formas_pagamento (id),
  conta_id             uuid references contas_financeiras (id),
  observacoes          text not null default '',
  -- Metadados dos anexos (os arquivos ainda não são enviados à API)
  anexos               jsonb not null default '[]',
  -- De onde veio: digitado, gerado por compra ou por ordem de serviço
  origem               text not null default 'manual' check (origem in ('manual', 'compra', 'ordem_servico', 'importacao')),
  unique (tenant_id, codigo)
);
create index lancamentos_tipo_idx on lancamentos (tenant_id, tipo);
create index lancamentos_pessoa_idx on lancamentos (pessoa_id);
select registrar_tabela_tenant('lancamentos');

create table lancamento_rateios (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  lancamento_id   uuid not null references lancamentos (id) on delete cascade,
  ordem           smallint not null,
  categoria_id    uuid not null references categorias_financeiras (id),
  centro_id       uuid references centros_custo (id) on delete set null,
  valor           numeric(15, 2) not null check (valor >= 0),
  unique (tenant_id, codigo)
);
create index lancamento_rateios_lanc_idx on lancamento_rateios (lancamento_id);
select registrar_tabela_tenant('lancamento_rateios');

create table lancamento_parcelas (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants (id) on delete cascade,
  codigo               bigint not null,
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now(),
  criado_por           uuid,
  atualizado_por       uuid,
  lancamento_id        uuid not null references lancamentos (id) on delete cascade,
  numero               smallint not null check (numero > 0),
  vencimento           date not null,
  -- Previsão de pagamento (coluna "Pagamento" da lista); por padrão igual ao vencimento
  previsao             date not null,
  valor                numeric(15, 2) not null check (valor >= 0),
  agendado             boolean not null default false,
  -- Sobrescrevem as do lançamento só nesta parcela
  forma_pagamento_id   uuid references formas_pagamento (id),
  conta_id             uuid references contas_financeiras (id),
  descricao            text,
  observacoes          text not null default '',
  anexos               jsonb not null default '[]',
  unique (tenant_id, codigo),
  unique (lancamento_id, numero)
);
create index lancamento_parcelas_venc_idx on lancamento_parcelas (tenant_id, vencimento);
select registrar_tabela_tenant('lancamento_parcelas');

create table parcela_baixas (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants (id) on delete cascade,
  codigo               bigint not null,
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now(),
  criado_por           uuid,
  atualizado_por       uuid,
  parcela_id           uuid not null references lancamento_parcelas (id) on delete cascade,
  data                 date not null,
  -- Valor que abate a parcela (sem juros/multa/desconto)
  valor                numeric(15, 2) not null check (valor > 0),
  juros                numeric(15, 2) not null default 0 check (juros >= 0),
  multa                numeric(15, 2) not null default 0 check (multa >= 0),
  desconto             numeric(15, 2) not null default 0 check (desconto >= 0),
  conta_id             uuid not null references contas_financeiras (id),
  forma_pagamento_id   uuid references formas_pagamento (id),
  unique (tenant_id, codigo)
);
create index parcela_baixas_parcela_idx on parcela_baixas (parcela_id);
create index parcela_baixas_data_idx on parcela_baixas (tenant_id, data);
select registrar_tabela_tenant('parcela_baixas');

select conceder_app();
