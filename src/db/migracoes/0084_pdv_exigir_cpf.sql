-- =====================================================================================
-- 0084 — PDV: exigir CPF/CNPJ do cliente nas vendas acima de um valor
--
-- Opção nas configurações da frente de caixa: ligada, a venda com total acima do valor (padrão R$ 500,00) só
-- finaliza com o CPF ou CNPJ do cliente informado (o CONSUMIDOR NÃO INFORMADO não serve).
-- =====================================================================================

alter table configuracao_pdv
  add column exigir_cpf        boolean not null default false,
  add column exigir_cpf_acima  numeric(14, 2) not null default 500 check (exigir_cpf_acima >= 0);
