-- =====================================================================================
-- 0031 — Frota de veículos do cliente (oficinas)
--
-- Com "Habilitar frota" nos dados da empresa, cada cliente pode ter veículos cadastrados.
-- Os campos de cada veículo são os campos personalizados da OS (tenants.os_campos): os valores ficam
-- em "valores" (chave = id do campo). Na OS, ao escolher o veículo, os campos são preenchidos.
-- =====================================================================================

alter table tenants add column habilitar_frota boolean not null default false;

create table pessoa_veiculos (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  pessoa_id       uuid not null references pessoas (id) on delete cascade,
  valores         jsonb not null default '{}'::jsonb,
  unique (tenant_id, codigo)
);
select registrar_tabela_tenant('pessoa_veiculos');
create index pessoa_veiculos_pessoa_idx on pessoa_veiculos (tenant_id, pessoa_id);

select conceder_app();
