-- =====================================================================================
-- 0060 — Composição do kit (combo)
--
-- O kit (ex.: COMBO ESPECIAL) é composto por produtos simples e por variações de produtos com variação, cada
-- variação como item próprio (MILKSHAKE - 300 ML ≠ MILKSHAKE - 500 ML): o item guarda o produto e, se for
-- variação, a linha da grade. Cada item tem a quantidade e o valor unitário dele no kit; o valor de venda do
-- kit é o `valor` do produto. A venda (mais adiante) baixa cada item.
--   [{ "produtoId": uuid, "gradeId": uuid | null, "quantidade": n, "valorUnitario": n }]
-- =====================================================================================

alter table estoque_produtos add column kit jsonb not null default '[]';
