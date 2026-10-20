-- =====================================================================================
-- 0010 — Recursos dos planos (o que cada plano inclui) e destaque/ordem dos cards
-- Cada produto tem a sua lista de recursos (ex.: "Emissão de NF-e"); o plano marca os que inclui.
-- O ERP mostra os cards dos planos em "Plano e faturamento". Catálogo: todos leem, só a plataforma altera.
-- =====================================================================================

create table recursos (
  id            uuid primary key default gen_random_uuid(),
  produto_id    uuid not null references produtos (id),
  nome          text not null,
  descricao     text not null default '',
  ordem         integer not null default 0,
  ativo         boolean not null default true,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create index recursos_produto_idx on recursos (produto_id, ordem);
create trigger recursos_atualizado_em before update on recursos for each row execute function tg_atualizado_em();

create table planos_recursos (
  plano_id   uuid not null references planos (id) on delete cascade,
  recurso_id uuid not null references recursos (id) on delete cascade,
  primary key (plano_id, recurso_id)
);
create index planos_recursos_recurso_idx on planos_recursos (recurso_id);

-- Card em destaque ("Mais popular") e ordem dos cards
alter table planos
  add column destaque boolean not null default false,
  add column ordem integer not null default 0;

do $$
declare t text;
begin
  foreach t in array array['recursos', 'planos_recursos'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy catalogo_leitura on %I for select using (true)', t);
    execute format('create policy catalogo_escrita on %I for all using (app_plataforma()) with check (app_plataforma())', t);
  end loop;
end $$;

select registrar_log_tabela('recursos');

select conceder_app();
