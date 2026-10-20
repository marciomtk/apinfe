-- =====================================================================================
-- 0003 — Usuários do ERP (de cada tenant)
-- O primeiro usuário é criado junto com o tenant (perfil administrador) e recebe um
-- convite para definir a senha.
-- =====================================================================================

create table usuarios (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id) on delete cascade,
  codigo              bigint not null,
  nome                text not null,
  -- Login: único no sistema todo (o e-mail identifica o tenant no login)
  email               text not null check (email = lower(email)),
  cpf                 text not null default '',
  celular             text not null default '',
  perfil              text not null default 'usuario' check (perfil in ('administrador', 'usuario')),
  senha_hash          text,                -- null = convite ainda não aceito
  convite_token_hash  text,
  convite_expira_em   timestamptz,
  ativo               boolean not null default true,
  criado_em           timestamptz not null default now(),
  atualizado_em       timestamptz not null default now(),
  criado_por          uuid,
  atualizado_por      uuid,
  unique (tenant_id, codigo)
);
create unique index usuarios_email_uk on usuarios (email);
create index usuarios_tenant_idx on usuarios (tenant_id);
select registrar_tabela_tenant('usuarios');

select conceder_app();
