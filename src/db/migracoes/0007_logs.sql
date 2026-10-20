-- =====================================================================================
-- 0007 — Logs de auditoria (quem fez o quê, quando, e o que mudou)
--
-- Regras:
--  1. Gravados pelo próprio banco (trigger), em toda inclusão/alteração/exclusão das tabelas
--     registradas: nenhuma rota precisa lembrar de logar. Logins vêm da API (registrarLogin).
--  2. Quem: app.usuario_id da requisição (+ nome/login copiados na hora: o log sobrevive à
--     exclusão do usuário). Escopo: 'erp' com app.tenant_id, 'plataforma' no adm.
--  3. Alteração guarda só os campos que mudaram (antes × depois). Senhas e tokens nunca entram:
--     a troca de senha aparece como "senha: alterada".
--  4. Só se lê e se inclui (sem update/delete). Sem chave estrangeira: o log fica mesmo que o
--     tenant/registro seja excluído.
--  5. Tabelas de tenant ganham o log em registrar_tabela_tenant(); as demais chamam
--     registrar_log_tabela('nome') na migração delas.
-- =====================================================================================

create table logs (
  id                 bigint generated always as identity primary key,
  criado_em          timestamptz not null default clock_timestamp(),
  escopo             text not null check (escopo in ('plataforma', 'erp', 'sistema')),
  tenant_id          uuid,                -- tenant do registro afetado (sem FK, de propósito)
  usuario_id         uuid,
  usuario_nome       text not null default '',
  usuario_login      text not null default '',
  acao               text not null check (acao in ('inclusao', 'alteracao', 'exclusao', 'login', 'login_falhou')),
  entidade           text not null default '',   -- tabela (ex.: 'tenants', 'pessoas')
  registro_id        text not null default '',
  registro_descricao text not null default '',   -- nome/login do registro, para a listagem
  antes              jsonb,
  depois             jsonb
);
create index logs_escopo_data_idx on logs (escopo, criado_em desc);
create index logs_tenant_data_idx on logs (tenant_id, criado_em desc) where tenant_id is not null;
create index logs_usuario_data_idx on logs (usuario_id, criado_em desc) where usuario_id is not null;
create index logs_registro_idx on logs (entidade, registro_id);

alter table logs enable row level security;
alter table logs force row level security;
-- A plataforma lê tudo; cada tenant só os logs do ERP dele
create policy logs_leitura on logs for select using (app_plataforma() or (escopo = 'erp' and tenant_id = app_tenant_id()));
create policy logs_inclusao on logs for insert with check (app_plataforma() or tenant_id is null or tenant_id = app_tenant_id());
-- Sem política de update/delete: o RLS recusa qualquer alteração ou exclusão de log

/*
 * Trigger AFTER de cada linha: monta o log com o contexto da requisição.
 * Campos técnicos (datas/autores de auditoria) não contam como alteração.
 */
create or replace function tg_log() returns trigger language plpgsql as $$
declare
  ocultos   constant text[] := array['criado_em', 'atualizado_em', 'criado_por', 'atualizado_por', 'reset_senha_token_hash', 'reset_senha_expira_em'];
  v_antes   jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_depois  jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_ref     jsonb := coalesce(v_depois, v_antes);
  a         jsonb := '{}';
  d         jsonb := '{}';
  k         text;
  v_usuario uuid := app_usuario_id();
  v_tenant  uuid := app_tenant_id();
  v_nome    text := '';
  v_login   text := '';
  v_escopo  text;
begin
  if tg_op = 'UPDATE' then
    for k in select jsonb_object_keys(v_depois) loop
      continue when k = any(ocultos) or (v_antes -> k) is not distinct from (v_depois -> k);
      if k = 'senha_hash' then
        a := a || jsonb_build_object('senha', '(oculta)');
        d := d || jsonb_build_object('senha', 'alterada');
      else
        a := a || jsonb_build_object(k, v_antes -> k);
        d := d || jsonb_build_object(k, v_depois -> k);
      end if;
    end loop;
    if d = '{}' then
      return null; -- só mudaram campos técnicos (ex.: token de "Esqueci minha senha")
    end if;
  elsif tg_op = 'INSERT' then
    d := v_depois - ocultos - 'senha_hash';
    a := null;
  else
    a := v_antes - ocultos - 'senha_hash';
    d := null;
  end if;

  v_escopo := case when v_tenant is not null then 'erp' when app_plataforma() then 'plataforma' else 'sistema' end;

  if v_usuario is not null then
    if v_escopo = 'erp' then
      select u.nome, u.email into v_nome, v_login from usuarios u where u.id = v_usuario;
    else
      select u.nome, u.usuario into v_nome, v_login from usuarios_plataforma u where u.id = v_usuario;
    end if;
  end if;

  insert into logs (escopo, tenant_id, usuario_id, usuario_nome, usuario_login, acao, entidade, registro_id, registro_descricao, antes, depois)
  values (
    v_escopo,
    case when tg_table_name = 'tenants' then (v_ref ->> 'id')::uuid else (v_ref ->> 'tenant_id')::uuid end,
    v_usuario,
    coalesce(v_nome, ''),
    coalesce(v_login, ''),
    case tg_op when 'INSERT' then 'inclusao' when 'UPDATE' then 'alteracao' else 'exclusao' end,
    tg_table_name,
    coalesce(v_ref ->> 'id', ''),
    coalesce(nullif(v_ref ->> 'nome', ''), nullif(v_ref ->> 'usuario', ''), nullif(v_ref ->> 'email', ''), 'nº ' || (v_ref ->> 'codigo'), ''),
    a,
    d
  );
  return null;
end $$;

/* Liga o log numa tabela (idempotente) */
create or replace function registrar_log_tabela(p_tabela text) returns void language plpgsql as $$
begin
  execute format('drop trigger if exists log_alteracoes on %I', p_tabela);
  execute format('create trigger log_alteracoes after insert or update or delete on %I for each row execute function tg_log()', p_tabela);
end $$;

-- Tabelas de tenant passam a ganhar o log automaticamente (mesmo corpo de 0001 + o log)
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
    'create policy tenant_isolamento on %I using (tenant_id = app_tenant_id() or app_plataforma()) with check (tenant_id = app_tenant_id() or app_plataforma())',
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

-- Tabelas que já existem
select registrar_log_tabela(t)
from unnest(array['tenants', 'produtos', 'planos', 'usuarios_plataforma', 'contratos', 'usuarios', 'pessoas']) t;

-- db:verificar também acusa tabela de tenant sem log
create or replace function tabelas_tenant_desprotegidas() returns table (tabela text, problema text) language sql stable as $$
  select c.relname::text, 'RLS desligado ou não forçado'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  where c.relkind = 'r'
    and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
    and not (c.relrowsecurity and c.relforcerowsecurity)
  union all
  select c.relname::text, 'sem a política tenant_isolamento'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  where c.relkind = 'r'
    and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
    and not exists (select 1 from pg_policy p where p.polrelid = c.oid)
  union all
  select c.relname::text, 'sem log (chame registrar_tabela_tenant ou registrar_log_tabela)'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  where c.relkind = 'r'
    and c.relname not in ('logs', 'tenant_sequencias') -- o próprio log e o controle interno de numeração
    and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
    and not exists (select 1 from pg_trigger g where g.tgrelid = c.oid and g.tgname = 'log_alteracoes')
$$;

-- A aplicação só lê e inclui logs (as próximas migrações chamam conceder_app() de novo)
create or replace function conceder_app() returns void language plpgsql as $$
begin
  if exists (select 1 from pg_roles where rolname = 'rinoerp_app') then
    execute 'grant usage on schema public to rinoerp_app';
    execute 'grant select, insert, update, delete on all tables in schema public to rinoerp_app';
    execute 'grant usage, select on all sequences in schema public to rinoerp_app';
    if to_regclass('public._migracoes') is not null then
      execute 'revoke all on _migracoes from rinoerp_app';
    end if;
    if to_regclass('public.logs') is not null then
      execute 'revoke update, delete, truncate on logs from rinoerp_app';
    end if;
  end if;
end $$;

select conceder_app();
