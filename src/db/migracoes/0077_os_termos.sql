-- =====================================================================================
-- 0077 — Termos e garantia da OS
--
-- Texto da empresa que vende serviço, impresso na ordem de serviço (A4 e bobina). Gravado como HTML só com
-- negrito e listas (p, br, strong, ul, ol, li); editado em "Configurar dados da empresa".
-- =====================================================================================

alter table tenants add column os_termos text not null default '';

select conceder_app();
