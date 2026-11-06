-- =====================================================================================
-- 0068 — Vínculo do produto com o fornecedor
--
-- Gravado quando uma compra importada da nota é salva: no fornecedor X (CNPJ), o produto vem com o código Y
-- e usa a conversão Z (ex.: na Ambev a caixa de Coca-Cola lata vem com 12; noutro fornecedor, com 24) e, no
-- produto com variação, entra na variação W. Na próxima nota desse fornecedor, o item já é achado pelo código
-- e chega com a conversão (e a variação) escolhidas.
-- Lista em JSON no próprio produto: [{ documento, fornecedorId, codigo, conversaoId, combinacao }].
-- =====================================================================================

alter table estoque_produtos add column fornecedores jsonb not null default '[]';
