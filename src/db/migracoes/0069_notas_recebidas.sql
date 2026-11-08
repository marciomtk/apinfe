-- =====================================================================================
-- 0069 — Notas recebidas (NF-e emitidas por fornecedores contra o CNPJ da empresa)
--
-- Buscadas na Distribuição DF-e do Ambiente Nacional (SEFAZ) com o certificado A1 da empresa (0016).
-- A SEFAZ entrega primeiro o resumo (resNFe); depois da Ciência da Operação (evento 210210), o XML
-- completo (procNFe), que vai para "Importar XML" da compra.
--
-- nfe_distribuicao: controle por empresa — último NSU lido e as esperas que a SEFAZ impõe
--   (1 hora sem consultar após "nenhum documento" e após o bloqueio 656 por consumo indevido).
-- notas_recebidas: uma linha por chave; o XML (resumo ou completo) fica no próprio registro.
-- Sem o log automático (guardaria o XML a cada sincronização), como o certificado.
-- =====================================================================================

create table nfe_distribuicao (
  empresa_id        uuid primary key references tenants (id) on delete cascade,
  ult_nsu           text not null default '0',
  max_nsu           text not null default '0',
  proxima_consulta  timestamptz,
  bloqueado_ate     timestamptz,
  ultima_consulta   timestamptz,
  ultimo_retorno    text not null default ''
);

create table notas_recebidas (
  empresa_id      uuid not null references tenants (id) on delete cascade,
  chave           char(44) not null,
  situacao        text not null default 'resumo' check (situacao in ('resumo', 'completa')),
  cnpj_emitente   text not null default '',
  nome_emitente   text not null default '',
  numero          text not null default '',
  valor           numeric(15, 2) not null default 0,
  data_emissao    timestamptz,
  cancelada       boolean not null default false,
  ciencia_em      timestamptz,
  xml             text not null default '',
  recebida_em     timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  primary key (empresa_id, chave)
);
create index notas_recebidas_emissao_ix on notas_recebidas (empresa_id, data_emissao desc);

alter table nfe_distribuicao enable row level security;
alter table nfe_distribuicao force row level security;
create policy empresa_isolamento on nfe_distribuicao
  using (empresa_id = app_tenant_id() or app_plataforma())
  with check (empresa_id = app_tenant_id() or app_plataforma());

alter table notas_recebidas enable row level security;
alter table notas_recebidas force row level security;
create policy empresa_isolamento on notas_recebidas
  using (empresa_id = app_tenant_id() or app_plataforma())
  with check (empresa_id = app_tenant_id() or app_plataforma());

select conceder_app();
