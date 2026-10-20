-- =====================================================================================
-- 0015 — Avatar (foto de perfil) do usuário do ERP
--
-- PNG redondo recortado e reduzido no navegador (128 px). Mesmo desenho da marca da empresa (0014):
-- tabela própria, sem o log automático (guardaria a imagem a cada troca) e isolada pela empresa.
-- =====================================================================================

create table usuarios_avatar (
  usuario_id    uuid primary key references usuarios (id) on delete cascade,
  empresa_id    uuid not null references tenants (id) on delete cascade,
  imagem        bytea not null,
  atualizado_em timestamptz not null default now()
);
create index usuarios_avatar_empresa_idx on usuarios_avatar (empresa_id);

alter table usuarios_avatar enable row level security;
alter table usuarios_avatar force row level security;
create policy empresa_isolamento on usuarios_avatar
  using (empresa_id = app_tenant_id() or app_plataforma())
  with check (empresa_id = app_tenant_id() or app_plataforma());

select conceder_app();
