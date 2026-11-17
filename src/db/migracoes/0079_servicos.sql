-- =====================================================================================
-- 0079 — Cadastro de serviços
--
-- Antes ficava só no navegador (localStorage). Os serviços entram nas ordens de serviço e nos orçamentos (que
-- guardam nome e valor no item: excluir o serviço não mexe nas OS). "Tomado" = contratado de terceiros (não
-- aparece na OS). `codigo` = sequencial da empresa (trigger padrão); `codigo_interno` = livre, do usuário.
-- =====================================================================================

create table servicos (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  descricao       text not null check (length(trim(descricao)) between 1 and 100),
  codigo_interno  text not null default '',
  tipo            text not null default 'prestado' check (tipo in ('prestado', 'tomado', 'prestado_tomado')),
  valor           numeric(14, 2) not null default 0 check (valor >= 0),
  custo           numeric(14, 2) not null default 0 check (custo >= 0),
  ativo           boolean not null default true,
  unique (tenant_id, codigo)
);
create index servicos_descricao_idx on servicos (tenant_id, lower(descricao));
select registrar_tabela_tenant('servicos');

select conceder_app();
