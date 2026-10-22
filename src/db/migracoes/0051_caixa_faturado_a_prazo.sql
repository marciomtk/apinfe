-- =====================================================================================
-- 0051 — Caixa: registro do que foi faturado a prazo
--
-- Faturar uma OS (ou venda) a prazo no caixa não entra dinheiro, mas o caixa precisa mostrar o que o
-- operador faturou na sessão. Cada parcela a prazo vira um movimento 'a_prazo' (lancamento_id +
-- parcela_numero), só informativo: não entra no saldo da gaveta, no total do caixa nem na conferência.
-- Desfaturar ou excluir a conta a receber remove o registro.
-- =====================================================================================

alter table caixa_movimentos drop constraint if exists caixa_movimentos_tipo_check;
alter table caixa_movimentos add constraint caixa_movimentos_tipo_check
  check (tipo in ('abertura', 'suprimento', 'sangria', 'venda', 'recebimento', 'devolucao', 'a_prazo'));

select conceder_app();
