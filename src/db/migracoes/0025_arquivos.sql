-- =====================================================================================
-- 0025 — Arquivos anexados (comprovantes, boletos, notas fiscais…)
--
-- O conteúdo fica no Cloudflare R2, num bucket PRIVADO (R2_BUCKET_ANEXOS), com a chave
-- "<tenant_id>/<id>". Aqui só os dados do arquivo. Download por link temporário assinado pela API.
-- Os lançamentos referenciam o arquivo pelo id (anexos[].arquivoId).
-- =====================================================================================

create table arquivos (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  nome            text not null,
  tipo_mime       text not null,
  tamanho         integer not null check (tamanho > 0),
  chave           text not null unique,
  unique (tenant_id, codigo)
);
select registrar_tabela_tenant('arquivos');

select conceder_app();
