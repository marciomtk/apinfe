-- =====================================================================================
-- 0016 — Certificado digital A1 de cada empresa (assinatura das notas fiscais)
--
-- O .pfx e a senha ficam criptografados (AES-256-GCM, chave no .env da API — core/cifra.ts);
-- titular, CNPJ e validade ficam abertos para a tela mostrar sem abrir o arquivo.
-- Mesmo desenho da marca (0014): empresa_id + política de isolamento, sem o log automático
-- (guardaria o arquivo cifrado a cada troca); a API registra no log só "certificado enviado/removido".
-- =====================================================================================

create table certificados_digitais (
  empresa_id      uuid primary key references tenants (id) on delete cascade,
  arquivo_nome    text not null,
  pfx_cifrado     text not null,
  senha_cifrada   text not null,
  titular         text not null default '',
  cnpj_titular    text not null default '',
  valido_de       timestamptz not null,
  valido_ate      timestamptz not null,
  atualizado_em   timestamptz not null default now(),
  atualizado_por  uuid
);

alter table certificados_digitais enable row level security;
alter table certificados_digitais force row level security;
create policy empresa_isolamento on certificados_digitais
  using (empresa_id = app_tenant_id() or app_plataforma())
  with check (empresa_id = app_tenant_id() or app_plataforma());

select conceder_app();
