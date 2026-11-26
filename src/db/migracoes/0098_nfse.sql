-- =====================================================================================
-- 0098 — NFS-e (Nota Fiscal de Serviço eletrônica, padrão nacional — Sistema Nacional NFS-e)
--
-- configuracao_notas.nfse: a configuração de emissão da empresa (ambiente, série e último número da DPS de cada
--   ambiente, inscrição municipal, regimes, serviço e alíquota padrão, tributos aproximados). null = não configurada.
--
-- nfse: cada nota de serviço da empresa. Nasce como rascunho; ao emitir, recebe o número da DPS (série + nDPS,
--   únicos por empresa e ambiente), vai assinada para a Sefin Nacional e volta autorizada (chave de acesso,
--   número da NFS-e e o XML) ou rejeitada (mensagens). Rejeitada guarda o número: corrigida, sai com o mesmo.
--   ambiente: 1 = produção, 2 = homologação (produção restrita, sem valor fiscal — dá para apagar todas).
--   dados: o que o usuário preencheu (tomador, serviço, valores, ISS); o tomador é copiado do cliente ao emitir.
-- =====================================================================================

alter table configuracao_notas add column nfse jsonb;

create table nfse (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants (id) on delete cascade,
  codigo            bigint not null,
  criado_em         timestamptz not null default now(),
  atualizado_em     timestamptz not null default now(),
  criado_por        uuid,
  atualizado_por    uuid,
  ambiente          smallint not null check (ambiente in (1, 2)),
  situacao          text not null default 'rascunho' check (situacao in ('rascunho', 'processando', 'autorizada', 'rejeitada', 'cancelada')),
  serie             text check (serie ~ '^[0-9]{1,5}$'),
  numero_dps        bigint check (numero_dps > 0),
  data_competencia  date not null,
  cliente_id        uuid references pessoas (id) on delete set null,
  cliente_nome      text not null default '',
  ordem_servico_id  uuid references ordens_servico (id) on delete set null,
  valor             numeric(15, 2) not null default 0 check (valor >= 0),
  dados             jsonb not null default '{}',
  chave_acesso      text,
  numero_nfse       text,
  data_emissao      timestamptz,
  data_autorizacao  timestamptz,
  xml_dps           text,
  xml_nfse          text,
  xml_cancelamento  text,
  mensagens         jsonb not null default '[]',
  unique (tenant_id, codigo),
  unique (tenant_id, ambiente, serie, numero_dps)
);
select registrar_tabela_tenant('nfse');
create index nfse_lista on nfse (tenant_id, ambiente, data_competencia desc);
create index nfse_cliente on nfse (cliente_id);
create index nfse_ordem_servico on nfse (ordem_servico_id);

select conceder_app();
