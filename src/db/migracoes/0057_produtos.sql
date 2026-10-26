-- =====================================================================================
-- 0057 — Cadastro de produtos (estoque)
--
-- Os produtos saem do navegador e passam a ficar na API, com os cadastros que eles usam:
--   estoque_categorias, estoque_unidades, estoque_marcas — listas simples (nome/sigla + ativo)
--   estoque_variacoes + estoque_variacao_opcoes — a variação é um cadastro da empresa (ex.: "Tamanho" com
--     34, 35, 36…; "Tamanho pizza" com Pequena, Média, Grande). O produto escolhe até 2 variações e, de cada
--     uma, só as opções que ele tem; cada combinação é uma linha da grade do produto (estoque_produto_grade).
--     Tipo pizza (rateia_sabores): a opção diz quantos sabores cabem (Grande = 2, meio a meio) e o prefixo
--     do nome diz quais produtos são os sabores ("Pizza …").
--   estoque_produtos — o produto. O que é estrutura do próprio produto e não é buscado (ficha técnica,
--     fotos, conversões de unidade na compra) fica em jsonb. O código do produto é o `codigo` sequencial da
--     empresa (gerado pelo banco, como nos outros cadastros): não há SKU digitado.
--   estoque_produto_grade — as combinações do produto com variação (CAMISA × P, CAMISA × M), com o que é
--     de cada uma: EAN, preço, custos e saldo. O produto com variação não tem saldo próprio: o estoque vive
--     na grade (o total do produto é a soma) e a entrada/saída vai direto na linha da grade. A grade não usa
--     a sequência de códigos dos produtos: a variação é o produto + as opções ("CAMISA TAL - P").
--
-- Exclusão bloqueada: categoria, unidade, marca, variação e opção em uso não podem ser excluídas (as FKs
-- são restrict e a API confere antes, para dar a mensagem certa). A unidade fica gravada no produto como o
-- rótulo "Descrição (SIGLA)" (é o que a nota e as telas usam); renomear a unidade atualiza os produtos.
-- =====================================================================================

create table estoque_categorias (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  nome            text not null,
  ativo           boolean not null default true,
  unique (tenant_id, codigo)
);
create unique index estoque_categorias_nome_uk on estoque_categorias (tenant_id, lower(nome));
select registrar_tabela_tenant('estoque_categorias');

create table estoque_unidades (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  sigla           text not null,
  descricao       text not null,
  ativo           boolean not null default true,
  unique (tenant_id, codigo)
);
create unique index estoque_unidades_sigla_uk on estoque_unidades (tenant_id, lower(sigla));
select registrar_tabela_tenant('estoque_unidades');

create table estoque_marcas (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  nome            text not null,
  ativo           boolean not null default true,
  unique (tenant_id, codigo)
);
create unique index estoque_marcas_nome_uk on estoque_marcas (tenant_id, lower(nome));
select registrar_tabela_tenant('estoque_marcas');

-- ---------- Variações ----------
create table estoque_variacoes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  descricao       text not null,
  -- Tipo pizza: permite ratear sabor meio a meio
  rateia_sabores  boolean not null default false,
  -- Tipo pizza: início do nome dos produtos que são os sabores (ex.: "Pizza")
  prefixo         text not null default '',
  unique (tenant_id, codigo)
);
create unique index estoque_variacoes_descricao_uk on estoque_variacoes (tenant_id, lower(descricao));
select registrar_tabela_tenant('estoque_variacoes');

create table estoque_variacao_opcoes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  variacao_id     uuid not null references estoque_variacoes (id) on delete restrict,
  nome            text not null,
  ordem           integer not null default 0,
  -- Tipo pizza: quantos sabores cabem nesta opção (mínimo 1)
  qtd_sabores     integer not null default 1 check (qtd_sabores >= 1),
  unique (tenant_id, codigo)
);
create unique index estoque_variacao_opcoes_nome_uk on estoque_variacao_opcoes (variacao_id, lower(nome));
create index estoque_variacao_opcoes_variacao_idx on estoque_variacao_opcoes (variacao_id, ordem);
select registrar_tabela_tenant('estoque_variacao_opcoes');

-- ---------- Produtos ----------
create table estoque_produtos (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             uuid not null references tenants (id) on delete cascade,
  codigo                bigint not null,
  criado_em             timestamptz not null default now(),
  atualizado_em         timestamptz not null default now(),
  criado_por            uuid,
  atualizado_por        uuid,
  nome                  text not null,
  formato               text not null default 'simples' check (formato in ('simples', 'variacao', 'kit', 'materia-prima', 'uso-consumo')),
  valor                 numeric(14, 2) not null default 0,
  -- Saldo: muda pelas compras, movimentações e vendas (não pelo cadastro)
  estoque               numeric(14, 3) not null default 0,
  ativo                 boolean not null default true,
  ean                   text not null default '',
  unidade               text not null default '',
  categoria_id          uuid references estoque_categorias (id) on delete restrict,
  marca_id              uuid references estoque_marcas (id) on delete restrict,
  centro_id             uuid references centros_custo (id) on delete set null,
  -- Precificação
  custo_medio           numeric(14, 4),
  custo_ultima_compra   numeric(14, 4),
  custo_atual           numeric(14, 4),
  metodo_preco          text check (metodo_preco in ('markup', 'margem', 'manual')),
  markup                numeric(10, 4),
  margem_desejada       numeric(10, 4),
  despesas_venda        numeric(7, 4),
  -- false: sem saldo próprio (pizza, lanche); a venda baixa os insumos da ficha técnica
  controla_estoque      boolean not null default true,
  ficha_tecnica         jsonb,
  -- Fiscal
  ncm                   text not null default '',
  cest                  text not null default '',
  cclasstrib            text not null default '',
  grupo_tributario_id   uuid references grupos_tributarios (id) on delete restrict,
  -- E-commerce
  fotos                 jsonb not null default '[]',
  descricao             text not null default '',
  -- Conversão de unidade na compra (por fornecedor)
  conversao_ativa       boolean not null default false,
  conversoes            jsonb not null default '[]',
  unique (tenant_id, codigo)
);
select registrar_tabela_tenant('estoque_produtos');

-- Produto com variação: as (até 2) variações escolhidas, na ordem
create table estoque_produto_variacoes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  produto_id      uuid not null references estoque_produtos (id) on delete cascade,
  posicao         smallint not null check (posicao in (1, 2)),
  variacao_id     uuid not null references estoque_variacoes (id) on delete restrict,
  unique (tenant_id, codigo),
  unique (produto_id, posicao),
  unique (produto_id, variacao_id)
);
select registrar_tabela_tenant('estoque_produto_variacoes');

-- Produto com variação: as opções que ele tem de cada variação (ex.: o sapato só do 37 ao 42)
create table estoque_produto_opcoes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  produto_id      uuid not null references estoque_produtos (id) on delete cascade,
  opcao_id        uuid not null references estoque_variacao_opcoes (id) on delete restrict,
  unique (tenant_id, codigo),
  unique (produto_id, opcao_id)
);
select registrar_tabela_tenant('estoque_produto_opcoes');

-- Grade do produto com variação: uma linha por combinação das opções escolhidas
create table estoque_produto_grade (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             uuid not null references tenants (id) on delete cascade,
  codigo                bigint not null,
  criado_em             timestamptz not null default now(),
  atualizado_em         timestamptz not null default now(),
  criado_por            uuid,
  atualizado_por        uuid,
  produto_id            uuid not null references estoque_produtos (id) on delete cascade,
  -- Opção da 1ª e (se houver) da 2ª variação do produto
  opcao1_id             uuid not null references estoque_variacao_opcoes (id) on delete restrict,
  opcao2_id             uuid references estoque_variacao_opcoes (id) on delete restrict,
  ean                   text not null default '',
  -- Precificação: a linha segue a do produto (custo atual, despesas, markup/margem) ou tem custo próprio
  -- (null = o custo atual do produto) e, digitado na linha, o preço manual. `valor` é sempre o preço de venda dela.
  custo_atual           numeric(14, 4),
  valor                 numeric(14, 2) not null default 0,
  valor_manual          boolean not null default false,
  estoque               numeric(14, 3) not null default 0,
  custo_medio           numeric(14, 4),
  custo_ultima_compra   numeric(14, 4),
  ativo                 boolean not null default true,
  unique (tenant_id, codigo)
);
create unique index estoque_produto_grade_combinacao_uk
  on estoque_produto_grade (produto_id, opcao1_id, coalesce(opcao2_id, '00000000-0000-0000-0000-000000000000'::uuid));
-- Sequência própria (o nome da tabela): não consome os códigos dos produtos
select registrar_tabela_tenant('estoque_produto_grade');

-- ---------- Cadastros que a empresa já recebe ----------
-- Categorias = tipos de item do SPED (como no original) e as unidades mais usadas. Só cria o que falta.
create or replace function criar_cadastros_estoque_padrao(p_tenant uuid) returns void language plpgsql as $$
begin
  insert into estoque_categorias (tenant_id, nome)
  select p_tenant, n
  from unnest(array[
    'Mercadoria para Revenda', 'Matéria-prima', 'Embalagem', 'Produto em Processo', 'Produto Acabado', 'Subproduto',
    'Produto Intermediário', 'Material de Uso e Consumo', 'Ativo Imobilizado', 'Serviços', 'Outros insumos', 'Outras'
  ]) n
  where not exists (select 1 from estoque_categorias c where c.tenant_id = p_tenant and lower(c.nome) = lower(n));

  insert into estoque_unidades (tenant_id, sigla, descricao)
  select p_tenant, u[1], u[2]
  from (values
    (array['UN', 'Unidade']), (array['CX', 'Caixa']), (array['PCT', 'Pacote']), (array['FD', 'Fardo']), (array['DZ', 'Dúzia']),
    (array['KG', 'Quilograma']), (array['G', 'Grama']), (array['L', 'Litro']), (array['ML', 'Mililitro']), (array['M', 'Metro']),
    (array['M2', 'Metro quadrado']), (array['PC', 'Peça'])
  ) v(u)
  where not exists (select 1 from estoque_unidades x where x.tenant_id = p_tenant and lower(x.sigla) = lower(u[1]));
end $$;

select set_config('app.plataforma', 'on', true);
select criar_cadastros_estoque_padrao(id) from tenants;

select conceder_app();
