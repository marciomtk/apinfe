-- =====================================================================================
-- 0063 — Isolamento por tenant que usa o índice
--
-- A política antiga era `tenant_id = app_tenant_id() or app_plataforma()`. Com o OR (e uma função), o Postgres
-- não usa o índice por tenant: toda consulta lia a tabela inteira, com as linhas de TODAS as empresas, e filtrava
-- depois. Medido com 50 empresas × 4.000 produtos: 717 ms lendo 200 mil linhas, contra 45 ms pelo índice; e piora
-- com o número de empresas.
--
-- Agora a política compara com a lista de tenants visíveis na transação:
--   tenant_id = any ((select app_tenants_visiveis())::uuid[])
--   - no ERP (app.tenant_id): só a empresa logada → o índice (tenant_id, ...) é usado;
--   - na plataforma (/adm, login, agendador): todos os tenants, como antes.
-- O `(select ...)` faz a lista ser calculada uma vez por consulta (InitPlan), não por linha.
-- Mesma regra de visibilidade de antes: nada muda no que cada contexto enxerga.
--
-- registrar_tabela_tenant() passa a criar a política nova: toda tabela nova já nasce assim. As tabelas já
-- registradas (política tenant_isolamento) e as de empresa (empresa_isolamento, coluna empresa_id) são refeitas.
-- Ficam como estavam: `tenants` (pequena, e é dela que a lista sai) e `logs` (tem linhas sem tenant, do /adm;
-- as consultas dela já filtram por colunas com índice próprio).
-- =====================================================================================

create or replace function app_tenants_visiveis() returns uuid[] language sql stable as $$
  select case
    when app_plataforma() then coalesce((select array_agg(id) from tenants), '{}'::uuid[])
    else array[app_tenant_id()]
  end
$$;

create or replace function registrar_tabela_tenant(p_tabela text, p_sequencia text default null) returns void language plpgsql as $$
declare
  faltando text;
begin
  select string_agg(c, ', ') into faltando
  from unnest(array['tenant_id', 'codigo', 'criado_em', 'atualizado_em', 'criado_por', 'atualizado_por']) c
  where not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = p_tabela and column_name = c
  );
  if faltando is not null then
    raise exception 'Tabela % sem as colunas padrão de tenant: %', p_tabela, faltando;
  end if;

  execute format('alter table %I enable row level security', p_tabela);
  execute format('alter table %I force row level security', p_tabela);
  execute format('drop policy if exists tenant_isolamento on %I', p_tabela);
  execute format(
    'create policy tenant_isolamento on %I using (tenant_id = any ((select app_tenants_visiveis())::uuid[])) with check (tenant_id = any ((select app_tenants_visiveis())::uuid[]))',
    p_tabela
  );
  execute format('drop trigger if exists tenant_inserir on %I', p_tabela);
  execute format(
    'create trigger tenant_inserir before insert on %I for each row execute function tg_tenant_inserir(%L)',
    p_tabela, coalesce(p_sequencia, p_tabela)
  );
  execute format('drop trigger if exists tenant_atualizar on %I', p_tabela);
  execute format('create trigger tenant_atualizar before update on %I for each row execute function tg_tenant_atualizar()', p_tabela);
  perform registrar_log_tabela(p_tabela);
end $$;

-- Refaz as políticas existentes (tabelas de tenant e tenant_sequencias; as de empresa usam empresa_id)
do $$
declare
  t record;
begin
  for t in select c.relname as tabela from pg_policy p join pg_class c on c.oid = p.polrelid where p.polname = 'tenant_isolamento' loop
    execute format('drop policy tenant_isolamento on %I', t.tabela);
    execute format(
      'create policy tenant_isolamento on %I using (tenant_id = any ((select app_tenants_visiveis())::uuid[])) with check (tenant_id = any ((select app_tenants_visiveis())::uuid[]))',
      t.tabela
    );
  end loop;
  for t in select c.relname as tabela from pg_policy p join pg_class c on c.oid = p.polrelid where p.polname = 'empresa_isolamento' loop
    execute format('drop policy empresa_isolamento on %I', t.tabela);
    execute format(
      'create policy empresa_isolamento on %I using (empresa_id = any ((select app_tenants_visiveis())::uuid[])) with check (empresa_id = any ((select app_tenants_visiveis())::uuid[]))',
      t.tabela
    );
  end loop;
end $$;

select conceder_app();
