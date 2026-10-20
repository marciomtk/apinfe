-- =====================================================================================
-- 0001 — Fundação multi-tenant
--
-- Regras que valem para TODO o projeto:
--  1. Todo registro de dados do ERP pertence a um tenant (coluna tenant_id).
--  2. O isolamento é feito pelo próprio Postgres (Row Level Security): a API informa o
--     tenant da requisição em app.tenant_id e o banco só deixa ver/gravar linhas dele.
--  3. Cada tabela de tenant tem a sua sequência por tenant (coluna codigo: 1, 2, 3… em
--     cada empresa), gerada por trigger — nenhum módulo precisa lembrar de fazer isso.
--  4. Tabelas novas de tenant chamam registrar_tabela_tenant('nome') na sua migração.
-- =====================================================================================

-- ---------- Role da aplicação ----------
-- A API executa cada transação com SET LOCAL ROLE rinoerp_app. Assim o RLS vale mesmo que
-- o usuário de conexão seja superusuário/dono das tabelas (que ignorariam as políticas).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'rinoerp_app') then
    create role rinoerp_app nologin nobypassrls;
  end if;
  execute format('grant rinoerp_app to %I', current_user);
exception when insufficient_privilege then
  raise warning 'Sem permissão para criar/conceder a role rinoerp_app. Peça ao DBA: CREATE ROLE rinoerp_app NOLOGIN NOBYPASSRLS; GRANT rinoerp_app TO %;', current_user;
end $$;

-- Concede à role da aplicação acesso às tabelas (chamada ao fim de cada migração)
create or replace function conceder_app() returns void language plpgsql as $$
begin
  if exists (select 1 from pg_roles where rolname = 'rinoerp_app') then
    execute 'grant usage on schema public to rinoerp_app';
    execute 'grant select, insert, update, delete on all tables in schema public to rinoerp_app';
    execute 'grant usage, select on all sequences in schema public to rinoerp_app';
    -- A tabela de controle das migrações não é da aplicação
    if to_regclass('public._migracoes') is not null then
      execute 'revoke all on _migracoes from rinoerp_app';
    end if;
  end if;
end $$;

-- ---------- Contexto da requisição (definido pela API com set_config(..., true)) ----------
create or replace function app_tenant_id() returns uuid language sql stable as $$
  select nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

create or replace function app_usuario_id() returns uuid language sql stable as $$
  select nullif(current_setting('app.usuario_id', true), '')::uuid
$$;

-- Contexto da plataforma (área /adm): enxerga todos os tenants
create or replace function app_plataforma() returns boolean language sql stable as $$
  select coalesce(current_setting('app.plataforma', true), '') = 'on'
$$;

-- ---------- Tenants (empresas clientes do SaaS) ----------
create table tenants (
  id                 uuid primary key default gen_random_uuid(),
  codigo             bigint generated always as identity unique,
  tipo_pessoa        text not null check (tipo_pessoa in ('juridica', 'fisica')),
  documento          text not null unique check (documento ~ '^\d{11}$|^\d{14}$'),
  nome               text not null,
  razao_social       text not null default '',
  inscricao_estadual text not null default '',
  email              text not null,
  telefone           text not null default '',
  cep                text not null default '',
  logradouro         text not null default '',
  numero             text not null default '',
  complemento        text not null default '',
  bairro             text not null default '',
  cidade             text not null default '',
  uf                 text not null default '',
  situacao           text not null default 'ativo' check (situacao in ('ativo', 'suspenso', 'cancelado')),
  observacoes        text not null default '',
  criado_em          timestamptz not null default now(),
  atualizado_em      timestamptz not null default now()
);

alter table tenants enable row level security;
alter table tenants force row level security;
-- O tenant enxerga só o próprio cadastro; a plataforma enxerga e altera todos
create policy tenants_leitura on tenants for select using (id = app_tenant_id() or app_plataforma());
create policy tenants_escrita on tenants for all using (app_plataforma()) with check (app_plataforma());

-- ---------- Sequências por tenant ----------
create table tenant_sequencias (
  tenant_id uuid not null references tenants (id) on delete cascade,
  chave     text not null,
  ultimo    bigint not null default 0,
  primary key (tenant_id, chave)
);

alter table tenant_sequencias enable row level security;
alter table tenant_sequencias force row level security;
create policy tenant_isolamento on tenant_sequencias
  using (tenant_id = app_tenant_id() or app_plataforma())
  with check (tenant_id = app_tenant_id() or app_plataforma());

/*
 * Próximo número da sequência `chave` do tenant (ex.: 'pessoas', 'nfce:65:1').
 * A linha fica travada até o fim da transação: números não repetem e, se a transação
 * for desfeita, o número volta (sem buracos).
 */
create or replace function proximo_numero(p_tenant uuid, p_chave text) returns bigint language plpgsql as $$
declare
  v bigint;
begin
  insert into tenant_sequencias as s (tenant_id, chave, ultimo)
  values (p_tenant, p_chave, 1)
  on conflict (tenant_id, chave) do update set ultimo = s.ultimo + 1
  returning s.ultimo into v;
  return v;
end $$;

-- ---------- Triggers padrão das tabelas de tenant ----------

-- Antes de inserir: tenant da requisição, código sequencial do tenant e auditoria
create or replace function tg_tenant_inserir() returns trigger language plpgsql as $$
begin
  if new.tenant_id is null then
    new.tenant_id := app_tenant_id();
  end if;
  if new.tenant_id is null then
    raise exception 'Registro sem tenant: defina o contexto da requisição (app.tenant_id) antes de gravar em %', tg_table_name
      using errcode = 'P0001';
  end if;
  if new.codigo is null then
    new.codigo := proximo_numero(new.tenant_id, coalesce(tg_argv[0], tg_table_name));
  end if;
  new.criado_por := coalesce(new.criado_por, app_usuario_id());
  new.criado_em := now();
  new.atualizado_em := now();
  return new;
end $$;

-- Antes de alterar: tenant e código não mudam; atualiza a auditoria
create or replace function tg_tenant_atualizar() returns trigger language plpgsql as $$
begin
  if new.tenant_id is distinct from old.tenant_id then
    raise exception 'O tenant de um registro não pode ser alterado (%)', tg_table_name using errcode = 'P0001';
  end if;
  if new.codigo is distinct from old.codigo then
    raise exception 'O código de um registro não pode ser alterado (%)', tg_table_name using errcode = 'P0001';
  end if;
  new.criado_em := old.criado_em;
  new.criado_por := old.criado_por;
  new.atualizado_em := now();
  new.atualizado_por := app_usuario_id();
  return new;
end $$;

-- Tabelas sem tenant (plataforma): só mantém atualizado_em
create or replace function tg_atualizado_em() returns trigger language plpgsql as $$
begin
  new.atualizado_em := now();
  return new;
end $$;

create trigger tenants_atualizado_em before update on tenants for each row execute function tg_atualizado_em();

/*
 * Transforma uma tabela em "tabela de tenant". Ela precisa ter as colunas padrão:
 *   tenant_id uuid not null references tenants(id),
 *   codigo bigint not null, unique (tenant_id, codigo),
 *   criado_em, atualizado_em timestamptz, criado_por, atualizado_por uuid
 * (use as colunas de exemplo das migrações seguintes). Liga o RLS e os triggers padrão.
 * p_sequencia: chave da sequência (padrão = nome da tabela); tabelas podem compartilhar uma.
 */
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
end $$;

/*
 * Auditoria da regra: tabelas com tenant_id que não estão protegidas.
 * Usada por `npm run db:verificar` — deve voltar vazia.
 */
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
$$;

select conceder_app();
