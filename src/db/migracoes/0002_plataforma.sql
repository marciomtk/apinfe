-- =====================================================================================
-- 0002 — Plataforma (área /adm): produtos, planos, usuários do adm e contratos dos tenants
-- Produtos, planos e usuários do adm não pertencem a tenant; só a plataforma altera.
-- =====================================================================================

-- ---------- Produtos (sistemas/módulos vendidos) ----------
create table produtos (
  id            uuid primary key default gen_random_uuid(),
  codigo        text not null default '',
  nome          text not null,
  descricao     text not null default '',
  ativo         boolean not null default true,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create unique index produtos_codigo_uk on produtos (lower(codigo)) where codigo <> '';
create trigger produtos_atualizado_em before update on produtos for each row execute function tg_atualizado_em();

-- ---------- Planos ----------
create table planos (
  id               uuid primary key default gen_random_uuid(),
  produto_id       uuid not null references produtos (id),
  nome             text not null,
  descricao        text not null default '',
  valor            numeric(12, 2) not null check (valor > 0),
  periodicidade    text not null default 'mensal' check (periodicidade in ('mensal', 'trimestral', 'semestral', 'anual')),
  limite_usuarios  integer not null default 0 check (limite_usuarios >= 0), -- 0 = ilimitado
  ativo            boolean not null default true,
  criado_em        timestamptz not null default now(),
  atualizado_em    timestamptz not null default now()
);
create index planos_produto_idx on planos (produto_id);
create trigger planos_atualizado_em before update on planos for each row execute function tg_atualizado_em();

-- Catálogo: qualquer contexto lê (o tenant vê o próprio plano); só a plataforma altera
do $$
declare t text;
begin
  foreach t in array array['produtos', 'planos'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy catalogo_leitura on %I for select using (true)', t);
    execute format('create policy catalogo_escrita on %I for all using (app_plataforma()) with check (app_plataforma())', t);
  end loop;
end $$;

-- ---------- Usuários da área administrativa ----------
create table usuarios_plataforma (
  id            uuid primary key default gen_random_uuid(),
  nome          text not null,
  usuario       text not null check (usuario ~ '^[a-z0-9._-]{3,}$'),
  senha_hash    text not null,
  tipo          text not null default 'operador' check (tipo in ('master', 'operador')),
  ativo         boolean not null default true,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create unique index usuarios_plataforma_usuario_uk on usuarios_plataforma (usuario);
create trigger usuarios_plataforma_atualizado_em before update on usuarios_plataforma for each row execute function tg_atualizado_em();

alter table usuarios_plataforma enable row level security;
alter table usuarios_plataforma force row level security;
create policy somente_plataforma on usuarios_plataforma using (app_plataforma()) with check (app_plataforma());

-- ---------- Contratos (tenant × produto × plano) ----------
-- Pertence ao tenant (ele pode consultar o próprio), mas só a plataforma grava (regra da API).
create table contratos (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants (id) on delete cascade,
  codigo           bigint not null,
  produto_id       uuid not null references produtos (id),
  plano_id         uuid not null references planos (id),
  valor            numeric(12, 2) not null check (valor >= 0),
  data_inicio      date not null,
  data_vencimento  date not null,
  dia_cobranca     smallint not null check (dia_cobranca between 1 and 28),
  criado_em        timestamptz not null default now(),
  atualizado_em    timestamptz not null default now(),
  criado_por       uuid,
  atualizado_por   uuid,
  unique (tenant_id, codigo),
  check (data_vencimento > data_inicio)
);
create index contratos_tenant_idx on contratos (tenant_id, data_inicio desc);
select registrar_tabela_tenant('contratos');

select conceder_app();
