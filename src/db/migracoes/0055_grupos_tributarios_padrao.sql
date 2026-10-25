-- =====================================================================================
-- 0055 — Grupos tributários de referência
--
-- Empresa nova começa com dois grupos para servir de modelo (a empresa ajusta com o contador):
--   Revenda tributada                     — CFOP 5102/6102, CSOSN 102 / CST 00
--   Revenda com substituição tributária   — CFOP 5405/6404, CSOSN 500 / CST 60 (ICMS cobrado antes por ST)
-- Os dois com PIS/COFINS 49 (outras operações de saída) e IPI 53 (saída não tributada), alíquotas zeradas.
-- CSOSN e CST vêm preenchidos: valem em qualquer regime e continuam valendo se a empresa mudar de regime.
-- Só cria se a empresa ainda não tem nenhum grupo (não mexe em quem já cadastrou os seus).
-- =====================================================================================

create or replace function criar_grupos_tributarios_padrao(p_tenant uuid) returns void language plpgsql as $$
begin
  if exists (select 1 from grupos_tributarios where tenant_id = p_tenant) then
    return;
  end if;
  insert into grupos_tributarios (tenant_id, nome, cfop_interno, cfop_externo, csosn, cst_icms, cst_pis, cst_cofins, cst_ipi) values
    (p_tenant, 'Revenda tributada', '5102', '6102', '102', '00', '49', '49', '53'),
    (p_tenant, 'Revenda com substituição tributária', '5405', '6404', '500', '60', '49', '49', '53');
end $$;

select set_config('app.plataforma', 'on', true);
select criar_grupos_tributarios_padrao(id) from tenants;

select conceder_app();
