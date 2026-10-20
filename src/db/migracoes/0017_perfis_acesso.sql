-- =====================================================================================
-- 0017 — Perfis de acesso dos usuários do ERP (permissões por perfil) e preferências do usuário
--
-- Cada empresa tem os seus perfis (o "Administrador" tem tudo e não se edita). Os perfis padrão são
-- criados pela API na primeira vez que a empresa abre a tela de usuários, com o administrador já
-- vinculado ao perfil Administrador. usuarios.perfil ('administrador' | 'usuario') continua valendo
-- para as rotas que exigem administrador e acompanha o perfil escolhido.
-- =====================================================================================

create table perfis_acesso (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants (id) on delete cascade,
  codigo         bigint not null,
  nome           text not null,
  administrador  boolean not null default false,
  permissoes     text[] not null default '{}',
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz not null default now(),
  criado_por     uuid,
  atualizado_por uuid,
  unique (tenant_id, codigo)
);
create unique index perfis_acesso_nome_uk on perfis_acesso (tenant_id, lower(nome));
select registrar_tabela_tenant('perfis_acesso');

alter table usuarios
  add column perfil_acesso_id uuid references perfis_acesso (id),
  add column notificacoes     boolean not null default true;
create index usuarios_perfil_acesso_idx on usuarios (perfil_acesso_id);

select conceder_app();
