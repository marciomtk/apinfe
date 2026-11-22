-- =====================================================================================
-- 0092 — Cobranças Pix com QR Code (frente de caixa), geradas num provedor da Loja de aplicativos
--
-- Uma linha por QR Code gerado (provedor = 'mercadopago'):
--  * id: também vai como chave de idempotência no provedor (repetir o pedido não cria outra cobrança lá)
--  * id_externo: o pagamento no provedor (consultado até ser pago, cancelado ou expirar)
--  * referencia: o documento que cobra (o id da venda do PDV)
--  * copia_cola: o código Pix (o QR Code é gerado dele na tela)
--  * situacao: pendente → pago | cancelado | expirado | recusado | devolvido
-- =====================================================================================

create table cobrancas_pix (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants (id) on delete cascade,
  codigo           bigint not null,
  criado_em        timestamptz not null default now(),
  atualizado_em    timestamptz not null default now(),
  criado_por       uuid,
  atualizado_por   uuid,
  provedor         text not null check (provedor ~ '^[a-z0-9-]{2,40}$'),
  id_externo       text,
  referencia       text,
  valor            numeric(14, 2) not null check (valor > 0),
  descricao        text,
  situacao         text not null default 'pendente' check (situacao in ('pendente', 'pago', 'cancelado', 'expirado', 'recusado', 'devolvido')),
  copia_cola       text,
  expira_em        timestamptz,
  pago_em          timestamptz,
  unique (tenant_id, codigo)
);
create index cobrancas_pix_referencia on cobrancas_pix (tenant_id, referencia);
select registrar_tabela_tenant('cobrancas_pix');

select conceder_app();
