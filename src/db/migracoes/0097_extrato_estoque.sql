-- =====================================================================================
-- 0097 — Extrato de estoque (kardex)
--
-- Cada entrada e saída de estoque vira uma linha em estoque_extrato, gravada na MESMA transação que mexe no saldo:
--   venda do PDV   → gatilho em vendas_pdv: o `consumo` gravado na venda (o que saiu de cada produto). Alterar a
--                    venda refaz as linhas; excluir apaga. As funções da venda (0088–0090) não mudam;
--   movimentação   → gatilho em estoque_movimentacoes: uma linha por produto movimentado;
--   compra e OS    → estoque_aplicar(): a API chama ao gravar e ao excluir. O saldo passa a mudar no servidor (antes
--                    era o navegador, por /produtos/saldos), só pela DIFERENÇA para o que o documento já tinha lançado,
--                    e o extrato fica com o efeito atual do documento.
-- A soma das linhas de cada produto (ou linha da grade) é o saldo dele: estoque_divergencias() lista o que não bate.
--
-- Histórico anterior: vem dos próprios documentos (movimentações, vendas, compras com o estoque lançado e OS com o
-- estoque baixado). O que o saldo de hoje tiver a mais ou a menos do que eles explicam vira uma linha "Saldo anterior
-- ao extrato", na data do cadastro do produto.
-- =====================================================================================

-- Sequência comum a todas as empresas: a linha do extrato não disputa a trava da numeração da empresa com a venda
create sequence estoque_extrato_codigo_seq;

create table estoque_extrato (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null default nextval('estoque_extrato_codigo_seq'),
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  origem          text not null check (origem in ('compra', 'venda_pdv', 'ordem_servico', 'movimentacao', 'implantacao')),
  -- Documento de origem: a compra, a venda, a OS ou a linha da movimentação (null no saldo anterior ao extrato)
  origem_id       uuid,
  documento       text not null default '',
  descricao       text not null default '',
  -- Dia da movimentação (o do documento) e o momento, para a ordem dentro do dia
  data            date not null,
  momento         timestamptz not null,
  -- A API não exclui produto com extrato (estoque/produtos.ts); o cascade é para a exclusão da empresa
  produto_id      uuid not null references estoque_produtos (id) on delete cascade,
  grade_id        uuid references estoque_produto_grade (id) on delete cascade,
  -- + entrada, − saída (na unidade do estoque)
  quantidade      numeric(14, 3) not null check (quantidade <> 0),
  -- Quanto vale cada unidade movimentada: na compra, o custo da compra; nas demais, o custo médio do momento
  custo_unitario  numeric(14, 4),
  -- Custo médio do produto (ou da linha da grade) logo depois da movimentação
  custo_medio     numeric(14, 4)
);
create index estoque_extrato_data_ix on estoque_extrato (tenant_id, data, momento);
create index estoque_extrato_produto_ix on estoque_extrato (produto_id, grade_id, data);
create index estoque_extrato_grade_ix on estoque_extrato (grade_id) where grade_id is not null;
create index estoque_extrato_origem_ix on estoque_extrato (origem_id) where origem_id is not null;
select registrar_tabela_tenant('estoque_extrato');
-- O extrato é consequência de documentos que já ficam no log (venda, compra, OS, movimentação): sem log próprio (cada
-- venda geraria uma linha de log por produto). A conferência das tabelas de tenant passa a aceitá-lo sem log.
drop trigger if exists log_alteracoes on estoque_extrato;
create or replace function tabelas_tenant_desprotegidas() returns table (tabela text, problema text) language sql stable as $$
  select c.relname::text, 'RLS desligado ou não forçado'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  where c.relkind = 'r'
    and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
    and not (c.relrowsecurity and c.relforcerowsecurity)
  union all
  select c.relname::text, 'sem a política tenant_isolamento'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  where c.relkind = 'r'
    and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
    and not exists (select 1 from pg_policy p where p.polrelid = c.oid)
  union all
  select c.relname::text, 'sem log (chame registrar_tabela_tenant ou registrar_log_tabela)'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  where c.relkind = 'r'
    -- o próprio log, o controle interno de numeração e o extrato de estoque (consequência de documentos que têm log)
    and c.relname not in ('logs', 'tenant_sequencias', 'estoque_extrato')
    and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
    and not exists (select 1 from pg_trigger g where g.tgrelid = c.oid and g.tgname = 'log_alteracoes')
$$;

/*
 * Custo de hoje do produto (ou da linha da grade): `unitario` vale cada unidade (sem custo médio, nunca comprado: o
 * custo atual da precificação); `medio` é o custo médio gravado (o "custo médio após a movimentação" do extrato).
 */
create or replace function estoque_custos(p_produto uuid, p_grade uuid, out unitario numeric, out medio numeric)
language sql stable as $$
  select coalesce(g.custo_medio, g.custo_atual, p.custo_medio, p.custo_atual),
         case when p_grade is null then p.custo_medio else g.custo_medio end
  from estoque_produtos p
  left join estoque_produto_grade g on g.id = p_grade
  where p.id = p_produto
$$;

/* ---------- Venda do PDV: o consumo gravado na venda (kit já nos componentes, ficha técnica nos insumos) ---------- */

create or replace function extrato_lancar_venda(v vendas_pdv) returns void language sql as $$
  insert into estoque_extrato (tenant_id, origem, origem_id, documento, descricao, data, momento, produto_id, grade_id, quantidade, custo_unitario, custo_medio)
  select v.tenant_id, 'venda_pdv', v.id, v.numero::text, coalesce(v.dados->>'cliente', ''),
         (v.criado_em at time zone 'America/Sao_Paulo')::date, v.criado_em,
         c.produto_id, c.grade_id, -c.quantidade, k.unitario, k.medio
  from (
    select (x->>'produtoId')::uuid as produto_id, nullif(x->>'gradeId', '')::uuid as grade_id, round(sum((x->>'quantidade')::numeric), 3) as quantidade
    from jsonb_array_elements(case when jsonb_typeof(v.consumo) = 'array' then v.consumo else '[]'::jsonb end) x
    group by 1, 2
  ) c
  join estoque_produtos p on p.id = c.produto_id
  left join estoque_produto_grade g on g.id = c.grade_id
  cross join lateral estoque_custos(c.produto_id, c.grade_id) k
  where c.quantidade <> 0 and (c.grade_id is null or g.produto_id = c.produto_id)
$$;

create or replace function tg_extrato_venda_pdv() returns trigger language plpgsql as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    delete from estoque_extrato where origem = 'venda_pdv' and origem_id = old.id;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    perform extrato_lancar_venda(new);
  end if;
  return null;
end $$;

drop trigger if exists extrato_venda_pdv on vendas_pdv;
create trigger extrato_venda_pdv after insert or update of consumo or delete on vendas_pdv
  for each row execute function tg_extrato_venda_pdv();

/* ---------- Movimentação manual: uma linha por produto movimentado ---------- */

create or replace function extrato_lancar_movimentacao(m estoque_movimentacoes) returns void language sql as $$
  insert into estoque_extrato (tenant_id, origem, origem_id, documento, descricao, data, momento, produto_id, grade_id, quantidade, custo_unitario, custo_medio)
  select m.tenant_id, 'movimentacao', m.id, m.codigo::text, m.descricao, m.data, m.criado_em, m.produto_id, m.grade_id,
         case when m.tipo = 'entrada' then m.quantidade else -m.quantidade end, k.unitario, k.medio
  from estoque_custos(m.produto_id, m.grade_id) k
  where m.quantidade <> 0
$$;

create or replace function tg_extrato_movimentacao() returns trigger language plpgsql as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    delete from estoque_extrato where origem = 'movimentacao' and origem_id = old.id;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    perform extrato_lancar_movimentacao(new);
  end if;
  return null;
end $$;

drop trigger if exists extrato_movimentacao on estoque_movimentacoes;
create trigger extrato_movimentacao after insert or update or delete on estoque_movimentacoes
  for each row execute function tg_extrato_movimentacao();

/* ---------- Compra e OS: o que o documento mexe no estoque (as mesmas regras de antes, no navegador) ---------- */

/*
 * Compra: só a compra (não cotação nem pedido) de produtos; o item entra pela finalidade dele (sem ela, pela natureza
 * da compra); com conversão, na unidade do estoque (2 CX × 12 = 24 UN) e com o custo por essa unidade; com variação,
 * o que foi distribuído em cada linha da grade. Kit não tem estoque próprio; produto que não controla estoque só
 * leva o custo da última compra (semEstoque). Devolve [{ produtoId, gradeId, quantidade, custo, semEstoque }].
 */
create or replace function compra_efeitos(p jsonb) returns jsonb language sql stable as $$
  with itens as (
    select t.i, t.o
    from jsonb_array_elements(
           case when coalesce(p->>'movimento', '') = 'compra' and coalesce(nullif(p->>'tipoCompra', ''), 'produtos') = 'produtos'
                     and jsonb_typeof(p->'itens') = 'array'
                then p->'itens' else '[]'::jsonb end) with ordinality as t(i, o)
    where jsonb_typeof(t.i) = 'object'
      and coalesce(t.i->>'produtoId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      and case when nullif(t.i->>'finalidade', '') is not null
               then t.i->>'finalidade' in ('revenda', 'materia-prima', 'uso-consumo', 'brinde', 'ativo', 'outros')
               else nullif(p->>'natureza', '') is null or p->>'natureza' in ('comercializacao', 'industrializacao', 'uso-consumo', 'ativo', 'outros')
          end
  ),
  com_produto as (
    select it.i, it.o, pr.id as produto_id, pr.formato, pr.controla_estoque,
           coalesce((select nullif((cv->>'fator')::numeric, 0)
                     from jsonb_array_elements(case when jsonb_typeof(pr.conversoes) = 'array' then pr.conversoes else '[]'::jsonb end) cv
                     where cv->>'id' = it.i->>'conversao'
                     limit 1), 1) as fator
    from itens it
    join estoque_produtos pr on pr.id = (it.i->>'produtoId')::uuid
    where pr.formato <> 'kit'
  ),
  partes as (
    -- Sem variação: o próprio produto (quantidade × fator da conversão)
    select c.o, c.produto_id, null::uuid as grade_id,
           coalesce((c.i->>'quantidade')::numeric, 0) * c.fator as quantidade,
           coalesce((c.i->>'valorUnitario')::numeric, 0) / c.fator as custo,
           not c.controla_estoque as sem
    from com_produto c
    where c.formato <> 'variacao'
    union all
    -- Com variação: o que foi distribuído em cada linha da grade (já na unidade do estoque)
    select c.o, c.produto_id, g.id,
           coalesce((d->>'quantidade')::numeric, 0),
           coalesce((c.i->>'valorUnitario')::numeric, 0) / c.fator,
           not c.controla_estoque
    from com_produto c
    cross join lateral jsonb_array_elements(case when jsonb_typeof(c.i->'distribuicao') = 'array' then c.i->'distribuicao' else '[]'::jsonb end) d
    join estoque_produto_grade g on g.produto_id = c.produto_id
                                 and g.opcao1_id::text = d->'combinacao'->>0
                                 and coalesce(g.opcao2_id::text, '') = coalesce(d->'combinacao'->>1, '')
    where c.formato = 'variacao'
  )
  select coalesce(jsonb_agg(jsonb_build_object('produtoId', produto_id, 'gradeId', grade_id, 'quantidade', round(quantidade, 3),
                                               'custo', round(custo, 4), 'semEstoque', sem) order by o), '[]'::jsonb)
  from partes
  where round(quantidade, 3) > 0
$$;

/*
 * OS: nada se cancelada; kit pelos componentes gravados no item (quantidade por kit × kits; sem a composição no item,
 * a do cadastro), variação pela linha da grade e, produto que não controla estoque, pelos insumos da ficha técnica
 * (pdv_consumo, a regra do PDV). Devolve [{ produtoId, gradeId, quantidade < 0 }].
 */
create or replace function os_efeitos(p jsonb) returns jsonb language sql stable as $$
  with itens as (
    select i
    from jsonb_array_elements(case when coalesce(p->>'situacao', '') <> 'cancelada' and jsonb_typeof(p->'produtos') = 'array'
                                   then p->'produtos' else '[]'::jsonb end) i
    where jsonb_typeof(i) = 'object'
      and coalesce(i->>'produtoId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  marcados as (
    select i, case when jsonb_typeof(i->'kit') = 'array' then jsonb_array_length(i->'kit') > 0 else false end as com_kit
    from itens
  ),
  expandidos as (
    select jsonb_build_object(
             'produtoId', k->>'produtoId',
             'gradeId', case when coalesce(k->>'gradeId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then k->>'gradeId' end,
             'quantidade', coalesce((k->>'quantidade')::numeric, 0) * coalesce((m.i->>'quantidade')::numeric, 0)) as e
    from marcados m
    cross join lateral jsonb_array_elements(case when m.com_kit then m.i->'kit' else '[]'::jsonb end) k
    where coalesce(k->>'produtoId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    union all
    select jsonb_build_object(
             'produtoId', m.i->>'produtoId',
             'gradeId', case when coalesce(m.i->>'gradeId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then m.i->>'gradeId' end,
             'quantidade', coalesce((m.i->>'quantidade')::numeric, 0))
    from marcados m
    where not m.com_kit
  )
  select coalesce(jsonb_agg(jsonb_build_object('produtoId', c.produto_id, 'gradeId', c.grade_id, 'quantidade', -c.quantidade)), '[]'::jsonb)
  from pdv_consumo((select coalesce(jsonb_agg(e), '[]'::jsonb) from expandidos)) c
$$;

/*
 * Lança no estoque o efeito ATUAL de um documento (compra ou OS) e o extrato dele, numa ida ao banco.
 *   p_efeitos: [{ produtoId, gradeId, quantidade (+ entra, − sai), custo?, semEstoque? }] (compra_efeitos/os_efeitos).
 *   Compara com o que o documento já tinha lançado (as linhas dele no extrato) e aplica no saldo só a DIFERENÇA, com
 *   as linhas travadas em ordem de id (produto, depois linha da grade), como a venda do PDV.
 *   Compra (p_info.custoMedio): onde a entrada mudou (quantidade ou custo), custo médio ponderado — o saldo sem esta
 *   compra × o custo médio (sem ele, o custo atual) + o que entra × o custo da compra; o estorno não mexe no custo
 *   médio (como antes); o custo da última compra é o desta. Produto que não controla estoque só leva esse custo.
 *   Extrato: as linhas que mudaram são refeitas (com o custo de agora); as iguais só acompanham a data e a descrição.
 *   p_info: { data, momento, documento, descricao, custoMedio, aplicar }; aplicar = false só registra o extrato (o saldo
 *   já tem o efeito: importação das que estavam no navegador e o histórico desta migração).
 * Devolve os saldos novos [{ id, gradeId, estoque, custoMedio, custoUltimaCompra }] para a tela.
 */
create or replace function estoque_aplicar(p_origem text, p_origem_id uuid, p_efeitos jsonb, p_info jsonb default '{}'::jsonb)
returns jsonb language plpgsql as $$
declare
  v_aplicar boolean := coalesce((p_info->>'aplicar')::boolean, true);
  v_compra  boolean := coalesce((p_info->>'custoMedio')::boolean, false);
  v_data    date := coalesce(nullif(p_info->>'data', '')::date, (now() at time zone 'America/Sao_Paulo')::date);
  v_momento timestamptz := coalesce(nullif(p_info->>'momento', '')::timestamptz, now());
  v_doc     text := coalesce(p_info->>'documento', '');
  v_desc    text := coalesce(p_info->>'descricao', '');
  v_chaves  jsonb;
  v_saldos  jsonb := '[]'::jsonb;
begin
  -- Nunca espera indefinidamente por uma trava (a API repete a transação)
  perform set_config('lock_timeout', '5s', true);

  -- O que o documento passa a mexer (novo) e o que já mexia (antigo), por produto/linha da grade
  with novo as (
    select e.produto_id, e.grade_id,
           round(sum(e.q), 3) as q,
           sum(e.q * coalesce(e.custo, 0)) as ct,
           (array_agg(e.custo order by e.o desc) filter (where e.custo is not null))[1] as ultimo,
           bool_or(e.sem) as sem
    from (
      select (x->>'produtoId')::uuid as produto_id, nullif(x->>'gradeId', '')::uuid as grade_id,
             coalesce((x->>'quantidade')::numeric, 0) as q, (x->>'custo')::numeric as custo,
             coalesce((x->>'semEstoque')::boolean, false) as sem, t.o
      from jsonb_array_elements(case when jsonb_typeof(p_efeitos) = 'array' then p_efeitos else '[]'::jsonb end) with ordinality as t(x, o)
    ) e
    join estoque_produtos p on p.id = e.produto_id
    left join estoque_produto_grade g on g.id = e.grade_id and g.produto_id = e.produto_id
    -- Só onde há saldo próprio: produto sem variação (e que não é kit) ou a linha da grade dele
    where (e.grade_id is null and p.formato not in ('variacao', 'kit')) or g.id is not null
    group by e.produto_id, e.grade_id
  ),
  antigo as (
    select x.produto_id, x.grade_id, round(sum(x.quantidade), 3) as q, sum(x.quantidade * coalesce(x.custo_unitario, 0)) as ct
    from estoque_extrato x
    where x.origem = p_origem and x.origem_id = p_origem_id
    group by x.produto_id, x.grade_id
  ),
  k as (
    select coalesce(n.produto_id, a.produto_id) as produto_id, coalesce(n.grade_id, a.grade_id) as grade_id,
           n.produto_id is not null as novo, coalesce(n.sem, false) as sem,
           case when coalesce(n.sem, false) then 0 else coalesce(n.q, 0) end as nq, coalesce(n.ct, 0) as nct, n.ultimo,
           coalesce(a.q, 0) as aq, coalesce(a.ct, 0) as act
    from novo n
    full join antigo a
      on a.produto_id = n.produto_id
     and coalesce(a.grade_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce(n.grade_id, '00000000-0000-0000-0000-000000000000'::uuid)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'produtoId', k.produto_id, 'gradeId', k.grade_id, 'novo', k.novo, 'sem', k.sem,
           'nq', k.nq, 'nct', k.nct, 'ultimo', k.ultimo, 'aq', k.aq,
           -- Mudou: saiu do documento, mudou a quantidade ou (na compra) o custo de cada unidade
           'mudou', k.sem or not k.novo or k.nq <> k.aq
                    or (v_compra and (case when k.nq <> 0 then round(k.nct / k.nq, 4) end) is distinct from (case when k.aq <> 0 then round(k.act / k.aq, 4) end)))),
         '[]'::jsonb)
    into v_chaves
  from k;

  if jsonb_array_length(v_chaves) = 0 then
    return v_saldos;
  end if;

  if v_aplicar then
    -- Travas em ordem de id (produto, depois linha da grade), como na venda do PDV: não se travam em ciclo
    perform 1 from estoque_produtos p
     where p.id in (select (x->>'produtoId')::uuid from jsonb_array_elements(v_chaves) x where x->>'gradeId' is null)
     order by p.id
     for update;
    perform 1 from estoque_produto_grade g
     where g.id in (select (x->>'gradeId')::uuid from jsonb_array_elements(v_chaves) x where x->>'gradeId' is not null)
     order by g.id
     for update;

    with k as (
      select (x->>'produtoId')::uuid as produto_id, (x->>'gradeId')::uuid as grade_id, (x->>'novo')::boolean as novo,
             (x->>'sem')::boolean as sem, (x->>'nq')::numeric as nq, (x->>'nct')::numeric as nct,
             (x->>'ultimo')::numeric as ultimo, (x->>'aq')::numeric as aq, (x->>'mudou')::boolean as mudou
      from jsonb_array_elements(v_chaves) x
    ),
    c as (
      select k.*,
             v_compra and k.mudou and not k.sem and k.nq > 0 as recalcula,
             v_compra and k.mudou and k.novo and k.ultimo is not null as ultima
      from k
    ),
    up as (
      update estoque_produtos p set
        estoque = round(p.estoque + c.nq - c.aq, 3),
        custo_medio = case when c.recalcula
                           then round((greatest(p.estoque - c.aq, 0) * coalesce(p.custo_medio, p.custo_atual, 0) + c.nct)
                                      / (greatest(p.estoque - c.aq, 0) + c.nq), 4)
                           else p.custo_medio end,
        custo_ultima_compra = case when c.ultima then round(c.ultimo, 4) else p.custo_ultima_compra end
      from c
      where c.grade_id is null and p.id = c.produto_id and (c.nq <> c.aq or c.recalcula or c.ultima)
      returning p.id, null::uuid as grade_id, p.estoque, p.custo_medio, p.custo_ultima_compra
    ),
    ug as (
      update estoque_produto_grade g set
        estoque = round(g.estoque + c.nq - c.aq, 3),
        custo_medio = case when c.recalcula
                           then round((greatest(g.estoque - c.aq, 0) * coalesce(g.custo_medio, g.custo_atual, pp.custo_medio, pp.custo_atual, 0) + c.nct)
                                      / (greatest(g.estoque - c.aq, 0) + c.nq), 4)
                           else g.custo_medio end,
        custo_ultima_compra = case when c.ultima then round(c.ultimo, 4) else g.custo_ultima_compra end
      from c
      join estoque_produtos pp on pp.id = c.produto_id
      where c.grade_id = g.id and (c.nq <> c.aq or c.recalcula or c.ultima)
      returning g.produto_id as id, g.id as grade_id, g.estoque, g.custo_medio, g.custo_ultima_compra
    )
    select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'gradeId', s.grade_id, 'estoque', s.estoque,
                                                 'custoMedio', s.custo_medio, 'custoUltimaCompra', s.custo_ultima_compra)), '[]'::jsonb)
      into v_saldos
    from (select * from up union all select * from ug) s;
  end if;

  -- Extrato: as linhas que mudaram saem (e entram de novo abaixo); as iguais acompanham a data e a descrição
  delete from estoque_extrato x
   using jsonb_array_elements(v_chaves) j
   where x.origem = p_origem and x.origem_id = p_origem_id
     and (j->>'mudou')::boolean
     and x.produto_id = (j->>'produtoId')::uuid
     and x.grade_id is not distinct from (j->>'gradeId')::uuid;

  update estoque_extrato x
     set data = v_data, momento = v_momento, documento = v_doc, descricao = v_desc
   where x.origem = p_origem and x.origem_id = p_origem_id
     and (x.data, x.momento, x.documento, x.descricao) is distinct from (v_data, v_momento, v_doc, v_desc);

  insert into estoque_extrato (origem, origem_id, documento, descricao, data, momento, produto_id, grade_id, quantidade, custo_unitario, custo_medio)
  select p_origem, p_origem_id, v_doc, v_desc, v_data, v_momento, j.produto_id, j.grade_id, j.nq,
         case when v_compra then round(j.nct / j.nq, 4) else cu.unitario end, cu.medio
  from (
    select (x->>'produtoId')::uuid as produto_id, (x->>'gradeId')::uuid as grade_id, (x->>'nq')::numeric as nq, (x->>'nct')::numeric as nct
    from jsonb_array_elements(v_chaves) x
    where (x->>'mudou')::boolean and (x->>'novo')::boolean and not (x->>'sem')::boolean and (x->>'nq')::numeric <> 0
  ) j
  cross join lateral estoque_custos(j.produto_id, j.grade_id) cu;

  return v_saldos;
end $$;

/*
 * Produtos (ou linhas da grade) cujo saldo não bate com a soma do extrato: deveria vir vazio. Kit e o produto com
 * variação (o saldo fica na grade) não entram.
 */
create or replace function estoque_divergencias() returns table (produto_id uuid, grade_id uuid, estoque numeric, extrato numeric)
language sql stable as $$
  select p.id, null::uuid, p.estoque, coalesce(s.q, 0)
  from estoque_produtos p
  left join (select e.produto_id, sum(e.quantidade) as q from estoque_extrato e where e.grade_id is null group by e.produto_id) s on s.produto_id = p.id
  where p.formato not in ('variacao', 'kit') and round(p.estoque - coalesce(s.q, 0), 3) <> 0
  union all
  select g.produto_id, g.id, g.estoque, coalesce(s.q, 0)
  from estoque_produto_grade g
  left join (select e.grade_id, sum(e.quantidade) as q from estoque_extrato e where e.grade_id is not null group by e.grade_id) s on s.grade_id = g.id
  where round(g.estoque - coalesce(s.q, 0), 3) <> 0
$$;

/* ---------- Histórico: o que já existe vira extrato (de todas as empresas) ---------- */

select set_config('app.plataforma', 'on', true);

select extrato_lancar_movimentacao(m) from estoque_movimentacoes m;
select extrato_lancar_venda(v) from vendas_pdv v;

-- Compras com o estoque lançado e OS com o estoque baixado (pelo navegador): o extrato registra o efeito, sem mexer no
-- saldo (aplicar = false). O momento é a data + hora "HH:MM" do documento (sem ela, o começo do dia), em Brasília.
do $$
declare
  r record;
begin
  for r in
    select c.id, c.tenant_id, c.numero, c.dados || jsonb_build_object('movimento', c.movimento, 'tipoCompra', c.tipo_compra) as doc,
           coalesce(c.data_recebimento, c.data_compra) as data, c.dados->>'horaRecebimento' as hora,
           concat_ws(' · ', nullif(c.fornecedor_nome, ''), case when coalesce(c.nf, '') <> '' then 'NF ' || c.nf end) as descricao
    from compras c
    where c.dados->>'estoqueLancado' = 'true'
  loop
    perform set_config('app.tenant_id', r.tenant_id::text, true);
    perform estoque_aplicar('compra', r.id, compra_efeitos(r.doc), jsonb_build_object(
      'aplicar', false, 'custoMedio', true, 'data', r.data, 'documento', r.numero::text, 'descricao', r.descricao,
      'momento', (r.data::text || ' ' || case when coalesce(r.hora, '') ~ '^\d{2}:\d{2}$' then r.hora else '00:00' end)::timestamp at time zone 'America/Sao_Paulo'));
  end loop;

  for r in
    select o.id, o.tenant_id, o.numero, o.dados || jsonb_build_object('situacao', o.situacao) as doc,
           o.data_inicio as data, o.dados->>'horaInicio' as hora, coalesce(o.dados->>'clienteNome', '') as descricao
    from ordens_servico o
    where o.dados->>'estoqueBaixado' = 'true'
  loop
    perform set_config('app.tenant_id', r.tenant_id::text, true);
    perform estoque_aplicar('ordem_servico', r.id, os_efeitos(r.doc), jsonb_build_object(
      'aplicar', false, 'data', r.data, 'documento', r.numero::text, 'descricao', r.descricao,
      'momento', (r.data::text || ' ' || case when coalesce(r.hora, '') ~ '^\d{2}:\d{2}$' then r.hora else '00:00' end)::timestamp at time zone 'America/Sao_Paulo'));
  end loop;

  perform set_config('app.tenant_id', '', true);
end $$;

-- O que os documentos não explicam: "Saldo anterior ao extrato", na data do cadastro do produto (ou da linha da grade)
insert into estoque_extrato (tenant_id, origem, descricao, data, momento, produto_id, grade_id, quantidade, custo_unitario, custo_medio)
select p.tenant_id, 'implantacao', 'Saldo anterior ao extrato',
       (coalesce(g.criado_em, p.criado_em) at time zone 'America/Sao_Paulo')::date, coalesce(g.criado_em, p.criado_em),
       d.produto_id, d.grade_id, round(d.estoque - d.extrato, 3), k.unitario, k.medio
from estoque_divergencias() d
join estoque_produtos p on p.id = d.produto_id
left join estoque_produto_grade g on g.id = d.grade_id
cross join lateral estoque_custos(d.produto_id, d.grade_id) k;

select conceder_app();
