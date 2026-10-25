-- =====================================================================================
-- 0054 — Grupos tributários
--
-- A tributação dos produtos fica num cadastro só: cada produto aponta para um grupo (CFOP, CST/CSOSN,
-- PIS, COFINS, IPI e alíquotas), em vez de cada produto ter os seus códigos. Mudar a regra num grupo vale
-- para todos os produtos dele. Os códigos vêm das tabelas do SPED (codigos_fiscais) e são conferidos pela API.
--
-- CSOSN x CST ICMS: a empresa usa um ou outro conforme o regime do cadastro (Simples/MEI → CSOSN; excesso de
-- sublimite e regime normal → CST). O grupo guarda os dois: só o do regime atual é exigido, e ao mudar de
-- regime o outro continua gravado. CST ICMS sem a origem (2 dígitos); a origem é do produto.
-- =====================================================================================

create table grupos_tributarios (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants (id) on delete cascade,
  codigo            bigint not null,
  criado_em         timestamptz not null default now(),
  atualizado_em     timestamptz not null default now(),
  criado_por        uuid,
  atualizado_por    uuid,
  nome              text not null,
  -- CFOP de saída dentro do estado (5xxx) e para fora do estado (6xxx)
  cfop_interno      text not null default '',
  cfop_externo      text not null default '',
  csosn             text not null default '',
  cst_icms          text not null default '',
  aliquota_icms     numeric(7, 2) not null default 0,
  cst_pis           text not null default '',
  aliquota_pis      numeric(7, 4) not null default 0,
  cst_cofins        text not null default '',
  aliquota_cofins   numeric(7, 4) not null default 0,
  cst_ipi           text not null default '',
  aliquota_ipi      numeric(7, 2) not null default 0,
  -- Substituição tributária e outros
  mva               numeric(7, 2) not null default 0,
  reducao_icms      numeric(7, 2) not null default 0,
  aliquota_icms_st  numeric(7, 2) not null default 0,
  reducao_icms_st   numeric(7, 2) not null default 0,
  aliquota_fcp      numeric(7, 2) not null default 0,
  ativo             boolean not null default true,
  unique (tenant_id, codigo)
);
create unique index grupos_tributarios_nome_idx on grupos_tributarios (tenant_id, lower(nome));
select registrar_tabela_tenant('grupos_tributarios');

select conceder_app();
