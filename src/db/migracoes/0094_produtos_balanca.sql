-- =====================================================================================
-- 0094 — Produto na balança (cadastro de produto → seção Balança)
--
--  * codigo_balanca: código do produto na balança (PLU), sequência numérica da empresa; único por empresa.
--    O botão do cadastro sugere o maior código existente + 1.
--  * balanca_tipo: 'peso' (pesado na balança, preço por kg) ou 'peca' (preço fixo por unidade).
--  * balanca_validade_dias: validade impressa na etiqueta, em dias.
--  * balanca_tara: tara da embalagem em kg (3 casas: 0,000).
-- Sem código de balança o produto não vai para a balança e os demais campos ficam vazios.
-- =====================================================================================

alter table estoque_produtos
  add column if not exists codigo_balanca integer check (codigo_balanca between 1 and 999999),
  add column if not exists balanca_tipo text check (balanca_tipo in ('peso', 'peca')),
  add column if not exists balanca_validade_dias smallint check (balanca_validade_dias between 0 and 999),
  add column if not exists balanca_tara numeric(8, 3) check (balanca_tara >= 0);

create unique index if not exists estoque_produtos_codigo_balanca_uq
  on estoque_produtos (tenant_id, codigo_balanca)
  where codigo_balanca is not null;
