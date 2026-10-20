-- =====================================================================================
-- 0004 — Pessoas (clientes, fornecedores e transportadoras)
-- Módulo de referência: copie este formato para as próximas tabelas de tenant.
-- =====================================================================================

create table pessoas (
  -- Colunas padrão de tabela de tenant ---------------------------------------
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id) on delete cascade,
  codigo              bigint not null,
  criado_em           timestamptz not null default now(),
  atualizado_em       timestamptz not null default now(),
  criado_por          uuid,
  atualizado_por      uuid,
  -- Colunas do módulo ---------------------------------------------------------
  tipo_pessoa         text not null default 'juridica' check (tipo_pessoa in ('juridica', 'fisica', 'estrangeira')),
  documento           text not null default '',
  nome                text not null,
  razao_social        text not null default '',
  cliente             boolean not null default false,
  fornecedor          boolean not null default false,
  transportadora      boolean not null default false,
  email               text not null default '',
  telefone            text not null default '',
  inscricao_estadual  text not null default '',
  cep                 text not null default '',
  logradouro          text not null default '',
  numero              text not null default '',
  complemento         text not null default '',
  bairro              text not null default '',
  cidade              text not null default '',
  uf                  text not null default '',
  observacoes         text not null default '',
  ativo               boolean not null default true,
  unique (tenant_id, codigo),
  check (cliente or fornecedor or transportadora)
);
-- Índices de tenant sempre começam por tenant_id
create unique index pessoas_documento_uk on pessoas (tenant_id, documento) where documento <> '';
create index pessoas_nome_idx on pessoas (tenant_id, lower(nome));
select registrar_tabela_tenant('pessoas');

select conceder_app();
