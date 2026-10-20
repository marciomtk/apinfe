-- =====================================================================================
-- 0011 — Integração com a Cora (boletos) e cobranças dos clientes
--
-- integracao_cora: credenciais da Integração Direta (mTLS). Um registro só (id = 1).
--   A chave privada fica criptografada (AES-256-GCM, chave no .env da API); só a plataforma acessa.
--   Sem log automático: a API registra as trocas no log sem nenhum segredo.
-- cobrancas: boletos emitidos para cada cliente (tabela de tenant: o cliente poderá ver os dele no ERP).
-- =====================================================================================

create table integracao_cora (
  id                    smallint primary key default 1 check (id = 1),
  ambiente              text not null check (ambiente in ('stage', 'producao')),
  client_id             text not null,
  certificado           text not null,          -- PEM público (não é segredo)
  chave_privada_cifrada text not null,          -- ver core/cifra.ts
  certificado_validade  timestamptz,
  multa_percentual      numeric(5, 2) not null default 2 check (multa_percentual between 0 and 100),
  juros_mensal          numeric(5, 2) not null default 1 check (juros_mensal between 0 and 100),
  atualizado_em         timestamptz not null default now(),
  atualizado_por        uuid
);
alter table integracao_cora enable row level security;
alter table integracao_cora force row level security;
create policy somente_plataforma on integracao_cora using (app_plataforma()) with check (app_plataforma());

create table cobrancas (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  contrato_id     uuid references contratos (id) on delete set null,
  gateway         text not null default 'cora',
  gateway_id      text not null,                 -- id da fatura na Cora (inv_…)
  ambiente        text not null check (ambiente in ('stage', 'producao')),
  descricao       text not null default '',
  valor           numeric(12, 2) not null check (valor >= 5),
  vencimento      date not null,
  situacao        text not null default 'aberto' check (situacao in ('aberto', 'pago', 'atrasado', 'cancelado')),
  url_boleto      text not null default '',
  linha_digitavel text not null default '',
  pix_copia_cola  text not null default '',
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  unique (tenant_id, codigo)
);
create unique index cobrancas_gateway_uk on cobrancas (gateway, gateway_id);
create index cobrancas_tenant_idx on cobrancas (tenant_id, vencimento desc);
select registrar_tabela_tenant('cobrancas');

select conceder_app();
