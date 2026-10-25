-- =====================================================================================
-- 0053 — CEST (Código Especificador da Substituição Tributária), Convênio ICMS 142/2018
--
-- Tabela pública (a mesma para todas as empresas), sincronizada pelo /adm (Ferramentas → Tabelas
-- fiscais) a partir dos anexos do convênio no site do CONFAZ: código, segmento (anexo), descrição
-- vigente e os NCM/SH de cada CEST (como estão no convênio, só os dígitos: podem ser prefixos, ex.:
-- "3917" vale para todo NCM que começa por 3917). A tabela COD_CEST do SPED Fiscal confere os
-- códigos: no_sped = o código não está vigente no SPED (ex.: incluído depois da última versão dele).
-- =====================================================================================

create table cest (
  codigo     text primary key check (codigo ~ '^\d{2}\.\d{3}\.\d{2}$'),
  segmento   text not null default '',
  descricao  text not null default '',
  ncms       text[] not null default '{}',
  no_sped    boolean not null default false
);

alter table cest enable row level security;
alter table cest force row level security;
create policy catalogo_leitura on cest for select using (true);
create policy catalogo_escrita on cest for all using (app_plataforma()) with check (app_plataforma());

alter table tabelas_fiscais_sinc drop constraint tabelas_fiscais_sinc_tabela_check;
alter table tabelas_fiscais_sinc add constraint tabelas_fiscais_sinc_tabela_check
  check (tabela in ('ibpt', 'cclasstrib', 'cfop', 'cst_icms', 'cst_ipi', 'cst_pis', 'cst_cofins', 'municipios', 'cest'));

select conceder_app();
