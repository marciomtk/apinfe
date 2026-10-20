-- =====================================================================================
-- 0019 — Códigos fiscais compartilhados: CFOP, CSOSN, CST ICMS, CST IPI, CST PIS e CST COFINS
--
-- Valem para todas as empresas (não são por tenant) e alimentam os combos do ERP. Só a plataforma grava:
--   CFOP e CSTs — Tabelas externas do SPED (Receita Federal), sincronizadas pelo /adm:
--                 https://www.sped.fazenda.gov.br/spedtabelas/WsConsulta/WsConsulta.asmx
--   CSOSN       — não existe no SPED nem em API: é fixo (Resolução CGSN / Manual da NF-e), gravado aqui.
-- Cada sincronização apaga todos os códigos da tabela e grava os da versão nova.
-- =====================================================================================

create table codigos_fiscais (
  tabela           text not null check (tabela in ('cfop', 'csosn', 'cst_icms', 'cst_ipi', 'cst_pis', 'cst_cofins')),
  codigo           text not null,
  descricao        text not null default '',
  -- Sentido da operação em que o código se usa (CFOP 1-3 / 5-7; CST IPI 00-49 / 50-99; CST PIS e COFINS 01-49 / 50-98)
  uso              text not null default 'ambos' check (uso in ('entrada', 'saida', 'ambos')),
  vigencia_inicio  date not null default '1900-01-01',
  vigencia_fim     date,                                -- null = vigente
  primary key (tabela, codigo, vigencia_inicio)
);
create index codigos_fiscais_uso_idx on codigos_fiscais (tabela, uso);

alter table codigos_fiscais enable row level security;
alter table codigos_fiscais force row level security;
create policy catalogo_leitura on codigos_fiscais for select using (true);
create policy catalogo_escrita on codigos_fiscais for all using (app_plataforma()) with check (app_plataforma());

-- A situação das sincronizações passa a guardar também as tabelas do SPED (e o hash da versão baixada)
alter table tabelas_fiscais_sinc drop constraint tabelas_fiscais_sinc_tabela_check;
alter table tabelas_fiscais_sinc add constraint tabelas_fiscais_sinc_tabela_check
  check (tabela in ('ibpt', 'cclasstrib', 'cfop', 'cst_icms', 'cst_ipi', 'cst_pis', 'cst_cofins'));
alter table tabelas_fiscais_sinc add column hash text not null default '';
alter table tabelas_fiscais_sinc add column versao_data date;

-- CSOSN (Simples Nacional): fixo
select set_config('app.plataforma', 'on', true);
insert into codigos_fiscais (tabela, codigo, descricao, vigencia_inicio) values
  ('csosn', '101', 'Tributada pelo Simples Nacional com permissão de crédito', '2009-01-01'),
  ('csosn', '102', 'Tributada pelo Simples Nacional sem permissão de crédito', '2009-01-01'),
  ('csosn', '103', 'Isenção do ICMS no Simples Nacional para faixa de receita bruta', '2009-01-01'),
  ('csosn', '201', 'Tributada pelo Simples Nacional com permissão de crédito e com cobrança do ICMS por substituição tributária', '2009-01-01'),
  ('csosn', '202', 'Tributada pelo Simples Nacional sem permissão de crédito e com cobrança do ICMS por substituição tributária', '2009-01-01'),
  ('csosn', '203', 'Isenção do ICMS no Simples Nacional para faixa de receita bruta e com cobrança do ICMS por substituição tributária', '2009-01-01'),
  ('csosn', '300', 'Imune', '2009-01-01'),
  ('csosn', '400', 'Não tributada pelo Simples Nacional', '2009-01-01'),
  ('csosn', '500', 'ICMS cobrado anteriormente por substituição tributária (substituído) ou por antecipação', '2009-01-01'),
  ('csosn', '900', 'Outros', '2009-01-01');

select conceder_app();
