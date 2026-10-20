-- =====================================================================================
-- 0018 — Tabelas fiscais compartilhadas: IBPT (por UF) e cClassTrib (IBS/CBS, nacional)
--
-- As regras fiscais valem para todas as empresas: as tabelas NÃO são por tenant. Todos leem
-- (o ERP só consulta); só a plataforma grava, sincronizando pelo /adm (Ferramentas → Tabelas fiscais).
--   IBPT       — https://api-ibpt.seunegocionanuvem.com.br/api_ibpt_json.php?uf={UF}
--   cClassTrib — https://cff.svrs.rs.gov.br/api/v1/consultas/classTrib (mTLS com um certificado A1 de cliente)
-- =====================================================================================

-- ---------- IBPT: carga tributária aproximada (Lei 12.741) por NCM/NBS/LC 116, por UF ----------
create table ibpt (
  uf                  text not null check (uf ~ '^[A-Z]{2}$'),
  codigo              text not null,
  ex                  text not null default '',          -- exceção da TIPI ('' = sem exceção)
  tipo                smallint not null,                 -- 0 = NCM, 1 = NBS, 2 = LC 116
  descricao           text not null default '',
  nacional_federal    numeric(7, 2) not null,
  importados_federal  numeric(7, 2) not null,
  estadual            numeric(7, 2) not null,
  municipal           numeric(7, 2) not null,
  vigencia_inicio     date,
  vigencia_fim        date,
  versao              text not null default '',
  fonte               text not null default '',
  primary key (uf, codigo, ex, tipo)
);

-- ---------- cClassTrib: classificação tributária do IBS/CBS (reforma tributária) ----------
create table cclasstrib (
  codigo           text primary key check (codigo ~ '^\d{6}$'),
  cst              text not null,
  descricao_cst    text not null default '',
  descricao        text not null default '',
  p_red_ibs        numeric(9, 5) not null default 0,
  p_red_cbs        numeric(9, 5) not null default 0,
  tipo_aliquota    text not null default '',
  ind_nfe          boolean not null default false,
  ind_nfce         boolean not null default false,
  inicio_vigencia  date,
  fim_vigencia     date,
  link             text not null default '',
  -- Linha completa da API (todos os indicadores), para usos futuros sem nova migração
  dados            jsonb not null
);
create index cclasstrib_cst_idx on cclasstrib (cst);

-- ---------- Situação de cada sincronização (uma linha por tabela/UF) ----------
create table tabelas_fiscais_sinc (
  tabela           text not null check (tabela in ('ibpt', 'cclasstrib')),
  uf               text not null default '',            -- '' na cClassTrib (nacional)
  versao           text not null default '',
  total            integer not null default 0,
  vigencia_fim     date,
  sincronizado_em  timestamptz,
  sincronizado_por uuid,
  erro             text not null default '',
  erro_em          timestamptz,
  primary key (tabela, uf)
);

do $$
declare t text;
begin
  foreach t in array array['ibpt', 'cclasstrib', 'tabelas_fiscais_sinc'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy catalogo_leitura on %I for select using (true)', t);
    execute format('create policy catalogo_escrita on %I for all using (app_plataforma()) with check (app_plataforma())', t);
  end loop;
end $$;

select conceder_app();
