-- =====================================================================================
-- 0012 — Webhook da Cora: situação dos boletos (pago, vencido, cancelado)
--
-- A Cora avisa por POST sem corpo e sem assinatura (só cabeçalhos com o evento e o id do boleto).
-- Por isso: a URL leva um segredo aleatório (webhook_segredo) e a API nunca confia no aviso — consulta
-- o boleto na Cora (mTLS) e grava a situação que a Cora devolver.
-- =====================================================================================

alter table integracao_cora
  add column webhook_segredo     text,           -- parte final da URL do webhook
  add column webhook_endpoint_id text,           -- id do endpoint cadastrado na Cora
  add column webhook_url         text;           -- URL cadastrada (sem o segredo aparecer na tela)

alter table cobrancas
  add column valor_pago       numeric(12, 2),
  add column pago_em          date,
  add column consultado_em    timestamptz;      -- última vez que a situação veio da Cora

-- O webhook chega sem login: a busca do boleto pelo id da Cora roda no contexto da plataforma
create index cobrancas_situacao_idx on cobrancas (situacao) where situacao in ('aberto', 'atrasado');

select conceder_app();
