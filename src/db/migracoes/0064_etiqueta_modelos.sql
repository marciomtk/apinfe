-- =====================================================================================
-- 0064 — Modelos de etiqueta de produto
--
-- O original tem só dois modelos fixos (14 e 21 por folha A4). Aqui a empresa cadastra os seus: a folha (largura
-- e altura), a etiqueta (largura e altura), o espaçamento entre etiquetas (horizontal e vertical) e as margens
-- (superior e esquerda); colunas e linhas por folha saem dessas medidas. Rolo de impressora térmica = folha da
-- altura de uma etiqueta. Todas as medidas em milímetros.
--
-- `campos` (jsonb) é o desenho da etiqueta: os campos escolhidos e onde ficam, com a formatação de cada um
--   [{ "campo": "sku"|"barra"|"barraSemNumero"|"unidade"|"descricao"|"preco"|"label1"|"label2",
--      "x": mm, "y": mm, "largura": mm, "altura": mm (barras), "fonte": pt, "estilo": "normal"|"negrito"|"italico",
--      "alinhamento": "esquerda"|"centro"|"direita", "texto": "..." (Label 1 e 2) }]
-- Os dois modelos do original continuam como padrão (na tela, sem gravar aqui).
-- =====================================================================================

create table etiqueta_modelos (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants (id) on delete cascade,
  codigo              bigint not null,
  criado_em           timestamptz not null default now(),
  atualizado_em       timestamptz not null default now(),
  criado_por          uuid,
  atualizado_por      uuid,
  descricao           text not null,
  folha_largura       numeric(7, 2) not null,
  folha_altura        numeric(7, 2) not null,
  etiqueta_largura    numeric(7, 2) not null,
  etiqueta_altura     numeric(7, 2) not null,
  espaco_horizontal   numeric(7, 2) not null default 0,
  espaco_vertical     numeric(7, 2) not null default 0,
  margem_superior     numeric(7, 2) not null default 0,
  margem_esquerda     numeric(7, 2) not null default 0,
  campos              jsonb not null default '[]',
  ativo               boolean not null default true,
  unique (tenant_id, codigo)
);
create unique index etiqueta_modelos_descricao_uk on etiqueta_modelos (tenant_id, lower(descricao));
select registrar_tabela_tenant('etiqueta_modelos');

select conceder_app();
