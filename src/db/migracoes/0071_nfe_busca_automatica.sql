-- =====================================================================================
-- 0071 — Busca automática de NF-e recebidas (uma vez por dia, em segundo plano)
--
-- automatica: a empresa marcou "Quero que o sistema importe automaticamente as NF-e recebidas".
-- O primeiro acesso do dia (login ou sessão retomada) dispara a busca na SEFAZ; com um retorno positivo
-- (137 nenhum documento ou 138 documentos), automatica_em = o dia (fuso de Brasília) e não se tenta mais nele.
-- Sem sucesso (SEFAZ fora, bloqueio 656, espera do 137), o próximo acesso tenta de novo, respeitando
-- proxima_consulta/bloqueado_ate e no mínimo 1 hora entre tentativas (automatica_tentativa).
-- =====================================================================================

alter table nfe_distribuicao
  add column automatica boolean not null default false,
  add column automatica_em date,
  add column automatica_tentativa timestamptz,
  add column automatica_retorno text not null default '';
