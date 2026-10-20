-- =====================================================================================
-- 0028 — Importações: documentos enviados para a IA ler (boleto, nota, recibo…)
--
-- Cada envio vira um documento "processando"; a IA lê em segundo plano e ele fica "pronto" (com o que foi
-- extraído) ou "erro". Depois o usuário cria o lançamento ou anexa a um existente ("resolvido"), ou exclui.
-- O arquivo fica em arquivos (bucket privado do R2).
-- =====================================================================================

create table documentos_importados (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id) on delete cascade,
  codigo              bigint not null,
  criado_em           timestamptz not null default now(),
  atualizado_em       timestamptz not null default now(),
  criado_por          uuid,
  atualizado_por      uuid,
  arquivo_id          uuid references arquivos (id) on delete set null,
  nome_arquivo        text not null,
  tipo_mime           text not null,
  situacao            text not null default 'processando' check (situacao in ('processando', 'pronto', 'erro', 'resolvido')),
  erro                text not null default '',
  -- O que a IA extraiu (core/ia.ts: ExtracaoDocumento)
  extracao            jsonb,
  tipo_lancamento     text not null default 'despesa' check (tipo_lancamento in ('despesa', 'receita')),
  pessoa_id           uuid references pessoas (id) on delete set null,
  forma_pagamento_id  uuid references formas_pagamento (id) on delete set null,
  lancamento_id       uuid references lancamentos (id) on delete set null,
  enviado_por_nome    text not null default '',
  unique (tenant_id, codigo)
);
select registrar_tabela_tenant('documentos_importados');
create index documentos_importados_situacao_idx on documentos_importados (tenant_id, situacao, criado_em desc);

select conceder_app();
