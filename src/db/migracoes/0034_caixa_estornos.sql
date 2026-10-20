-- =====================================================================================
-- 0034 — Pagamentos da OS no caixa: vínculo com a parcela, estorno e devolução
--
-- Cada recebimento no caixa aponta para a parcela que ele pagou (lancamento_id + parcela_numero), para
-- poder estornar pagamento por pagamento:
--  - caixa do pagamento ainda aberto: o recebimento e a parcela são removidos;
--  - caixa já fechado (ou pagamento feito fora do caixa): registra uma DEVOLUÇÃO no caixa aberto de hoje,
--    com uma despesa lançada hoje (estorno_lancamento_id). O caixa conferido não é alterado.
-- =====================================================================================

alter table caixa_movimentos add column parcela_numero integer;
alter table caixa_movimentos add column estorno_lancamento_id uuid references lancamentos (id) on delete set null;

alter table caixa_movimentos drop constraint if exists caixa_movimentos_tipo_check;
alter table caixa_movimentos add constraint caixa_movimentos_tipo_check
  check (tipo in ('abertura', 'suprimento', 'sangria', 'venda', 'recebimento', 'devolucao'));

create index caixa_movimentos_parcela_idx on caixa_movimentos (lancamento_id, parcela_numero);

select conceder_app();
