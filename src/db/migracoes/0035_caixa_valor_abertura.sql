-- =====================================================================================
-- 0035 — Valor informado na abertura do caixa
--
-- O movimento "Abertura de caixa" passa a guardar o valor contado na gaveta ao abrir (antes guardava o
-- último fechamento). A diferença para o último fechamento continua como suprimento/sangria automático,
-- e o saldo inicial do resumo continua sendo o último fechamento (caixa_sessoes.valor_inicial).
-- As aberturas já feitas: último fechamento + suprimento automático − sangria automática.
-- =====================================================================================

-- Todas as empresas (RLS forçado)
select set_config('app.plataforma', 'on', true);

update caixa_movimentos a
set valor = s.valor_inicial
  + coalesce((select sum(m.valor) from caixa_movimentos m
              where m.sessao_id = a.sessao_id and m.tipo = 'suprimento' and m.observacao = 'Suprimento automático na abertura'), 0)
  - coalesce((select sum(m.valor) from caixa_movimentos m
              where m.sessao_id = a.sessao_id and m.tipo = 'sangria' and m.observacao = 'Sangria automática na abertura'), 0)
from caixa_sessoes s
where s.id = a.sessao_id and a.tipo = 'abertura';
