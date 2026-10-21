-- =====================================================================================
-- 0047 — Renovação Beija-Flor (área /adm → Ferramentas)
--
-- Automação que entra no painel de revenda do Beija-Flor ERP (por HTTP, sem navegador) e
-- passa a validade dos clientes ativos que vencem no dia 20 do mês atual para o dia 20 do mês seguinte.
-- Uma configuração só (credenciais do painel + agendamento mensal) e o histórico das execuções.
-- A senha fica cifrada (core/cifra.ts) e nunca volta para o navegador. Não pertence a tenant.
-- Sem trigger de log na configuração: a troca é registrada à mão, sem o segredo.
-- =====================================================================================

create table automacao_beijaflor (
  id                  smallint primary key default 1 check (id = 1),
  usuario             text not null,
  senha_cifrada       text not null,
  -- Agendamento mensal: no dia e hora indicados (horário de Brasília); dia até 28 para existir em todo mês
  agendamento_ativo   boolean not null default false,
  agendamento_dia     smallint not null default 20 check (agendamento_dia between 1 and 28),
  agendamento_hora    text not null default '08:00' check (agendamento_hora ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  -- Mês (aaaa-mm) da última execução agendada: evita rodar duas vezes no mesmo mês
  agendamento_ultimo_mes text,
  atualizado_em       timestamptz not null default now(),
  atualizado_por      uuid
);

create table automacao_beijaflor_execucoes (
  id            uuid primary key default gen_random_uuid(),
  origem        text not null check (origem in ('manual', 'agendada')),
  usuario_id    uuid,
  usuario_nome  text not null default '',
  situacao      text not null default 'executando' check (situacao in ('executando', 'concluida', 'interrompida', 'erro')),
  -- Validade aplicada (dd/mm/aaaa)
  nova_data     text not null default '',
  total         integer not null default 0,
  atualizados   integer not null default 0,
  pulados       integer not null default 0,
  erros         integer not null default 0,
  mensagem      text not null default '',
  -- [{ hora, tipo, msg }]
  logs          jsonb not null default '[]',
  iniciada_em   timestamptz not null default now(),
  finalizada_em timestamptz
);
create index automacao_beijaflor_execucoes_idx on automacao_beijaflor_execucoes (iniciada_em desc);

do $$
declare t text;
begin
  foreach t in array array['automacao_beijaflor', 'automacao_beijaflor_execucoes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy somente_plataforma on %I using (app_plataforma()) with check (app_plataforma())', t);
  end loop;
end $$;

select conceder_app();
