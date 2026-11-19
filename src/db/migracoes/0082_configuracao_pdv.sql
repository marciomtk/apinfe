-- =====================================================================================
-- 0082 — Configurações da frente de caixa (PDV) da empresa
--
-- Uma linha por empresa (sem linha = padrão: não altera valor, vendedor = usuário logado, sem cliente padrão).
--  * permitir_alterar_valor: no PDV, o lápis do item também deixa trocar o valor unitário
--  * vendedor_padrao_id: usuário que já vem como vendedor em toda venda (null = o usuário logado)
--  * cliente_padrao_id: cliente que já vem preenchido em toda venda (ex.: "Consumidor final")
-- =====================================================================================

create table configuracao_pdv (
  id                      uuid primary key default gen_random_uuid(),
  tenant_id               uuid not null references tenants (id) on delete cascade,
  codigo                  bigint not null,
  criado_em               timestamptz not null default now(),
  atualizado_em           timestamptz not null default now(),
  criado_por              uuid,
  atualizado_por          uuid,
  permitir_alterar_valor  boolean not null default false,
  vendedor_padrao_id      uuid references usuarios (id) on delete set null,
  cliente_padrao_id       uuid references pessoas (id) on delete set null,
  unique (tenant_id, codigo),
  unique (tenant_id)
);
select registrar_tabela_tenant('configuracao_pdv');

select conceder_app();
