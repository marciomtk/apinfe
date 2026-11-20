-- =====================================================================================
-- 0088 — Venda do PDV atômica, no banco
--
-- A venda inteira vira UMA chamada (registrar_venda_pdv), dentro da transação da requisição: ou grava tudo,
-- ou nada. Antes o estoque era baixado depois, pelo navegador, e podia falhar sozinho.
--   - idempotente: o mesmo id (o front repete a venda quando a rede falha) devolve a venda já gravada, sem
--     duplicar; repetições simultâneas esperam numa trava pelo id (pg_advisory_xact_lock);
--   - caixa travado em modo compartilhado (FOR SHARE): várias vendas no mesmo caixa ao mesmo tempo, mas o
--     fechamento (que trava a sessão para atualizar) espera as vendas em andamento e nenhuma cai num caixa fechado;
--   - estoque: o consumo (produto, variação, kit nos componentes, ficha técnica nos insumos) é calculado no banco
--     com o cadastro atual; as linhas são travadas em ordem de id (vendas simultâneas não se travam em ciclo) e o
--     saldo é atualizado de forma relativa (estoque = estoque − quantidade), sem perda de atualização;
--   - o consumo aplicado fica gravado na venda: a exclusão devolve exatamente o que saiu;
--   - lock_timeout de 5 s: nunca espera indefinidamente (a API repete em caso de deadlock/espera).
-- Erros de regra usam SQLSTATE próprios (PV400/PV403/PV404/PV409), traduzidos pela API para 400/403/404/409.
-- =====================================================================================

-- O que a venda tirou do estoque: [{ produtoId, gradeId, quantidade }]
alter table vendas_pdv add column consumo jsonb not null default '[]';

/*
 * Consumo de estoque dos itens vendidos (mesmas regras do front, fichaTecnica.ts):
 *  - kit → os componentes do cadastro (quantidade por kit × kits vendidos);
 *  - controla estoque → o próprio produto (com variação: a linha da grade vendida);
 *  - não controla, com ficha técnica (do produto ou da linha da grade) → os insumos, proporcionais ao rendimento;
 *  - não controla, sem ficha → nada.
 * Somado por produto/linha e arredondado em 3 casas.
 */
create or replace function pdv_consumo(p_itens jsonb) returns table (produto_id uuid, grade_id uuid, quantidade numeric)
language sql stable as $$
  with itens as (
    select (i->>'produtoId')::uuid as produto_id, nullif(i->>'gradeId', '')::uuid as grade_id, (i->>'quantidade')::numeric as qtd
    from jsonb_array_elements(coalesce(p_itens, '[]')) i
  ),
  base as (
    select it.produto_id, it.grade_id, it.qtd
    from itens it
    join estoque_produtos p on p.id = it.produto_id
    where p.formato <> 'kit'
    union all
    select (k->>'produtoId')::uuid, nullif(k->>'gradeId', '')::uuid, (k->>'quantidade')::numeric * it.qtd
    from itens it
    join estoque_produtos p on p.id = it.produto_id and p.formato = 'kit'
    cross join lateral jsonb_array_elements(coalesce(p.kit, '[]')) k
  ),
  consumo as (
    select b.produto_id, b.grade_id, b.qtd
    from base b
    join estoque_produtos p on p.id = b.produto_id
    where p.controla_estoque
    union all
    select (x.ins->>'produtoId')::uuid, null::uuid,
           round((x.ins->>'quantidade')::numeric * b.qtd
                 / case when coalesce((f.ficha->>'rendimento')::numeric, 0) > 0 then (f.ficha->>'rendimento')::numeric else 1 end, 3)
    from base b
    join estoque_produtos p on p.id = b.produto_id and not p.controla_estoque
    left join estoque_produto_grade g on g.id = b.grade_id
    cross join lateral (select case when b.grade_id is not null then g.ficha_tecnica else p.ficha_tecnica end as ficha) f
    cross join lateral (
      select n as ins from jsonb_array_elements(coalesce(f.ficha->'nos', '[]')) n where coalesce(n->>'tipo', 'insumo') <> 'secao'
      union all
      select s from jsonb_array_elements(coalesce(f.ficha->'nos', '[]')) n
      cross join lateral jsonb_array_elements(coalesce(n->'itens', '[]')) s
      where n->>'tipo' = 'secao'
    ) x
    where coalesce(x.ins->>'produtoId', '') <> '' and coalesce((x.ins->>'quantidade')::numeric, 0) > 0
  )
  select c.produto_id, c.grade_id, round(sum(c.qtd), 3)
  from consumo c
  group by c.produto_id, c.grade_id
  having round(sum(c.qtd), 3) <> 0
$$;

/*
 * Aplica o consumo no saldo (p_sinal −1 = baixa, +1 = devolve). Trava as linhas em ordem de id antes de
 * atualizar (duas vendas com os mesmos produtos em ordens diferentes não se travam em ciclo) e devolve os
 * saldos novos [{ id, gradeId, estoque }] para a tela atualizar sem nova consulta.
 */
create or replace function pdv_aplicar_estoque(p_consumo jsonb, p_sinal integer) returns jsonb language plpgsql as $$
declare
  v_saldos jsonb;
begin
  if coalesce(jsonb_array_length(p_consumo), 0) = 0 then
    return '[]';
  end if;
  perform 1 from estoque_produtos p
   where p.id in (select (c->>'produtoId')::uuid from jsonb_array_elements(p_consumo) c where nullif(c->>'gradeId', '') is null)
   order by p.id
   for update;
  perform 1 from estoque_produto_grade g
   where g.id in (select (c->>'gradeId')::uuid from jsonb_array_elements(p_consumo) c where nullif(c->>'gradeId', '') is not null)
   order by g.id
   for update;
  with c as (
    select (x->>'produtoId')::uuid as produto_id, nullif(x->>'gradeId', '')::uuid as grade_id, (x->>'quantidade')::numeric as qtd
    from jsonb_array_elements(p_consumo) x
  ),
  up as (
    update estoque_produtos p set estoque = round(p.estoque + p_sinal * c.qtd, 3)
    from c
    where c.grade_id is null and p.id = c.produto_id and p.formato <> 'variacao'
    returning p.id, null::uuid as grade_id, p.estoque
  ),
  ug as (
    update estoque_produto_grade g set estoque = round(g.estoque + p_sinal * c.qtd, 3)
    from c
    where c.grade_id is not null and g.id = c.grade_id and g.produto_id = c.produto_id
    returning g.produto_id as id, g.id as grade_id, g.estoque
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'gradeId', s.grade_id, 'estoque', s.estoque)), '[]')
    into v_saldos
  from (select * from up union all select * from ug) s;
  return v_saldos;
end $$;

/** Venda (linha da tabela) → JSON da API */
create or replace function venda_pdv_json(v vendas_pdv) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', v.id, 'numero', v.numero, 'sessaoId', v.sessao_id, 'clienteId', v.cliente_id, 'total', v.total,
    'nfce', v.nfce, 'receitaId', v.receita_id, 'criadoEm', v.criado_em, 'dados', v.dados
  )
$$;

/*
 * Grava a venda do PDV (já validada pela API: itens, totais e pagamentos conferem). p = a venda como o front
 * manda + sessaoId e administrador (perfil do usuário logado). Devolve a venda (venda_pdv_json) + saldos;
 * com repetida = true quando o id já estava gravado.
 */
create or replace function registrar_venda_pdv(p jsonb) returns jsonb language plpgsql as $$
declare
  v_id               uuid := (p->>'id')::uuid;
  v_sessao_id        uuid := (p->>'sessaoId')::uuid;
  v_admin            boolean := coalesce((p->>'administrador')::boolean, false);
  v_hoje             date := (now() at time zone 'America/Sao_Paulo')::date;
  v_total            numeric(15, 2) := (p->>'total')::numeric;
  v_troco            numeric(15, 2) := coalesce((p->>'troco')::numeric, 0);
  v_sessao           record;
  v_existente        vendas_pdv;
  v_venda            vendas_pdv;
  v_pg               record;
  v_categoria        uuid;
  v_conta_padrao     uuid;
  v_conta_lida       boolean := false;
  v_conta            uuid;
  v_dinheiro         numeric(15, 2);
  v_valor            numeric(15, 2);
  v_tira             numeric(15, 2);
  v_qtd              integer;
  v_centavos         bigint;
  v_base             bigint;
  v_valor_parcela    numeric(15, 2);
  v_primeiro         date;
  v_avista           boolean;
  v_grupo            text;
  v_parcela_id       uuid;
  v_n_parcela        integer := 0;
  v_soma             numeric(15, 2) := 0;
  v_lancamento       uuid;
  v_numero           bigint;
  v_descricao        text;
  v_consumo          jsonb;
  v_saldos           jsonb;
  v_pagamentos       jsonb := '[]';
  v_principal        text;
begin
  -- Nunca espera indefinidamente por uma trava: a API repete a venda (mesmo id) se der tempo esgotado
  perform set_config('lock_timeout', '5s', true);

  -- Idempotência: repetições do mesmo id esperam aqui e recebem a venda já gravada
  perform pg_advisory_xact_lock(hashtextextended('venda_pdv:' || v_id::text, 0));
  select * into v_existente from vendas_pdv where id = v_id;
  if found then
    return venda_pdv_json(v_existente) || jsonb_build_object('saldos', '[]'::jsonb, 'repetida', true);
  end if;

  -- Caixa aberto, travado em modo compartilhado (o fechamento espera esta venda terminar)
  select s.conta_id, s.fechada_em, (s.aberta_em at time zone 'America/Sao_Paulo')::date as dia
    into v_sessao
  from caixa_sessoes s
  where s.id = v_sessao_id
  for share;
  if not found then
    raise exception 'Abertura de caixa não encontrada' using errcode = 'PV404';
  end if;
  if v_sessao.fechada_em is not null then
    raise exception 'Este caixa já foi fechado. Abra o caixa novamente para continuar.' using errcode = 'PV409';
  end if;
  if not v_admin
     and exists (select 1 from conta_caixa_usuarios where conta_id = v_sessao.conta_id)
     and not exists (select 1 from conta_caixa_usuarios where conta_id = v_sessao.conta_id and usuario_id = app_usuario_id()) then
    raise exception 'Seu usuário não está vinculado a este caixa' using errcode = 'PV403';
  end if;

  -- Formas de pagamento: todas da empresa; o troco só sai do dinheiro
  if exists (
    select 1 from jsonb_array_elements(p->'pagamentos') e
    where not exists (select 1 from formas_pagamento f where f.id = (e->>'formaPagamentoId')::uuid)
  ) then
    raise exception 'Forma de pagamento não encontrada. Recarregue a tela.' using errcode = 'PV400';
  end if;
  select coalesce(sum((e->>'valor')::numeric), 0) into v_dinheiro
  from jsonb_array_elements(p->'pagamentos') e
  join formas_pagamento f on f.id = (e->>'formaPagamentoId')::uuid
  where f.meio_nfe = '01';
  if v_troco > v_dinheiro + 0.009 then
    raise exception 'Só o pagamento em dinheiro pode gerar troco.' using errcode = 'PV400';
  end if;

  -- Categoria da receita: operação padrão "Frente de caixa"
  select cp.categoria_id into v_categoria
  from categorias_padrao cp
  join categorias_financeiras c on c.id = cp.categoria_id
  where cp.operacao = 'frente-de-caixa' and c.tipo = 'receita' and c.pai_id is not null;
  if v_categoria is null then
    raise exception 'Defina a categoria de "Frente de caixa" em Financeiro → Categorias (categorias padrão).' using errcode = 'PV400';
  end if;

  -- Estoque: produtos da venda existem; variação sempre pela linha da grade
  if exists (
    select 1 from jsonb_array_elements(p->'itens') i
    where not exists (select 1 from estoque_produtos ep where ep.id = (i->>'produtoId')::uuid)
  ) then
    raise exception 'Um produto da venda não foi encontrado (pode ter sido excluído). Recarregue a tela.' using errcode = 'PV409';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('produtoId', c.produto_id, 'gradeId', c.grade_id, 'quantidade', c.quantidade) order by c.produto_id, c.grade_id), '[]')
    into v_consumo
  from pdv_consumo(p->'itens') c;
  if exists (
    select 1 from jsonb_array_elements(v_consumo) c
    join estoque_produtos ep on ep.id = (c->>'produtoId')::uuid
    where nullif(c->>'gradeId', '') is null and ep.formato = 'variacao'
  ) then
    raise exception 'Produto com variação sem a variação escolhida (o estoque fica em cada variação). Confira o item ou a ficha técnica.' using errcode = 'PV409';
  end if;
  v_saldos := pdv_aplicar_estoque(v_consumo, -1);

  -- Número da venda e a conta a receber (sem conta a receber quando o total é zero)
  v_numero := proximo_numero(app_tenant_id(), 'venda_pdv');
  v_descricao := 'Venda PDV nº ' || lpad(v_numero::text, 6, '0');
  if v_total > 0 then
    insert into lancamentos (tipo, pessoa_id, competencia, descricao, valor, categoria_id, codigo_referencia, forma_pagamento_id, anexos, origem)
    values ('receita', nullif(p->>'clienteId', '')::uuid, v_hoje, v_descricao, v_total, v_categoria, '',
            (p->'pagamentos'->0->>'formaPagamentoId')::uuid, '[]', 'pdv')
    returning id into v_lancamento;
  end if;

  -- Uma parcela por pagamento (ou várias, no parcelado): à vista / gera quitado já recebido no caixa
  for v_pg in
    select e.pg, f.id, f.nome, f.meio_nfe, f.conta_financeira_id, f.gera_quitado, f.prazo_dias, f.max_parcelas
    from jsonb_array_elements(p->'pagamentos') with ordinality as e(pg, ordem)
    join formas_pagamento f on f.id = (e.pg->>'formaPagamentoId')::uuid
    order by e.ordem
  loop
    v_grupo := case v_pg.meio_nfe when '01' then 'dinheiro' when '03' then 'credito' when '04' then 'debito' when '17' then 'pix' else 'outros' end;
    v_pagamentos := v_pagamentos || jsonb_build_array(jsonb_build_object(
      'formaPagamentoId', v_pg.id,
      'nome', coalesce(nullif(v_pg.pg->>'nome', ''), v_pg.nome),
      'valor', (v_pg.pg->>'valor')::numeric,
      'parcelas', greatest(coalesce((v_pg.pg->>'parcelas')::integer, 1), 1),
      'forma', v_grupo
    ));
    v_valor := (v_pg.pg->>'valor')::numeric;
    -- O troco sai do dinheiro: entra no caixa só o que fica
    if v_troco > 0 and v_grupo = 'dinheiro' then
      v_tira := least(v_troco, v_valor);
      v_valor := v_valor - v_tira;
      v_troco := v_troco - v_tira;
    end if;
    continue when v_valor <= 0 or v_lancamento is null;

    v_centavos := round(v_valor * 100)::bigint;
    v_qtd := least(greatest(coalesce((v_pg.pg->>'parcelas')::integer, 1), 1), greatest(v_pg.max_parcelas, 1), v_centavos)::integer;
    v_avista := v_pg.gera_quitado or v_qtd <= 1;
    v_conta := null;
    if v_avista then
      if v_grupo = 'dinheiro' then
        v_conta := v_sessao.conta_id;
      elsif v_pg.conta_financeira_id is not null then
        v_conta := v_pg.conta_financeira_id;
      else
        if not v_conta_lida then
          select cp.conta_id into v_conta_padrao from contas_padrao cp where cp.operacao = 'recebimentos' and cp.conta_id is not null;
          if v_conta_padrao is null then
            select cf.id into v_conta_padrao from contas_financeiras cf where cf.padrao limit 1;
          end if;
          v_conta_lida := true;
        end if;
        if v_conta_padrao is null then
          raise exception 'Defina a conta padrão de recebimentos em Financeiro → Contas padrão.' using errcode = 'PV400';
        end if;
        v_conta := v_conta_padrao;
      end if;
    end if;

    v_primeiro := v_hoje + v_pg.prazo_dias;
    v_base := v_centavos / v_qtd;
    for i in 1..v_qtd loop
      v_n_parcela := v_n_parcela + 1;
      -- Divide em centavos; a diferença vai na 1ª parcela
      v_valor_parcela := (v_base + case when i = 1 then v_centavos - v_base * v_qtd else 0 end) / 100.0;
      v_soma := v_soma + v_valor_parcela;
      insert into lancamento_parcelas (lancamento_id, numero, vencimento, previsao, valor, forma_pagamento_id, anexos)
      values (v_lancamento, v_n_parcela, (v_primeiro + make_interval(months => i - 1))::date, (v_primeiro + make_interval(months => i - 1))::date,
              v_valor_parcela, v_pg.id, '[]')
      returning id into v_parcela_id;
      if v_avista then
        -- Recebido agora: baixa no dia do caixa (num caixa reaberto de outro dia, a data daquele caixa)
        insert into parcela_baixas (parcela_id, data, valor, conta_id, forma_pagamento_id)
        values (v_parcela_id, v_sessao.dia, v_valor_parcela, v_conta, v_pg.id);
      end if;
      insert into caixa_movimentos (sessao_id, tipo, descricao, valor, grupo, forma_pagamento_id, origem, origem_id, lancamento_id, parcela_numero)
      values (v_sessao_id, case when v_avista then 'recebimento' else 'a_prazo' end, v_descricao, v_valor_parcela, v_grupo, v_pg.id,
              'pdv', v_id::text, v_lancamento, v_n_parcela);
    end loop;
  end loop;

  if v_lancamento is not null then
    if v_n_parcela = 0 then
      raise exception 'Informe a forma de pagamento.' using errcode = 'PV400';
    end if;
    -- Valor = soma das parcelas (o que de fato entrou); parcelamento = quantidade de parcelas
    update lancamentos set valor = v_soma, parcelamento = case when v_n_parcela > 1 then v_n_parcela else 0 end where id = v_lancamento;
  end if;

  select x->>'forma' into v_principal from jsonb_array_elements(v_pagamentos) x order by (x->>'valor')::numeric desc limit 1;
  insert into vendas_pdv (id, numero, sessao_id, cliente_id, total, receita_id, dados, consumo)
  values (
    v_id, v_numero, v_sessao_id, nullif(p->>'clienteId', '')::uuid, v_total, v_lancamento,
    (p - 'id' - 'sessaoId' - 'administrador' - 'pagamentos')
      || jsonb_build_object('forma', coalesce(v_principal, 'outros'), 'pagamentos', v_pagamentos, 'contaCaixaId', v_sessao.conta_id),
    v_consumo
  )
  returning * into v_venda;
  return venda_pdv_json(v_venda) || jsonb_build_object('saldos', v_saldos, 'repetida', false);
end $$;

/*
 * Exclui a venda (NFC-e não emitida) com o caixa dela aberto: devolve ao estoque exatamente o que saiu, tira os
 * recebimentos do caixa e a conta a receber. Recusa se uma parcela a prazo já foi recebida depois (estorne antes).
 */
create or replace function excluir_venda_pdv(p_id uuid, p_admin boolean) returns jsonb language plpgsql as $$
declare
  v       record;
  v_sessao record;
  v_saldos jsonb;
begin
  perform set_config('lock_timeout', '5s', true);
  select id, numero, sessao_id, nfce, receita_id, consumo into v from vendas_pdv where id = p_id for update;
  if not found then
    raise exception 'Venda não encontrada' using errcode = 'PV404';
  end if;
  if v.nfce = 'emitida' then
    raise exception 'A venda nº % tem NFC-e emitida e não pode ser excluída. Cancele a nota antes.', v.numero using errcode = 'PV409';
  end if;
  select conta_id, fechada_em into v_sessao from caixa_sessoes where id = v.sessao_id for share;
  if v_sessao.fechada_em is not null then
    raise exception 'O caixa da venda nº % já foi fechado. Reabra o caixa para excluir a venda.', v.numero using errcode = 'PV409';
  end if;
  if not p_admin
     and exists (select 1 from conta_caixa_usuarios where conta_id = v_sessao.conta_id)
     and not exists (select 1 from conta_caixa_usuarios where conta_id = v_sessao.conta_id and usuario_id = app_usuario_id()) then
    raise exception 'Seu usuário não está vinculado a este caixa' using errcode = 'PV403';
  end if;
  if v.receita_id is not null and exists (
    select 1
    from parcela_baixas b
    join lancamento_parcelas lp on lp.id = b.parcela_id
    where lp.lancamento_id = v.receita_id
      and exists (select 1 from caixa_movimentos m where m.lancamento_id = v.receita_id and m.parcela_numero = lp.numero and m.tipo = 'a_prazo')
  ) then
    raise exception 'A venda nº % tem parcelas recebidas depois em Contas a receber. Estorne esses recebimentos antes de excluir.', v.numero using errcode = 'PV409';
  end if;

  v_saldos := pdv_aplicar_estoque(v.consumo, 1);
  if v.receita_id is not null then
    delete from caixa_movimentos where lancamento_id = v.receita_id;
    delete from parcela_baixas where parcela_id in (select id from lancamento_parcelas where lancamento_id = v.receita_id);
    delete from lancamento_parcelas where lancamento_id = v.receita_id;
  end if;
  delete from vendas_pdv where id = p_id;
  if v.receita_id is not null then
    delete from lancamentos where id = v.receita_id;
  end if;
  return jsonb_build_object('excluida', true, 'saldos', v_saldos);
end $$;

-- Vendas gravadas antes desta migração (o estoque delas saiu pelo navegador, com as mesmas regras):
-- guarda o consumo para a exclusão devolver certo
select set_config('app.plataforma', 'on', true);
update vendas_pdv v
   set consumo = coalesce((
     select jsonb_agg(jsonb_build_object('produtoId', c.produto_id, 'gradeId', c.grade_id, 'quantidade', c.quantidade) order by c.produto_id, c.grade_id)
     from pdv_consumo(v.dados->'itens') c
   ), '[]')
 where v.consumo = '[]';

/* ---------- Índices da busca do PDV (código de barras a cada leitura) ---------- */
create index if not exists estoque_produtos_ean_idx on estoque_produtos (tenant_id, ean) where ean <> '';
create index if not exists estoque_produto_grade_ean_idx on estoque_produto_grade (tenant_id, ean) where ean <> '';

-- Busca por parte do nome (ILIKE '%texto%'): índice trigram, quando a extensão pg_trgm estiver disponível
do $$
begin
  begin
    create extension if not exists pg_trgm;
  exception when others then
    raise notice 'pg_trgm indisponível (%): a busca por nome segue sem índice trigram', sqlerrm;
  end;
  if exists (select 1 from pg_extension where extname = 'pg_trgm') then
    execute 'create index if not exists estoque_produtos_nome_trgm_idx on estoque_produtos using gin (nome gin_trgm_ops)';
  end if;
end $$;

select conceder_app();
