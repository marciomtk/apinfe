-- =====================================================================================
-- 0067 — Estoque mínimo e máximo do produto
--
-- Os campos já estavam na tela do cadastro (seção Estoque), mas não eram gravados. Ficam no produto (simples,
-- matéria-prima e uso e consumo; o kit e o produto com variação não têm saldo próprio). Vazio = não informado.
-- =====================================================================================

alter table estoque_produtos add column estoque_minimo numeric(14, 3);
alter table estoque_produtos add column estoque_maximo numeric(14, 3);
