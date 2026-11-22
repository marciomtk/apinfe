-- =====================================================================================
-- 0091 — Integrações da empresa (Loja de aplicativos, /integracoes)
--
-- Uma linha por aplicativo instalado (app = 'infinitepay', …):
--  * ativo: ligada ou desligada (desligar não apaga a configuração)
--  * config: opções do aplicativo (jsonb; cada aplicativo valida as suas na API)
--  * segredo_cifrado: credencial do aplicativo (ex.: chave de API da InfinitePay), cifrada com a CHAVE_CIFRAGEM
--    da API (AES-256-GCM, core/cifra.ts); nunca volta para o navegador
-- =====================================================================================

create table integracoes (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants (id) on delete cascade,
  codigo           bigint not null,
  criado_em        timestamptz not null default now(),
  atualizado_em    timestamptz not null default now(),
  criado_por       uuid,
  atualizado_por   uuid,
  app              text not null check (app ~ '^[a-z0-9-]{2,40}$'),
  ativo            boolean not null default true,
  config           jsonb not null default '{}'::jsonb,
  segredo_cifrado  text,
  unique (tenant_id, codigo),
  unique (tenant_id, app)
);
select registrar_tabela_tenant('integracoes');

select conceder_app();
