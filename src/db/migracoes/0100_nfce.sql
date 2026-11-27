-- =====================================================================================
-- 0100 — NFC-e (nota fiscal de consumidor eletrônica, modelo 65)
--
-- A NFC-e é um documento próprio, como a NFS-e: nasce da venda do PDV (cópia dos itens e pagamentos) ou avulsa,
-- e enquanto pendente (rascunho ou rejeitada) os itens podem mudar SEM mexer no estoque nem no financeiro — isso
-- é só da venda. A venda guarda só a situação (vendas_pdv.nfce), mantida pelo gatilho abaixo.
--
-- Situações: rascunho → processando → autorizada | rejeitada | denegada; contingencia (emitida off-line com a SEFAZ
-- fora: vale para o consumidor e é transmitida depois); cancelada; inutilizada (número rejeitado que não será usado).
--
-- Numeração: série e número por ambiente (1 = produção, 2 = homologação); o par não se repete na empresa.
-- pdv_instalado_id vazio = PDV online (série única da configuração); preenchido = numeração do terminal.
-- codigo_numerico (cNF) fica fixo na nota: reenviar o mesmo número gera a mesma chave (duplicidade, não outra nota).
-- chave_online / xml_online: a tentativa online que ficou sem resposta antes de a nota ir para a contingência (se ela
-- tiver sido autorizada, a transmissão da contingência volta com duplicidade e a nota adota a autorização online).
-- =====================================================================================

create table nfce (
  id                          uuid primary key default gen_random_uuid(),
  tenant_id                   uuid not null references tenants (id) on delete cascade,
  codigo                      bigint not null,
  criado_em                   timestamptz not null default now(),
  atualizado_em               timestamptz not null default now(),
  criado_por                  uuid,
  atualizado_por              uuid,
  venda_id                    uuid references vendas_pdv (id) on delete set null,
  pdv_instalado_id            uuid references pdvs_instalados (id) on delete restrict,
  ambiente                    smallint not null check (ambiente in (1, 2)),
  situacao                    text not null default 'rascunho'
    check (situacao in ('rascunho', 'processando', 'autorizada', 'rejeitada', 'contingencia', 'cancelada', 'denegada', 'inutilizada')),
  serie                       integer check (serie between 0 and 999),
  numero                      bigint check (numero between 1 and 999999999),
  codigo_numerico             text check (codigo_numerico ~ '^[0-9]{8}$'),
  tp_emis                     smallint not null default 1 check (tp_emis in (1, 9)),
  chave_acesso                text unique check (chave_acesso ~ '^[0-9]{44}$'),
  chave_online                text,
  xml_online                  text,
  cliente_id                  uuid references pessoas (id) on delete set null,
  cliente_nome                text not null default '',
  -- CPF/CNPJ do consumidor na nota ("CPF na nota"); vazio = consumidor não identificado
  documento_consumidor        text not null default '' check (documento_consumidor ~ '^([0-9]{11}|[0-9]{14})?$'),
  total                       numeric(15, 2) not null default 0 check (total >= 0),
  -- Itens, pagamentos, desconto, acréscimo e observação (o que a tela edita)
  dados                       jsonb not null default '{}',
  xml                         text,
  xml_autorizado              text,
  xml_cancelamento            text,
  xml_inutilizacao            text,
  protocolo                   text,
  qr_code                     text,
  url_chave                   text,
  data_emissao                timestamptz,
  data_autorizacao            timestamptz,
  contingencia_em             timestamptz,
  justificativa_contingencia  text,
  tentativas                  integer not null default 0,
  proxima_tentativa_em        timestamptz,
  mensagens                   jsonb not null default '[]',
  unique (tenant_id, codigo),
  check ((serie is null) = (numero is null))
);
select registrar_tabela_tenant('nfce');

create unique index nfce_numero_uk on nfce (tenant_id, ambiente, serie, numero) where numero is not null;
-- Uma NFC-e viva por venda (cancelada/inutilizada liberam para outra)
create unique index nfce_venda_uk on nfce (venda_id) where venda_id is not null and situacao not in ('cancelada', 'inutilizada');
create index nfce_data_idx on nfce (tenant_id, ambiente, criado_em desc);
-- Transmissão em segundo plano (contingência e emissões interrompidas)
create index nfce_pendentes_idx on nfce (proxima_tentativa_em) where situacao in ('contingencia', 'processando');

-- A venda acompanha a NFC-e: emitida (autorizada, em contingência ou denegada), cancelada, ou rascunho
create or replace function nfce_situacao_venda() returns trigger language plpgsql as $$
declare
  v_nova text;
begin
  if tg_op = 'UPDATE' and old.venda_id is not null and old.venda_id is distinct from new.venda_id then
    update vendas_pdv set nfce = 'rascunho' where id = old.venda_id;
  end if;
  if new.venda_id is not null then
    v_nova := case
      when new.situacao in ('autorizada', 'contingencia', 'denegada') then 'emitida'
      when new.situacao = 'cancelada' then 'cancelada'
      else 'rascunho'
    end;
    update vendas_pdv set nfce = v_nova where id = new.venda_id and nfce is distinct from v_nova;
  end if;
  return new;
end $$;
create trigger nfce_situacao_venda after insert or update of situacao, venda_id on nfce
  for each row execute function nfce_situacao_venda();

create or replace function nfce_excluida_venda() returns trigger language plpgsql as $$
begin
  if old.venda_id is not null then
    update vendas_pdv set nfce = 'rascunho' where id = old.venda_id and nfce <> 'rascunho';
  end if;
  return old;
end $$;
create trigger nfce_excluida_venda after delete on nfce for each row execute function nfce_excluida_venda();

select conceder_app();
