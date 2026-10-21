-- =====================================================================================
-- 0049 — Meta de comissão por usuário (serviços e produtos, separadas)
--
-- Com a meta ativa: se o total do mês do responsável (itens das OS concluídas no mês, por tipo) atingir o valor
-- da meta, a comissão de todos os itens daquele tipo no mês passa a ser o % da meta. Ao faturar, o item grava
-- a meta vigente junto com o % (mudar a meta depois não altera OS já concluídas).
-- =====================================================================================

alter table usuarios
  add column meta_servicos_ativa    boolean not null default false,
  add column meta_servicos_valor    numeric(12, 2) not null default 0 check (meta_servicos_valor >= 0),
  add column meta_servicos_comissao numeric(5, 2) not null default 0 check (meta_servicos_comissao between 0 and 100),
  add column meta_produtos_ativa    boolean not null default false,
  add column meta_produtos_valor    numeric(12, 2) not null default 0 check (meta_produtos_valor >= 0),
  add column meta_produtos_comissao numeric(5, 2) not null default 0 check (meta_produtos_comissao between 0 and 100);
