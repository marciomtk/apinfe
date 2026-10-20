-- =====================================================================================
-- 0030 — Campos personalizados da ordem de serviço (por empresa)
--
-- Em "Configurar dados da empresa", quem vende serviço define até 10 campos extras da OS (oficina:
-- placa e modelo; ótica: grau; assistência: nº de série…). Cada campo: id, rótulo, tipo (texto/número),
-- se usa máscara e qual (9 = número, A = letra, * = letra ou número; o resto é fixo).
-- =====================================================================================

alter table tenants add column os_campos jsonb not null default '[]'::jsonb;

select conceder_app();
