-- =====================================================================================
-- 0009 — Versões dos apps Electron (área /adm → Ferramentas → Versões de apps)
-- Cada projeto é um app com uma pasta própria no bucket do Cloudflare R2. Os apps instalados
-- buscam a atualização no latest.yml da pasta (electron-updater, provider generic).
-- Não pertence a tenant: só a plataforma lê e grava.
-- =====================================================================================

create table app_projetos (
  id            uuid primary key default gen_random_uuid(),
  nome          text not null,
  -- Pasta no bucket: não muda depois de criada (os apps instalados apontam para ela)
  pasta         text not null check (pasta ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  descricao     text not null default '',
  -- Versão que os apps recebem hoje (a do latest.yml publicado); null = nada publicado
  versao_atual  text,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create unique index app_projetos_pasta_uk on app_projetos (pasta);
create trigger app_projetos_atualizado_em before update on app_projetos for each row execute function tg_atualizado_em();

create table app_versoes (
  id            uuid primary key default gen_random_uuid(),
  projeto_id    uuid not null references app_projetos (id) on delete cascade,
  versao        text not null,
  -- Novidades (uma por linha): vão também para o releaseNotes do latest.yml
  notas         text not null default '',
  -- [{ nome, tamanho }] dos arquivos enviados
  arquivos      jsonb not null default '[]',
  -- latest.yml exatamente como publicado: permite voltar a esta versão depois ("Tornar atual")
  latest_yml    text not null,
  publicada_em  timestamptz not null default now(),
  publicada_por uuid
);
create unique index app_versoes_versao_uk on app_versoes (projeto_id, versao);
create index app_versoes_projeto_idx on app_versoes (projeto_id, publicada_em desc);

do $$
declare t text;
begin
  foreach t in array array['app_projetos', 'app_versoes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy somente_plataforma on %I using (app_plataforma()) with check (app_plataforma())', t);
  end loop;
end $$;

-- Log no projeto: inclusão, exclusão e cada troca de versão atual (versao_atual antes × depois)
select registrar_log_tabela('app_projetos');

select conceder_app();
