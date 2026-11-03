-- =====================================================================================
-- 0062 — Movimentações manuais só de quantidade (entrada/saída)
--
-- Decisão do usuário: não há "Ajuste de custo médio". O custo médio só muda pela entrada de compra; a
-- movimentação manual só soma ou tira quantidade. Saem o tipo 'ajuste' e as colunas de custo (não havia
-- nenhum ajuste gravado quando esta migração foi escrita).
-- =====================================================================================

delete from estoque_movimentacoes where tipo = 'ajuste';
alter table estoque_movimentacoes drop constraint if exists estoque_movimentacoes_tipo_check;
alter table estoque_movimentacoes add constraint estoque_movimentacoes_tipo_check check (tipo in ('entrada', 'saida'));
alter table estoque_movimentacoes drop column custo_anterior, drop column custo_novo;

select conceder_app();
