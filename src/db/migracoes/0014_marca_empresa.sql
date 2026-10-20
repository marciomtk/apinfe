-- =====================================================================================
-- 0014 — Marca (logo) da empresa, exibida na barra superior do ERP
--
-- PNG já recortado e reduzido no navegador (quadrado, até 512 px). Fica fora de tenants e sem o log
-- automático (o trigger guardaria a imagem inteira a cada troca): a API registra no log só "marca alterada".
-- Por isso a coluna é empresa_id (não tenant_id): o isolamento vem da política abaixo, igual à das tabelas
-- de tenant, mas sem exigir o log por linha.
-- =====================================================================================

create table empresas_marca (
  empresa_id     uuid primary key references tenants (id) on delete cascade,
  imagem         bytea not null,
  tipo           text not null default 'image/png' check (tipo in ('image/png')),
  atualizado_em  timestamptz not null default now(),
  atualizado_por uuid
);

alter table empresas_marca enable row level security;
alter table empresas_marca force row level security;
create policy empresa_isolamento on empresas_marca
  using (empresa_id = app_tenant_id() or app_plataforma())
  with check (empresa_id = app_tenant_id() or app_plataforma());

select conceder_app();
