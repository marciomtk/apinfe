-- =====================================================================================
-- 0090 — Alterar uma venda do PDV ("Editar" em Últimos pedidos), no banco e atômico
--
-- alterar_venda_pdv regrava a venda com o mesmo id e número, numa transação só (tudo ou nada):
--   - estoque: aplica só a DIFERENÇA entre o consumo gravado e o novo (o que sai a mais baixa, o que sai a menos
--     volta), com as linhas travadas em ordem de id, como na venda;
--   - financeiro: a conta a receber da venda continua a mesma (id, código, categoria e competência); as parcelas,
--     baixas e recebimentos no caixa são refeitos com os pagamentos novos, na data e no caixa da venda;
--   - mesmas regras da exclusão: NFC-e não emitida, caixa da venda aberto (FOR SHARE: o fechamento espera),
--     usuário vinculado ao caixa e nenhuma parcela a prazo recebida depois em Contas a receber;
--   - a mesma trava da gravação (pg_advisory_xact_lock pelo id): alteração e repetição da venda não correm juntas.
-- A gravação e a alteração usam as mesmas conferências (pdv_conferir_venda) e o mesmo comando das parcelas
-- (pdv_gravar_pagamentos): uma regra só para as duas.
-- =====================================================================================

/*
 * Conferências da venda no banco (gravar e alterar): formas da empresa, troco só do dinheiro, conta padrão de
 * recebimentos quando precisa, categoria "Frente de caixa", produtos existentes, consumo de estoque calculado e
 * produto com variação sempre pela linha da grade. Devolve o resumo dos pagamentos gravado na venda, a forma
 * principal, a conta padrão, a categoria e o consumo.
 */
create or replace function pdv_conferir_venda(
  p jsonb,
  out o_pagamentos jsonb,
  out o_principal text,
  out o_conta_padrao uuid,
  out o_categoria uuid,
  out o_consumo jsonb
) language plpgsql stable as $$
declare
  v_troco              numeric(15, 2) := coalesce((p->>'troco')::numeric, 0);
  v_formas             integer;
  v_dinheiro           numeric(15, 2);
  v_precisa_conta      boolean;
  v_produto_faltando   boolean;
  v_variacao_sem_grade boolean;
begin
  -- Pagamentos numa consulta: formas da empresa, dinheiro (troco), resumo gravado na venda e se precisa da conta padrão
  select count(*),
         coalesce(sum(x.valor) filter (where x.meio_nfe = '01'), 0),
         coalesce(jsonb_agg(jsonb_build_object('formaPagamentoId', x.forma_id, 'nome', x.nome, 'valor', x.valor, 'parcelas', x.parcelas, 'forma', x.grupo) order by x.ordem), '[]'),
         (array_agg(x.grupo order by x.valor desc, x.ordem))[1],
         coalesce(bool_or(x.meio_nfe <> '01' and x.conta_financeira_id is null and (x.gera_quitado or x.parcelas <= 1 or x.max_parcelas <= 1)), false)
    into v_formas, v_dinheiro, o_pagamentos, o_principal, v_precisa_conta
  from (
    select e.ordem, f.id as forma_id, coalesce(nullif(e.pg->>'nome', ''), f.nome) as nome, (e.pg->>'valor')::numeric as valor,
           greatest(coalesce((e.pg->>'parcelas')::integer, 1), 1) as parcelas, f.meio_nfe, f.conta_financeira_id, f.gera_quitado, f.max_parcelas,
           case f.meio_nfe when '01' then 'dinheiro' when '03' then 'credito' when '04' then 'debito' when '17' then 'pix' else 'outros' end as grupo
    from jsonb_array_elements(p->'pagamentos') with ordinality as e(pg, ordem)
    join formas_pagamento f on f.id = (e.pg->>'formaPagamentoId')::uuid
  ) x;
  if v_formas <> jsonb_array_length(p->'pagamentos') then
    raise exception 'Forma de pagamento não encontrada. Recarregue a tela.' using errcode = 'PV400';
  end if;
  if v_troco > v_dinheiro + 0.009 then
    raise exception 'Só o pagamento em dinheiro pode gerar troco.' using errcode = 'PV400';
  end if;
  if v_precisa_conta then
    select cp.conta_id into o_conta_padrao from contas_padrao cp where cp.operacao = 'recebimentos' and cp.conta_id is not null;
    if o_conta_padrao is null then
      select cf.id into o_conta_padrao from contas_financeiras cf where cf.padrao limit 1;
    end if;
    if o_conta_padrao is null then
      raise exception 'Defina a conta padrão de recebimentos em Financeiro → Contas padrão.' using errcode = 'PV400';
    end if;
  end if;

  -- Categoria da receita: operação padrão "Frente de caixa"
  select cp.categoria_id into o_categoria
  from categorias_padrao cp
  join categorias_financeiras cat on cat.id = cp.categoria_id
  where cp.operacao = 'frente-de-caixa' and cat.tipo = 'receita' and cat.pai_id is not null;
  if o_categoria is null then
    raise exception 'Defina a categoria de "Frente de caixa" em Financeiro → Categorias (categorias padrão).' using errcode = 'PV400';
  end if;

  -- Estoque: produtos da venda existem; consumo calculado; variação sempre pela linha da grade
  select coalesce(bool_or(ep.id is null), false) into v_produto_faltando
  from jsonb_array_elements(p->'itens') i
  left join estoque_produtos ep on ep.id = (i->>'produtoId')::uuid;
  if v_produto_faltando then
    raise exception 'Um produto da venda não foi encontrado (pode ter sido excluído). Recarregue a tela.' using errcode = 'PV409';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('produtoId', pc.produto_id, 'gradeId', pc.grade_id, 'quantidade', pc.quantidade) order by pc.produto_id, pc.grade_id), '[]'),
         coalesce(bool_or(pc.grade_id is null and ep.formato = 'variacao'), false)
    into o_consumo, v_variacao_sem_grade
  from pdv_consumo(p->'itens') pc
  left join estoque_produtos ep on ep.id = pc.produto_id;
  if v_variacao_sem_grade then
    raise exception 'Produto com variação sem a variação escolhida (o estoque fica em cada variação). Confira o item ou a ficha técnica.' using errcode = 'PV409';
  end if;
end $$;

/*
 * Parcelas, baixas e movimentos do caixa da venda num comando só. Por pagamento, na ordem: o troco sai do
 * dinheiro; parcelas iguais em centavos (a diferença na 1ª), a 1ª no prazo da forma a partir de p_base e as demais
 * mês a mês; à vista / gera quitado: baixa no dia do caixa (p_dia_baixa) e recebimento no caixa; parcelado: "a prazo"
 * no caixa. p_data = data/hora dos movimentos no caixa (a da venda); p_criado_por = quem fez a venda (na alteração,
 * continua o operador da venda; a auditoria registra quem alterou). Devolve a quantidade de parcelas e a soma.
 */
create or replace function pdv_gravar_pagamentos(
  p_pagamentos jsonb,
  p_troco numeric,
  p_lancamento uuid,
  p_sessao_id uuid,
  p_conta_caixa uuid,
  p_conta_padrao uuid,
  p_base date,
  p_dia_baixa date,
  p_data timestamptz,
  p_venda_id uuid,
  p_descricao text,
  p_criado_por uuid,
  out o_parcelas integer,
  out o_soma numeric
) language plpgsql as $$
begin
  with pg as (
    select e.ordem, f.id as forma_id, f.conta_financeira_id, f.gera_quitado, f.prazo_dias, f.max_parcelas,
           (e.pg->>'valor')::numeric as valor, greatest(coalesce((e.pg->>'parcelas')::integer, 1), 1) as parcelas,
           case f.meio_nfe when '01' then 'dinheiro' when '03' then 'credito' when '04' then 'debito' when '17' then 'pix' else 'outros' end as grupo
    from jsonb_array_elements(p_pagamentos) with ordinality as e(pg, ordem)
    join formas_pagamento f on f.id = (e.pg->>'formaPagamentoId')::uuid
  ),
  liquido as (
    select pg.*,
           pg.valor - case when pg.grupo = 'dinheiro'
                           then least(pg.valor, greatest(coalesce(p_troco, 0) - coalesce(sum(pg.valor) filter (where pg.grupo = 'dinheiro')
                                  over (order by pg.ordem rows between unbounded preceding and 1 preceding), 0), 0))
                           else 0 end as liquido
    from pg
  ),
  plano as (
    select l.*, round(l.liquido * 100)::bigint as centavos,
           least(l.parcelas, greatest(l.max_parcelas, 1), round(l.liquido * 100)::bigint)::integer as qtd
    from liquido l
    where l.liquido > 0
  ),
  plano2 as (
    select pl.*, (pl.gera_quitado or pl.qtd <= 1) as avista,
           coalesce(sum(pl.qtd) over (order by pl.ordem rows between unbounded preceding and 1 preceding), 0)::integer as antes
    from plano pl
  ),
  linhas as (
    select p2.forma_id, p2.grupo, p2.avista, p2.antes + s.i as numero,
           ((p_base + p2.prazo_dias) + make_interval(months => s.i - 1))::date as vencimento,
           ((p2.centavos / p2.qtd + case when s.i = 1 then p2.centavos - (p2.centavos / p2.qtd) * p2.qtd else 0 end) / 100.0)::numeric(15, 2) as valor,
           case when not p2.avista then null
                when p2.grupo = 'dinheiro' then p_conta_caixa
                else coalesce(p2.conta_financeira_id, p_conta_padrao) end as conta_id
    from plano2 p2
    cross join lateral generate_series(1, p2.qtd) as s(i)
  ),
  ins_parcelas as (
    insert into lancamento_parcelas (lancamento_id, numero, vencimento, previsao, valor, forma_pagamento_id, anexos, criado_por)
    select p_lancamento, l.numero, l.vencimento, l.vencimento, l.valor, l.forma_id, '[]'::jsonb, p_criado_por from linhas l
    returning id, numero
  ),
  ins_baixas as (
    insert into parcela_baixas (parcela_id, data, valor, conta_id, forma_pagamento_id, criado_por)
    select ip.id, p_dia_baixa, l.valor, l.conta_id, l.forma_id, p_criado_por
    from linhas l
    join ins_parcelas ip on ip.numero = l.numero
    where l.avista
    returning 1
  ),
  ins_movs as (
    insert into caixa_movimentos (sessao_id, data, tipo, descricao, valor, grupo, forma_pagamento_id, origem, origem_id, lancamento_id, parcela_numero, criado_por)
    select p_sessao_id, p_data, case when l.avista then 'recebimento' else 'a_prazo' end, p_descricao, l.valor, l.grupo, l.forma_id,
           'pdv', p_venda_id::text, p_lancamento, l.numero, p_criado_por
    from linhas l
    returning 1
  )
  select count(*)::integer, coalesce(sum(l.valor), 0) into o_parcelas, o_soma from linhas l;
end $$;

/*
 * Grava a venda do PDV (já validada pela API: itens, totais e pagamentos conferem) — as mesmas regras da 0089,
 * agora com as conferências e as parcelas nas funções acima (compartilhadas com a alteração).
 */
create or replace function registrar_venda_pdv(p jsonb) returns jsonb language plpgsql as $$
declare
  v_id         uuid := (p->>'id')::uuid;
  v_sessao_id  uuid := (p->>'sessaoId')::uuid;
  v_admin      boolean := coalesce((p->>'administrador')::boolean, false);
  v_hoje       date := (now() at time zone 'America/Sao_Paulo')::date;
  v_total      numeric(15, 2) := (p->>'total')::numeric;
  v_troco      numeric(15, 2) := coalesce((p->>'troco')::numeric, 0);
  v_sessao     record;
  v_existente  vendas_pdv;
  v_venda      vendas_pdv;
  v_conf       record;
  v_pag        record;
  v_saldos     jsonb;
  v_numero     bigint;
  v_descricao  text;
  v_lancamento uuid;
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

  select * into v_conf from pdv_conferir_venda(p);
  v_saldos := pdv_aplicar_estoque(v_conf.o_consumo, -1);

  -- Número da venda e a conta a receber (sem conta a receber quando o total é zero)
  v_numero := proximo_numero(app_tenant_id(), 'venda_pdv');
  v_descricao := 'Venda PDV nº ' || lpad(v_numero::text, 6, '0');
  if v_total > 0 then
    insert into lancamentos (tipo, pessoa_id, competencia, descricao, valor, categoria_id, codigo_referencia, forma_pagamento_id, anexos, origem)
    values ('receita', nullif(p->>'clienteId', '')::uuid, v_hoje, v_descricao, v_total, v_conf.o_categoria, '',
            (p->'pagamentos'->0->>'formaPagamentoId')::uuid, '[]', 'pdv')
    returning id into v_lancamento;

    select * into v_pag
    from pdv_gravar_pagamentos(p->'pagamentos', v_troco, v_lancamento, v_sessao_id, v_sessao.conta_id, v_conf.o_conta_padrao,
                               v_hoje, v_sessao.dia, now(), v_id, v_descricao, app_usuario_id());
    if v_pag.o_parcelas = 0 then
      raise exception 'Informe a forma de pagamento.' using errcode = 'PV400';
    end if;
    -- Valor = soma das parcelas (o que de fato entrou); parcelamento = quantidade de parcelas
    if v_pag.o_soma <> v_total or v_pag.o_parcelas > 1 then
      update lancamentos set valor = v_pag.o_soma, parcelamento = case when v_pag.o_parcelas > 1 then v_pag.o_parcelas else 0 end where id = v_lancamento;
    end if;
  end if;

  insert into vendas_pdv (id, numero, sessao_id, cliente_id, total, receita_id, dados, consumo)
  values (
    v_id, v_numero, v_sessao_id, nullif(p->>'clienteId', '')::uuid, v_total, v_lancamento,
    (p - 'id' - 'sessaoId' - 'administrador' - 'pagamentos')
      || jsonb_build_object('forma', coalesce(v_conf.o_principal, 'outros'), 'pagamentos', v_conf.o_pagamentos, 'contaCaixaId', v_sessao.conta_id),
    v_conf.o_consumo
  )
  returning * into v_venda;
  return venda_pdv_json(v_venda) || jsonb_build_object('saldos', v_saldos, 'repetida', false);
end $$;

/*
 * Altera a venda do PDV (já validada pela API). p = a venda como o front manda (o id é o da venda gravada) +
 * administrador. O número, a data, o caixa, o responsável e a pré-venda de origem continuam os da venda.
 * Devolve a venda (venda_pdv_json) + os saldos novos dos produtos que mudaram.
 */
create or replace function alterar_venda_pdv(p jsonb) returns jsonb language plpgsql as $$
declare
  v_id         uuid := (p->>'id')::uuid;
  v_admin      boolean := coalesce((p->>'administrador')::boolean, false);
  v_total      numeric(15, 2) := (p->>'total')::numeric;
  v_troco      numeric(15, 2) := coalesce((p->>'troco')::numeric, 0);
  v_cliente    uuid := nullif(p->>'clienteId', '')::uuid;
  v_forma      uuid := (p->'pagamentos'->0->>'formaPagamentoId')::uuid;
  v            vendas_pdv;
  v_venda      vendas_pdv;
  v_sessao     record;
  v_conf       record;
  v_pag        record;
  v_rotulo     text;
  v_descricao  text;
  v_dia        date;
  v_diferenca  jsonb;
  v_saldos     jsonb;
  v_lancamento uuid;
begin
  perform set_config('lock_timeout', '5s', true);
  -- A mesma trava da gravação: alterar e repetir a mesma venda nunca correm juntas
  perform pg_advisory_xact_lock(hashtextextended('venda_pdv:' || v_id::text, 0));
  select * into v from vendas_pdv where id = v_id for update;
  if not found then
    raise exception 'Venda não encontrada' using errcode = 'PV404';
  end if;
  v_rotulo := lpad(v.numero::text, 6, '0');
  if v.nfce = 'emitida' then
    raise exception 'A venda nº % tem NFC-e emitida e não pode ser alterada.', v_rotulo using errcode = 'PV409';
  end if;

  -- Caixa da venda aberto (FOR SHARE: o fechamento espera esta alteração terminar)
  select s.conta_id, s.fechada_em, (s.aberta_em at time zone 'America/Sao_Paulo')::date as dia
    into v_sessao
  from caixa_sessoes s
  where s.id = v.sessao_id
  for share;
  if v_sessao.fechada_em is not null then
    raise exception 'O caixa da venda nº % já foi fechado. Reabra o caixa para alterar a venda.', v_rotulo using errcode = 'PV409';
  end if;
  if not v_admin
     and exists (select 1 from conta_caixa_usuarios where conta_id = v_sessao.conta_id)
     and not exists (select 1 from conta_caixa_usuarios where conta_id = v_sessao.conta_id and usuario_id = app_usuario_id()) then
    raise exception 'Seu usuário não está vinculado ao caixa desta venda' using errcode = 'PV403';
  end if;
  -- Parcela a prazo já recebida em Contas a receber: refazer as parcelas apagaria esse recebimento
  if v.receita_id is not null and exists (
    select 1
    from parcela_baixas b
    join lancamento_parcelas lp on lp.id = b.parcela_id
    where lp.lancamento_id = v.receita_id
      and exists (select 1 from caixa_movimentos m where m.lancamento_id = v.receita_id and m.parcela_numero = lp.numero and m.tipo = 'a_prazo')
  ) then
    raise exception 'A venda nº % tem parcelas recebidas depois em Contas a receber. Estorne esses recebimentos antes de alterar.', v_rotulo using errcode = 'PV409';
  end if;

  select * into v_conf from pdv_conferir_venda(p);

  -- Estoque: só a diferença entre o que a venda tirou e o que passa a tirar (positivo volta, negativo baixa)
  select coalesce(jsonb_agg(jsonb_build_object('produtoId', d.produto_id, 'gradeId', d.grade_id, 'quantidade', d.qtd) order by d.produto_id, d.grade_id), '[]')
    into v_diferenca
  from (
    select x.produto_id, x.grade_id, round(sum(x.qtd), 3) as qtd
    from (
      select (e->>'produtoId')::uuid as produto_id, nullif(e->>'gradeId', '')::uuid as grade_id, (e->>'quantidade')::numeric as qtd
      from jsonb_array_elements(v.consumo) e
      union all
      select (e->>'produtoId')::uuid, nullif(e->>'gradeId', '')::uuid, -(e->>'quantidade')::numeric
      from jsonb_array_elements(v_conf.o_consumo) e
    ) x
    group by x.produto_id, x.grade_id
    having round(sum(x.qtd), 3) <> 0
  ) d;
  v_saldos := pdv_aplicar_estoque(v_diferenca, 1);

  -- Financeiro: a mesma conta a receber; parcelas, baixas e recebimentos do caixa refeitos na data e no caixa da venda
  v_descricao := 'Venda PDV nº ' || v_rotulo;
  v_dia := (v.criado_em at time zone 'America/Sao_Paulo')::date;
  v_lancamento := v.receita_id;
  if v_lancamento is not null then
    delete from caixa_movimentos where lancamento_id = v_lancamento;
    delete from parcela_baixas where parcela_id in (select id from lancamento_parcelas where lancamento_id = v_lancamento);
    delete from lancamento_parcelas where lancamento_id = v_lancamento;
  end if;
  if v_total > 0 then
    if v_lancamento is null then
      -- A venda era de R$ 0,00 (sem conta a receber) e agora tem valor
      insert into lancamentos (tipo, pessoa_id, competencia, descricao, valor, categoria_id, codigo_referencia, forma_pagamento_id, anexos, origem)
      values ('receita', v_cliente, v_dia, v_descricao, v_total, v_conf.o_categoria, '', v_forma, '[]', 'pdv')
      returning id into v_lancamento;
    end if;
    select * into v_pag
    from pdv_gravar_pagamentos(p->'pagamentos', v_troco, v_lancamento, v.sessao_id, v_sessao.conta_id, v_conf.o_conta_padrao,
                               v_dia, v_sessao.dia, v.criado_em, v_id, v_descricao, v.criado_por);
    if v_pag.o_parcelas = 0 then
      raise exception 'Informe a forma de pagamento.' using errcode = 'PV400';
    end if;
    update lancamentos
       set pessoa_id = v_cliente,
           valor = v_pag.o_soma,
           forma_pagamento_id = v_forma,
           parcelamento = case when v_pag.o_parcelas > 1 then v_pag.o_parcelas else 0 end
     where id = v_lancamento;
  elsif v_lancamento is not null then
    -- Ficou em R$ 0,00: sai a conta a receber
    delete from lancamentos where id = v_lancamento;
    v_lancamento := null;
  end if;

  update vendas_pdv
     set cliente_id = v_cliente,
         total = v_total,
         receita_id = v_lancamento,
         dados = (p - 'id' - 'sessaoId' - 'administrador' - 'pagamentos' - 'responsavel' - 'preVendaId')
                 || jsonb_build_object(
                      'forma', coalesce(v_conf.o_principal, 'outros'),
                      'pagamentos', v_conf.o_pagamentos,
                      'contaCaixaId', v_sessao.conta_id,
                      'responsavel', coalesce(v.dados->'responsavel', p->'responsavel', to_jsonb(''::text)),
                      'preVendaId', coalesce(v.dados->'preVendaId', to_jsonb(''::text))
                    ),
         consumo = v_conf.o_consumo
   where id = v_id
  returning * into v_venda;
  return venda_pdv_json(v_venda) || jsonb_build_object('saldos', v_saldos, 'repetida', false);
end $$;

-- Entrada da API em UMA ida ao banco (como api_registrar_venda_pdv, 0089)
create or replace function api_alterar_venda_pdv(p_tenant uuid, p_usuario uuid, p_role text, p jsonb) returns jsonb language plpgsql as $$
begin
  perform api_contexto(p_tenant, p_usuario, p_role);
  return alterar_venda_pdv(p);
end $$;

select conceder_app();
