-- =====================================================================================
-- 0095 — Periféricos da empresa (Mais configurações → Periféricos)
--
-- configuracao_etiqueta_balanca (uma linha por empresa; sem linha = o padrão): como ler o código de barras
-- (EAN-13) que a balança imprime na etiqueta. Posições contadas a partir de 1 (o 13º dígito é o verificador):
--  * prefixo: com o que a etiqueta de balança começa (normalmente 2); o PDV reconhece a etiqueta por ele
--  * conteudo: o que está na barra — o preço total ('preco', 2 casas) ou o peso ('peso', kg com 3 casas)
--  * campo: qual campo do produto o código da etiqueta indica ('codigo-balanca' = o código de balança do
--    produto; 'codigo' = o código do produto)
--  * posicao_codigo / tamanho_codigo: onde começa e quantos dígitos tem o código do produto (padrão 2 e 6)
--  * posicao_valor / tamanho_valor: onde começa e quantos dígitos tem o valor (padrão 8 e 5)
-- balancas: as balanças da empresa (várias, de modelos diferentes): nome, modelo, pasta onde ficam os
-- arquivos de carga/retorno e pasta do software da balança (ex.: MGV da Toledo).
-- =====================================================================================

create table configuracao_etiqueta_balanca (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants (id) on delete cascade,
  codigo           bigint not null,
  criado_em        timestamptz not null default now(),
  atualizado_em    timestamptz not null default now(),
  criado_por       uuid,
  atualizado_por   uuid,
  prefixo          text not null default '2' check (prefixo ~ '^[0-9]{1,2}$'),
  conteudo         text not null default 'preco' check (conteudo in ('preco', 'peso')),
  campo            text not null default 'codigo-balanca' check (campo in ('codigo-balanca', 'codigo')),
  posicao_codigo   smallint not null default 2 check (posicao_codigo between 1 and 12),
  tamanho_codigo   smallint not null default 6 check (tamanho_codigo between 1 and 8),
  posicao_valor    smallint not null default 8 check (posicao_valor between 1 and 12),
  tamanho_valor    smallint not null default 5 check (tamanho_valor between 1 and 7),
  check (posicao_codigo + tamanho_codigo - 1 <= 12 and posicao_valor + tamanho_valor - 1 <= 12),
  unique (tenant_id, codigo),
  unique (tenant_id)
);
select registrar_tabela_tenant('configuracao_etiqueta_balanca');

create table balancas (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants (id) on delete cascade,
  codigo               bigint not null,
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now(),
  criado_por           uuid,
  atualizado_por       uuid,
  nome                 text not null check (length(trim(nome)) between 1 and 60),
  modelo               text not null check (modelo ~ '^[a-z0-9-]{2,40}$'),
  diretorio_arquivos   text not null default '' check (length(diretorio_arquivos) <= 260),
  diretorio_software   text not null default '' check (length(diretorio_software) <= 260),
  ativo                boolean not null default true,
  unique (tenant_id, codigo)
);
select registrar_tabela_tenant('balancas');

select conceder_app();
