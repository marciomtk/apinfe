-- =====================================================================================
-- 0099 — PDVs instalados (frente de caixa do aplicativo Electron)
--
-- O PDV online (navegador) usa uma série única de NFC-e, a da configuração (configuracao_notas.nfce), para
-- qualquer caixa. Cada PDV instalado é cadastrado no site com a SUA série: na instalação, o aplicativo exige
-- escolher um PDV livre, e a máquina fica vinculada a ele. O próprio terminal numera as NFC-e da série (online
-- e em contingência offline); a API guarda o último número sincronizado, que só cresce.
--
-- Regras (conferidas na API):
--  * a série não se repete entre os PDVs instalados (índice único) nem com a série do PDV online;
--  * série e último número só mudam enquanto o PDV nunca foi instalado (primeira_instalacao_em vazia);
--    depois, a numeração é do terminal;
--  * só se exclui PDV que nunca foi instalado; o resto se inativa;
--  * vínculo: token do terminal (guardado só o SHA-256), identificação da máquina e versão do aplicativo.
--    Desvincular (no site) apaga o token: a máquina deixa de emitir por este PDV.
-- =====================================================================================

create table pdvs_instalados (
  id                      uuid primary key default gen_random_uuid(),
  tenant_id               uuid not null references tenants (id) on delete cascade,
  codigo                  bigint not null,
  criado_em               timestamptz not null default now(),
  atualizado_em           timestamptz not null default now(),
  criado_por              uuid,
  atualizado_por          uuid,
  nome                    text not null check (length(trim(nome)) between 1 and 60),
  -- Série da NFC-e (modelo 65): 1 a 889 (890–999 são reservadas pela SEFAZ)
  serie                   integer not null check (serie between 1 and 889),
  ultimo_numero           bigint not null default 0 check (ultimo_numero between 0 and 999999999),
  ativo                   boolean not null default true,
  -- Vínculo com a máquina (token_hash vazio = aguardando instalação)
  token_hash              text unique,
  maquina_id              text check (length(maquina_id) <= 200),
  maquina_nome            text check (length(maquina_nome) <= 120),
  maquina_sistema         text check (length(maquina_sistema) <= 120),
  app_versao              text check (length(app_versao) <= 40),
  vinculado_em            timestamptz,
  vinculado_por           uuid references usuarios (id) on delete set null,
  ultimo_contato_em       timestamptz,
  primeira_instalacao_em  timestamptz,
  check ((token_hash is null) = (vinculado_em is null) and (token_hash is null) = (maquina_id is null)),
  check (token_hash is null or primeira_instalacao_em is not null),
  unique (tenant_id, codigo),
  unique (tenant_id, serie)
);
select registrar_tabela_tenant('pdvs_instalados');

-- Nome sem diferenciar maiúsculas: fica ambíguo na hora de escolher o PDV na instalação
create unique index pdvs_instalados_nome_uk on pdvs_instalados (tenant_id, lower(nome));
-- Uma máquina fica vinculada a um PDV só
create unique index pdvs_instalados_maquina_uk on pdvs_instalados (tenant_id, maquina_id) where maquina_id is not null;

select conceder_app();
