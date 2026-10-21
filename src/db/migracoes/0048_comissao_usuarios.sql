-- =====================================================================================
-- 0048 — Comissão por usuário (cadastro de usuários)
--
-- Percentuais separados: sobre a venda de produtos e sobre os serviços executados. Na OS, cada item tem um
-- responsável (usuário); ao concluir/faturar, o item guarda o % e o valor da comissão (em ordens_servico.dados),
-- e o relatório de comissões soma esses valores. Mudar o % depois não altera OS já concluídas.
-- =====================================================================================

alter table usuarios
  add column comissao_produtos numeric(5, 2) not null default 0 check (comissao_produtos between 0 and 100),
  add column comissao_servicos numeric(5, 2) not null default 0 check (comissao_servicos between 0 and 100);
