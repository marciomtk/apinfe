-- =====================================================================================
-- 0074 — Compras: data de lançamento própria
--
-- O gatilho das tabelas de tenant grava criado_em = now(); a compra importada do navegador precisa manter o dia
-- em que foi lançada (o período da listagem é por ele). lancada_em = quando foi registrada no sistema.
-- =====================================================================================

alter table compras add column lancada_em timestamptz not null default now();
drop index compras_criado_idx;
create index compras_lancada_idx on compras (tenant_id, lancada_em);
