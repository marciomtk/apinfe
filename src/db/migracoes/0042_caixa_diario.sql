-- =====================================================================================
-- 0042 — "Caixa (gaveta)" passa a se chamar "Caixa Diário"
--
-- Empresas novas já nascem com o nome novo. Nas atuais, renomeia só quem ainda usa o nome antigo
-- (quem já trocou o nome fica como está) e sem repetir um nome que a empresa já tenha.
-- =====================================================================================

create or replace function criar_financeiro_padrao(p_tenant uuid) returns void language plpgsql as $$
declare
  v_caixa uuid;
  v_cofre uuid;
begin
  insert into contas_financeiras (tenant_id, tipo, nome, sistema)
  select p_tenant, 'caixinha', 'Caixa Diário', 'caixa'
  where not exists (select 1 from contas_financeiras where tenant_id = p_tenant and sistema = 'caixa');
  insert into contas_financeiras (tenant_id, tipo, nome, sistema)
  select p_tenant, 'cofre', 'Cofre', 'cofre'
  where not exists (select 1 from contas_financeiras where tenant_id = p_tenant and sistema = 'cofre');
  -- Sem conta corrente no começo (ela pede os dados do banco): o Cofre é a conta padrão de receitas e despesas
  update contas_financeiras set padrao = true
  where tenant_id = p_tenant and sistema = 'cofre'
    and not exists (select 1 from contas_financeiras where tenant_id = p_tenant and padrao);

  select id into v_caixa from contas_financeiras where tenant_id = p_tenant and sistema = 'caixa';
  select id into v_cofre from contas_financeiras where tenant_id = p_tenant and sistema = 'cofre';

  -- Dinheiro cai no Caixa Diário e as demais no Cofre; Dinheiro já entra pago (gera quitado); Dinheiro e Pix não parcelam
  insert into formas_pagamento (tenant_id, nome, meio_nfe, conta_financeira_id, sistema, ordem, gera_quitado, max_parcelas)
  select p_tenant, f.nome, f.meio, case when f.meio = '01' then v_caixa else v_cofre end, true, f.ordem, f.meio = '01', case when f.meio in ('01', '17', '20') then 1 else 12 end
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
update contas_financeiras c set nome = 'Caixa Diário'
where c.sistema = 'caixa' and c.nome = 'Caixa (gaveta)'
  and not exists (select 1 from contas_financeiras o where o.tenant_id = c.tenant_id and lower(o.nome) = lower('Caixa Diário'));

select conceder_app();
