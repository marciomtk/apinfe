-- =====================================================================================
-- 0036 — Investimento/poupança sem conta corrente vinculada
--
-- O vínculo não era usado (nem aplicação/resgate, nem conciliação) e impedia excluir a conta corrente.
-- A coluna fica (sempre nula) para não quebrar leituras antigas.
-- =====================================================================================

-- Todas as empresas (RLS forçado)
select set_config('app.plataforma', 'on', true);

update contas_financeiras set conta_vinculada_id = null where conta_vinculada_id is not null;
