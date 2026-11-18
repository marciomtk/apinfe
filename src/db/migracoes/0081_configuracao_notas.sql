-- =====================================================================================
-- 0081 — Configuração de emissão de notas fiscais (NF-e e NFC-e) da empresa
--
-- Antes ficava só no navegador (localStorage): outro computador não via e o PDV pedia para configurar de novo.
-- Uma linha por empresa. O CSC (token da Sefaz para a NFC-e) é segredo: fica cifrado (como a senha do
-- certificado) e nunca volta para a tela — a API só diz se já foi informado.
-- =====================================================================================

create table configuracao_notas (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id) on delete cascade,
  codigo              bigint not null,
  criado_em           timestamptz not null default now(),
  atualizado_em       timestamptz not null default now(),
  criado_por          uuid,
  atualizado_por      uuid,
  -- NF-e: { jaEmitiu, serie, ultimoNumero } (null = ainda não configurada)
  nfe                 jsonb,
  -- NFC-e: { jaEmite, idCsc, serie, ultimoNumero } (null = ainda não configurada) + o CSC cifrado
  nfce                jsonb,
  nfce_csc_cifrado    text,
  unique (tenant_id, codigo),
  unique (tenant_id)
);
select registrar_tabela_tenant('configuracao_notas');

select conceder_app();
