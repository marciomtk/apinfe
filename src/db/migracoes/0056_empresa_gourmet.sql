-- =====================================================================================
-- 0056 — "Minha empresa vende: Gourmet" (restaurantes, lanchonetes, delivery…)
--
-- Marca a empresa do ramo de alimentação: o Agente Rino-I.A escreve as descrições de produto num tom de
-- cardápio (apetitoso). Conta como "vende" junto com Produto e Serviço (ao menos uma das três).
-- =====================================================================================

alter table tenants add column vende_gourmet boolean not null default false;

select conceder_app();
