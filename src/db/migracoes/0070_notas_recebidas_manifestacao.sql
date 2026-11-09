-- =====================================================================================
-- 0070 — Manifestação do destinatário nas notas recebidas (Monitor de NF-e)
--
-- A última manifestação registrada na SEFAZ para a nota:
--   210210 Ciência da Operação · 210200 Confirmação da Operação
--   210220 Desconhecimento da Operação · 210240 Operação não Realizada (com justificativa)
-- ciencia_em (0069) continua: é o que libera o XML completo; a ciência anterior é marcada aqui também.
-- =====================================================================================

alter table notas_recebidas
  add column manifestacao text check (manifestacao in ('210200', '210210', '210220', '210240')),
  add column manifestacao_em timestamptz,
  add column manifestacao_justificativa text not null default '';

update notas_recebidas set manifestacao = '210210', manifestacao_em = ciencia_em where ciencia_em is not null;
