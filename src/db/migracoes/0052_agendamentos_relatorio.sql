-- =====================================================================================
-- 0052 — Agendador de relatórios
--
-- Cada agendamento envia por e-mail (PDF anexado) até 10 relatórios, com período relativo à data do envio
-- (ex.: "Mês atual", "Última semana"), numa recorrência (dia/semana/mês/ano) e horário escolhidos.
-- Qualquer usuário agenda; cada um vê os seus (o administrador vê todos). Relatório restrito (ex.: Comissões,
-- só administrador) é conferido ao salvar e de novo a cada envio.
-- A rotina da API (a cada minuto) envia os vencidos e recalcula proximo_envio; cada envio fica no histórico.
-- =====================================================================================

create table agendamentos_relatorio (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  -- Assunto do e-mail
  nome            text not null,
  -- [{ relatorio, tipoPeriodo, periodo }] (1 a 10)
  relatorios      jsonb not null default '[]',
  -- { unidade: dia|semana|mes|ano, cada, dias?, modo?, dia?, ordem?, diaSemana?, mes? }
  recorrencia     jsonb not null,
  -- Horário do envio (hh:mm, horário de Brasília)
  horario         text not null default '07:00' check (horario ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  emails          jsonb not null default '[]',
  mensagem        text not null default '',
  ativo           boolean not null default true,
  -- Base da recorrência ("a cada 2 semanas" conta a partir daqui)
  inicio          date not null default ((now() at time zone 'America/Sao_Paulo')::date),
  proximo_envio   timestamptz,
  ultimo_envio    timestamptz,
  unique (tenant_id, codigo)
);
create index agendamentos_relatorio_proximo_idx on agendamentos_relatorio (proximo_envio) where ativo;
select registrar_tabela_tenant('agendamentos_relatorio');

create table agendamentos_relatorio_envios (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  agendamento_id  uuid not null references agendamentos_relatorio (id) on delete cascade,
  -- manual = "Enviar agora"
  manual          boolean not null default false,
  situacao        text not null check (situacao in ('enviado', 'erro')),
  mensagem        text not null default '',
  unique (tenant_id, codigo)
);
create index agendamentos_relatorio_envios_idx on agendamentos_relatorio_envios (agendamento_id, criado_em desc);
select registrar_tabela_tenant('agendamentos_relatorio_envios');

select conceder_app();
