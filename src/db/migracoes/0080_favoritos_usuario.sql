-- =====================================================================================
-- 0080 — Favoritos do usuário
--
-- Antes os menus favoritos ficavam só no navegador (localStorage) e os relatórios favoritos nem eram guardados.
-- Agora são por usuário, no banco: acompanham o login em qualquer computador. `tipo` = 'menu' (chave = rota do
-- menu lateral) ou 'relatorio' (chave = nome do relatório). A ordem é a de inclusão (criado_em).
-- =====================================================================================

create table favoritos_usuario (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  usuario_id      uuid not null references usuarios (id) on delete cascade,
  tipo            text not null check (tipo in ('menu', 'relatorio')),
  chave           text not null check (length(chave) between 1 and 300),
  rotulo          text not null default '' check (length(rotulo) <= 200),
  unique (tenant_id, codigo),
  unique (tenant_id, usuario_id, tipo, chave)
);
select registrar_tabela_tenant('favoritos_usuario');

select conceder_app();
