-- =====================================================================================
-- 0029 — "Marcar como perda" (Contas a receber)
--
-- O saldo em aberto da parcela pode ser marcado como perda: deixa de contar como "em aberto"
-- (cards, total do período e parcelas em atraso). "Habilitar recebimento" volta a perda para zero.
-- A perda fica na própria parcela (valor perdido); as baixas já feitas continuam como estão.
-- =====================================================================================

alter table lancamento_parcelas add column perda numeric(15, 2) not null default 0 check (perda >= 0);

select conceder_app();
