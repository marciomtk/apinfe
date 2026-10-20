-- =====================================================================================
-- 0027 — Integração com IA (leitura de documentos: "Preencher com a ajuda da IA")
--
-- Uma configuração para a plataforma inteira (definida no /adm): provedor, modelo e chave da API.
-- A chave fica cifrada (core/cifra.ts) e nunca volta para o navegador; só a plataforma lê esta tabela.
-- Sem trigger de log: a troca é registrada à mão, sem o segredo.
-- =====================================================================================

create table integracao_ia (
  id              smallint primary key default 1 check (id = 1),
  provedor        text not null check (provedor in ('gemini')),
  modelo          text not null,
  chave_cifrada   text not null,
  -- Últimos 4 caracteres da chave, para a tela mostrar qual está em uso
  chave_final     text not null default '',
  atualizado_em   timestamptz not null default now(),
  atualizado_por  uuid
);
alter table integracao_ia enable row level security;
alter table integracao_ia force row level security;
create policy somente_plataforma on integracao_ia using (app_plataforma()) with check (app_plataforma());

select conceder_app();
