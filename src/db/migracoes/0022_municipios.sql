-- =====================================================================================
-- 0022 — Estados e municípios (códigos IBGE) e cidade com código nos cadastros
--
-- Estados: fixos (27 UFs, código IBGE de 2 dígitos). Base das futuras alíquotas por estado (IBS da
-- reforma tributária), que cada empresa poderá definir para o seu estado e município.
-- Municípios: tabela pública (a mesma para todas as empresas e para o adm), sincronizada pelo /adm
-- (Ferramentas → Tabelas fiscais) a partir dos dados do IBGE. O código IBGE do município é obrigatório
-- na NF-e/NFC-e (cMun do emitente e do destinatário), por isso empresas e pessoas passam a guardá-lo.
-- cidade_ibge dos cadastros não tem chave estrangeira (a sincronização substitui a tabela de municípios
-- inteira): a API confere o código ao gravar.
-- =====================================================================================

create table estados (
  codigo  smallint primary key check (codigo between 11 and 53),
  sigla   text not null unique check (sigla ~ '^[A-Z]{2}$'),
  nome    text not null,
  regiao  text not null check (regiao in ('Norte', 'Nordeste', 'Sudeste', 'Sul', 'Centro-Oeste'))
);

create table municipios (
  codigo  integer primary key check (codigo between 1000000 and 9999999),
  nome    text not null,
  uf      text not null references estados (sigla)
);
create index municipios_uf_nome_idx on municipios (uf, lower(nome));

do $$
declare t text;
begin
  foreach t in array array['estados', 'municipios'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy catalogo_leitura on %I for select using (true)', t);
    execute format('create policy catalogo_escrita on %I for all using (app_plataforma()) with check (app_plataforma())', t);
  end loop;
end $$;

select set_config('app.plataforma', 'on', true);
insert into estados (codigo, sigla, nome, regiao) values
  (11, 'RO', 'Rondônia', 'Norte'), (12, 'AC', 'Acre', 'Norte'), (13, 'AM', 'Amazonas', 'Norte'), (14, 'RR', 'Roraima', 'Norte'),
  (15, 'PA', 'Pará', 'Norte'), (16, 'AP', 'Amapá', 'Norte'), (17, 'TO', 'Tocantins', 'Norte'),
  (21, 'MA', 'Maranhão', 'Nordeste'), (22, 'PI', 'Piauí', 'Nordeste'), (23, 'CE', 'Ceará', 'Nordeste'), (24, 'RN', 'Rio Grande do Norte', 'Nordeste'),
  (25, 'PB', 'Paraíba', 'Nordeste'), (26, 'PE', 'Pernambuco', 'Nordeste'), (27, 'AL', 'Alagoas', 'Nordeste'), (28, 'SE', 'Sergipe', 'Nordeste'),
  (29, 'BA', 'Bahia', 'Nordeste'),
  (31, 'MG', 'Minas Gerais', 'Sudeste'), (32, 'ES', 'Espírito Santo', 'Sudeste'), (33, 'RJ', 'Rio de Janeiro', 'Sudeste'), (35, 'SP', 'São Paulo', 'Sudeste'),
  (41, 'PR', 'Paraná', 'Sul'), (42, 'SC', 'Santa Catarina', 'Sul'), (43, 'RS', 'Rio Grande do Sul', 'Sul'),
  (50, 'MS', 'Mato Grosso do Sul', 'Centro-Oeste'), (51, 'MT', 'Mato Grosso', 'Centro-Oeste'), (52, 'GO', 'Goiás', 'Centro-Oeste'), (53, 'DF', 'Distrito Federal', 'Centro-Oeste');

alter table tabelas_fiscais_sinc drop constraint tabelas_fiscais_sinc_tabela_check;
alter table tabelas_fiscais_sinc add constraint tabelas_fiscais_sinc_tabela_check
  check (tabela in ('ibpt', 'cclasstrib', 'cfop', 'cst_icms', 'cst_ipi', 'cst_pis', 'cst_cofins', 'municipios'));

alter table tenants add column cidade_ibge integer;
alter table pessoas add column cidade_ibge integer;

select conceder_app();
