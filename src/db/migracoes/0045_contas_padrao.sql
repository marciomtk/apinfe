-- =====================================================================================
-- 0045 — Contas padrão por operação
--
-- Em vez de uma regra solta em cada tela, a empresa escolhe a conta de cada operação automática:
--   recebimentos  receitas e formas de pagamento sem conta própria (é a conta marcada como "padrão")
--   pagamentos    despesas
--   suprimento    origem do suprimento do caixa (e do ajuste da abertura)
--   sangria       destino da sangria e da retirada no fechamento do caixa
-- Começa com o que valia antes: recebimentos/pagamentos = conta padrão; suprimento/sangria = Cofre.
-- =====================================================================================

create table contas_padrao (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  operacao        text not null check (operacao in ('recebimentos', 'pagamentos', 'suprimento', 'sangria')),
  conta_id        uuid references contas_financeiras (id) on delete set null,
  unique (tenant_id, codigo),
  unique (tenant_id, operacao)
);
select registrar_tabela_tenant('contas_padrao');

/* Contas padrão iniciais de uma empresa (idempotente: só preenche o que falta) */
create or replace function criar_contas_padrao(p_tenant uuid) returns void language plpgsql as $$
declare
  v_padrao uuid;
  v_cofre uuid;
begin
  select id into v_padrao from contas_financeiras where tenant_id = p_tenant and padrao limit 1;
  select id into v_cofre from contas_financeiras where tenant_id = p_tenant and sistema = 'cofre' limit 1;
  insert into contas_padrao (tenant_id, operacao, conta_id)
  select p_tenant, o.operacao, o.conta
  from (values ('recebimentos', coalesce(v_padrao, v_cofre)), ('pagamentos', coalesce(v_padrao, v_cofre)), ('suprimento', v_cofre), ('sangria', v_cofre)) as o(operacao, conta)
  on conflict (tenant_id, operacao) do nothing;
end $$;

select set_config('app.plataforma', 'on', true);
select criar_contas_padrao(id) from tenants;

select conceder_app();
