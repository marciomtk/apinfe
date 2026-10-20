-- =====================================================================================
-- 0038 — Dinheiro gera quitado por padrão
--
-- Empresas novas: as formas padrão já nascem com as regras (Dinheiro gera quitado; Dinheiro e Pix só à vista).
-- Empresas atuais: o Dinheiro padrão passa a gerar quitado.
-- =====================================================================================

create or replace function criar_financeiro_padrao(p_tenant uuid) returns void language plpgsql as $$
declare
  v_caixa uuid;
begin
  if not exists (select 1 from contas_financeiras where tenant_id = p_tenant and padrao) then
    insert into contas_financeiras (tenant_id, tipo, nome, padrao)
    select p_tenant, 'corrente', 'Conta padrão', true
    where not exists (select 1 from contas_financeiras where tenant_id = p_tenant and lower(nome) = 'conta padrão');
  end if;
  insert into contas_financeiras (tenant_id, tipo, nome, sistema)
  select p_tenant, 'caixinha', 'Caixa (gaveta)', 'caixa'
  where not exists (select 1 from contas_financeiras where tenant_id = p_tenant and sistema = 'caixa');
  insert into contas_financeiras (tenant_id, tipo, nome, sistema)
  select p_tenant, 'caixinha', 'Cofre', 'cofre'
  where not exists (select 1 from contas_financeiras where tenant_id = p_tenant and sistema = 'cofre');

  select id into v_caixa from contas_financeiras where tenant_id = p_tenant and sistema = 'caixa';

  -- Dinheiro já entra pago (gera quitado); Dinheiro e Pix não parcelam
  insert into formas_pagamento (tenant_id, nome, meio_nfe, conta_financeira_id, sistema, ordem, gera_quitado, max_parcelas)
  select p_tenant, f.nome, f.meio, case when f.meio = '01' then v_caixa end, true, f.ordem, f.meio = '01', case when f.meio in ('01', '17', '20') then 1 else 12 end
  from (values
    ('Dinheiro', '01', 1),
    ('Pix', '17', 2),
    ('Cartão de Crédito', '03', 3),
    ('Cartão de Débito', '04', 4),
    ('Boleto bancário', '15', 5),
    ('Transferência Bancária', '18', 6),
    ('Depósito Bancário', '16', 7),
    ('Cheque', '02', 8),
    ('Crédito da Loja', '05', 9),
    ('Cartão de Crédito via Link', '03', 10),
    ('Carteira Digital', '18', 11),
    ('Débito Automático', '99', 12),
    ('Vale Alimentação', '10', 13),
    ('Vale Refeição', '11', 14),
    ('Vale Presente', '12', 15),
    ('Vale Combustível', '13', 16),
    ('Programa de Fidelidade', '19', 17),
    ('Cashback', '19', 18),
    ('Crédito Virtual', '19', 19),
    ('Sem Pagamento', '90', 20),
    ('Outros', '99', 21)
  ) as f(nome, meio, ordem)
  where not exists (select 1 from formas_pagamento fp where fp.tenant_id = p_tenant and lower(fp.nome) = lower(f.nome));
end $$;

select set_config('app.plataforma', 'on', true);
update formas_pagamento set gera_quitado = true where sistema and meio_nfe = '01';

select conceder_app();
