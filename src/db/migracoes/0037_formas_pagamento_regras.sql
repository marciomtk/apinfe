-- =====================================================================================
-- 0037 — Regras da forma de pagamento
--
--  prazo_dias          dias até o dinheiro cair (ex.: crédito em 30): "à vista" vira parcela em aberto no prazo
--  max_parcelas        parcelas permitidas nas vendas (1 = só à vista)
--  taxa_administrativa % descontado pela operadora (relatórios de taxa)
--  gera_quitado        a conta já nasce paga, independente do prazo e das parcelas
--  ocultar_venda       não aparece nas telas de venda (OS, PDV)
--  permite_pos         o app da maquininha (POS) aceita esta forma
--  ocultar_cardapio    não aparece no cardápio digital
-- =====================================================================================

alter table formas_pagamento add column prazo_dias integer not null default 0 check (prazo_dias between 0 and 999);
alter table formas_pagamento add column max_parcelas integer not null default 12 check (max_parcelas between 1 and 60);
alter table formas_pagamento add column taxa_administrativa numeric(5, 2) not null default 0 check (taxa_administrativa between 0 and 100);
alter table formas_pagamento add column gera_quitado boolean not null default false;
alter table formas_pagamento add column ocultar_venda boolean not null default false;
alter table formas_pagamento add column permite_pos boolean not null default false;
alter table formas_pagamento add column ocultar_cardapio boolean not null default false;

-- Dinheiro e Pix não parcelam
select set_config('app.plataforma', 'on', true);
update formas_pagamento set max_parcelas = 1 where meio_nfe in ('01', '17', '20');
