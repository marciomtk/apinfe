-- =====================================================================================
-- 0086 — Formas de pagamento: "Auto NFC-e" e o cardápio digital só com as 4 básicas
--
--  auto_nfce   a venda do PDV paga nesta forma emite a NFC-e automaticamente ao finalizar.
--              Ligada por padrão: o default da coluna vale para as formas já cadastradas (todas as
--              empresas) e para as que nascerem depois.
--
--  Cardápio digital (regra para todas as empresas, como a das telas de venda em 0085): das formas
--  padrão (sistema), aparecem só Dinheiro, Pix, Cartão de Crédito e Cartão de Débito; as demais ficam
--  com "Ocultar no cardápio digital" ligado (a empresa pode desligar). Formas criadas pela empresa não mudam.
-- =====================================================================================

alter table formas_pagamento add column auto_nfce boolean not null default true;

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

  -- Dinheiro cai no Caixa Diário e as demais no Cofre; todas já entram pagas (gera quitado); Dinheiro e Pix não parcelam.
  -- Nas telas de venda (OS, PDV) e no cardápio digital aparecem só Dinheiro, Pix, Cartão de Crédito e Cartão de Débito; as demais nascem ocultas
  insert into formas_pagamento (tenant_id, nome, meio_nfe, conta_financeira_id, sistema, ordem, gera_quitado, max_parcelas, ocultar_venda, ocultar_cardapio)
  select p_tenant, f.nome, f.meio, case when f.meio = '01' then v_caixa else v_cofre end, true, f.ordem, true, case when f.meio in ('01', '17', '20') then 1 else 12 end,
         f.ordem > 4, f.ordem > 4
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

update formas_pagamento
   set ocultar_cardapio = false
 where sistema and lower(nome) in ('dinheiro', 'pix', 'cartão de crédito', 'cartão de débito');

update formas_pagamento
   set ocultar_cardapio = true
 where sistema and lower(nome) not in ('dinheiro', 'pix', 'cartão de crédito', 'cartão de débito');

select conceder_app();
