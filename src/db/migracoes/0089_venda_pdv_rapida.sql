-- =====================================================================================
-- 0089 — Venda do PDV mais rápida no banco (mesmas regras da 0088)
--
-- Medido no nebula: ~36 ms dentro do banco por venda (dinheiro + crédito 3x), 20 ms só nas parcelas.
--  - parcelas, baixas e movimentos do caixa gravados de uma vez (um comando com CTEs) em vez de linha a linha;
--  - formas, troco, resumo dos pagamentos e conta padrão numa consulta só; consumo + conferência de variação idem;
--  - pdv_consumo em plpgsql: o plano da consulta fica guardado na conexão (a função SQL replanejava a cada venda);
--  - tg_log (auditoria, todas as tabelas): o nome/login do usuário é consultado uma vez por transação;
--  - api_registrar_venda_pdv / api_excluir_venda_pdv: a API grava a venda em UMA ida ao banco (antes: abrir a
--    transação, chamar a função e confirmar = 3 idas; ~40 ms cada até o nebula).
-- O log continua linha a linha, como antes.
-- =====================================================================================

create or replace function tg_log() returns trigger language plpgsql as $$
declare
  ocultos   constant text[] := array['criado_em', 'atualizado_em', 'criado_por', 'atualizado_por', 'reset_senha_token_hash', 'reset_senha_expira_em'];
  v_antes   jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_depois  jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_ref     jsonb := coalesce(v_depois, v_antes);
  a         jsonb := '{}';
  d         jsonb := '{}';
  k         text;
  v_usuario uuid := app_usuario_id();
  v_tenant  uuid := app_tenant_id();
  v_nome    text := '';
  v_login   text := '';
  v_escopo  text;
  v_chave   text;
begin
  if tg_op = 'UPDATE' then
    for k in select jsonb_object_keys(v_depois) loop
      continue when k = any(ocultos) or (v_antes -> k) is not distinct from (v_depois -> k);
      if k = 'senha_hash' then
        a := a || jsonb_build_object('senha', '(oculta)');
        d := d || jsonb_build_object('senha', 'alterada');
      else
        a := a || jsonb_build_object(k, v_antes -> k);
        d := d || jsonb_build_object(k, v_depois -> k);
      end if;
    end loop;
    if d = '{}' then
      return null; -- só mudaram campos técnicos (ex.: token de "Esqueci minha senha")
    end if;
  elsif tg_op = 'INSERT' then
    d := v_depois - ocultos - 'senha_hash';
    a := null;
  else
    a := v_antes - ocultos - 'senha_hash';
    d := null;
  end if;

  v_escopo := case when v_tenant is not null then 'erp' when app_plataforma() then 'plataforma' else 'sistema' end;

  if v_usuario is not null then
    -- Nome e login de quem fez: consultados uma vez por transação (uma venda grava várias linhas de uma vez)
    v_chave := v_escopo || ':' || v_usuario::text;
    if current_setting('app.log_usuario_chave', true) is not distinct from v_chave then
      v_nome := current_setting('app.log_usuario_nome', true);
      v_login := current_setting('app.log_usuario_login', true);
    else
      if v_escopo = 'erp' then
        select u.nome, u.usuario into v_nome, v_login from usuarios u where u.id = v_usuario;
      else
        select u.nome, u.usuario into v_nome, v_login from usuarios_plataforma u where u.id = v_usuario;
      end if;
      perform set_config('app.log_usuario_chave', v_chave, true),
              set_config('app.log_usuario_nome', coalesce(v_nome, ''), true),
              set_config('app.log_usuario_login', coalesce(v_login, ''), true);
    end if;
  end if;

  insert into logs (escopo, tenant_id, usuario_id, usuario_nome, usuario_login, acao, entidade, registro_id, registro_descricao, antes, depois)
  values (
    v_escopo,
    case when tg_table_name = 'tenants' then (v_ref ->> 'id')::uuid else (v_ref ->> 'tenant_id')::uuid end,
    v_usuario,
    coalesce(v_nome, ''),
    coalesce(v_login, ''),
    case tg_op when 'INSERT' then 'inclusao' when 'UPDATE' then 'alteracao' else 'exclusao' end,
    tg_table_name,
    coalesce(v_ref ->> 'id', ''),
    coalesce(nullif(v_ref ->> 'nome', ''), nullif(v_ref ->> 'usuario', ''), nullif(v_ref ->> 'email', ''), nullif(v_ref ->> 'descricao', ''), 'nº ' || (v_ref ->> 'codigo'), ''),
    a,
    d
  );
  return null;
end $$;

create or replace function pdv_consumo(p_itens jsonb) returns table (produto_id uuid, grade_id uuid, quantidade numeric)
language plpgsql stable as $$
#variable_conflict use_column
begin
  return query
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
  having round(sum(c.qtd), 3) <> 0;
end $$;

create or replace function registrar_venda_pdv(p jsonb) returns jsonb language plpgsql as $$
declare
  v_id                 uuid := (p->>'id')::uuid;
  v_sessao_id          uuid := (p->>'sessaoId')::uuid;
  v_admin              boolean := coalesce((p->>'administrador')::boolean, false);
  v_hoje               date := (now() at time zone 'America/Sao_Paulo')::date;
  v_total              numeric(15, 2) := (p->>'total')::numeric;
  v_troco              numeric(15, 2) := coalesce((p->>'troco')::numeric, 0);
  v_sessao             record;
  v_existente          vendas_pdv;
  v_venda              vendas_pdv;
  v_categoria          uuid;
  v_conta_padrao       uuid;
  v_formas             integer;
  v_dinheiro           numeric(15, 2);
  v_pagamentos         jsonb;
  v_principal          text;
  v_precisa_conta      boolean;
  v_produto_faltando   boolean;
  v_variacao_sem_grade boolean;
  v_consumo            jsonb;
  v_saldos             jsonb;
  v_numero             bigint;
  v_descricao          text;
  v_lancamento         uuid;
  v_n_parcelas         integer := 0;
  v_soma               numeric(15, 2) := 0;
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

  -- Pagamentos numa consulta: formas da empresa, dinheiro (troco), resumo gravado na venda e se precisa da conta padrão
  select count(*),
         coalesce(sum(x.valor) filter (where x.meio_nfe = '01'), 0),
         coalesce(jsonb_agg(jsonb_build_object('formaPagamentoId', x.forma_id, 'nome', x.nome, 'valor', x.valor, 'parcelas', x.parcelas, 'forma', x.grupo) order by x.ordem), '[]'),
         (array_agg(x.grupo order by x.valor desc, x.ordem))[1],
         coalesce(bool_or(x.meio_nfe <> '01' and x.conta_financeira_id is null and (x.gera_quitado or x.parcelas <= 1 or x.max_parcelas <= 1)), false)
    into v_formas, v_dinheiro, v_pagamentos, v_principal, v_precisa_conta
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
    select cp.conta_id into v_conta_padrao from contas_padrao cp where cp.operacao = 'recebimentos' and cp.conta_id is not null;
    if v_conta_padrao is null then
      select cf.id into v_conta_padrao from contas_financeiras cf where cf.padrao limit 1;
    end if;
    if v_conta_padrao is null then
      raise exception 'Defina a conta padrão de recebimentos em Financeiro → Contas padrão.' using errcode = 'PV400';
    end if;
  end if;

  -- Categoria da receita: operação padrão "Frente de caixa"
  select cp.categoria_id into v_categoria
  from categorias_padrao cp
  join categorias_financeiras c on c.id = cp.categoria_id
  where cp.operacao = 'frente-de-caixa' and c.tipo = 'receita' and c.pai_id is not null;
  if v_categoria is null then
    raise exception 'Defina a categoria de "Frente de caixa" em Financeiro → Categorias (categorias padrão).' using errcode = 'PV400';
  end if;

  -- Estoque: produtos da venda existem; consumo calculado; variação sempre pela linha da grade
  select coalesce(bool_or(ep.id is null), false) into v_produto_faltando
  from jsonb_array_elements(p->'itens') i
  left join estoque_produtos ep on ep.id = (i->>'produtoId')::uuid;
  if v_produto_faltando then
    raise exception 'Um produto da venda não foi encontrado (pode ter sido excluído). Recarregue a tela.' using errcode = 'PV409';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('produtoId', c.produto_id, 'gradeId', c.grade_id, 'quantidade', c.quantidade) order by c.produto_id, c.grade_id), '[]'),
         coalesce(bool_or(c.grade_id is null and ep.formato = 'variacao'), false)
    into v_consumo, v_variacao_sem_grade
  from pdv_consumo(p->'itens') c
  left join estoque_produtos ep on ep.id = c.produto_id;
  if v_variacao_sem_grade then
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

    -- Parcelas, baixas e movimentos do caixa num comando só. Por pagamento, na ordem: o troco sai do dinheiro;
    -- parcelas iguais em centavos (a diferença na 1ª), a 1ª no prazo da forma e as demais mês a mês;
    -- à vista / gera quitado: baixa no dia do caixa e recebimento no caixa; parcelado: "a prazo" no caixa
    with pg as (
      select e.ordem, f.id as forma_id, f.conta_financeira_id, f.gera_quitado, f.prazo_dias, f.max_parcelas,
             (e.pg->>'valor')::numeric as valor, greatest(coalesce((e.pg->>'parcelas')::integer, 1), 1) as parcelas,
             case f.meio_nfe when '01' then 'dinheiro' when '03' then 'credito' when '04' then 'debito' when '17' then 'pix' else 'outros' end as grupo
      from jsonb_array_elements(p->'pagamentos') with ordinality as e(pg, ordem)
      join formas_pagamento f on f.id = (e.pg->>'formaPagamentoId')::uuid
    ),
    liquido as (
      select pg.*,
             pg.valor - case when pg.grupo = 'dinheiro'
                             then least(pg.valor, greatest(v_troco - coalesce(sum(pg.valor) filter (where pg.grupo = 'dinheiro')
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
             ((v_hoje + p2.prazo_dias) + make_interval(months => s.i - 1))::date as vencimento,
             ((p2.centavos / p2.qtd + case when s.i = 1 then p2.centavos - (p2.centavos / p2.qtd) * p2.qtd else 0 end) / 100.0)::numeric(15, 2) as valor,
             case when not p2.avista then null
                  when p2.grupo = 'dinheiro' then v_sessao.conta_id
                  else coalesce(p2.conta_financeira_id, v_conta_padrao) end as conta_id
      from plano2 p2
      cross join lateral generate_series(1, p2.qtd) as s(i)
    ),
    ins_parcelas as (
      insert into lancamento_parcelas (lancamento_id, numero, vencimento, previsao, valor, forma_pagamento_id, anexos)
      select v_lancamento, l.numero, l.vencimento, l.vencimento, l.valor, l.forma_id, '[]'::jsonb from linhas l
      returning id, numero
    ),
    ins_baixas as (
      insert into parcela_baixas (parcela_id, data, valor, conta_id, forma_pagamento_id)
      select ip.id, v_sessao.dia, l.valor, l.conta_id, l.forma_id
      from linhas l
      join ins_parcelas ip on ip.numero = l.numero
      where l.avista
      returning 1
    ),
    ins_movs as (
      insert into caixa_movimentos (sessao_id, tipo, descricao, valor, grupo, forma_pagamento_id, origem, origem_id, lancamento_id, parcela_numero)
      select v_sessao_id, case when l.avista then 'recebimento' else 'a_prazo' end, v_descricao, l.valor, l.grupo, l.forma_id,
             'pdv', v_id::text, v_lancamento, l.numero
      from linhas l
      returning 1
    )
    select count(*), coalesce(sum(l.valor), 0) into v_n_parcelas, v_soma from linhas l;

    if v_n_parcelas = 0 then
      raise exception 'Informe a forma de pagamento.' using errcode = 'PV400';
    end if;
    -- Valor = soma das parcelas (o que de fato entrou); parcelamento = quantidade de parcelas
    if v_soma <> v_total or v_n_parcelas > 1 then
      update lancamentos set valor = v_soma, parcelamento = case when v_n_parcelas > 1 then v_n_parcelas else 0 end where id = v_lancamento;
    end if;
  end if;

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
 * Entrada da API em UMA ida ao banco: chamada fora de BEGIN/COMMIT, o comando é a própria transação (grava tudo
 * ou nada). Aplica o contexto da requisição — empresa, usuário e a role do RLS — antes de tocar nas tabelas;
 * daí em diante o isolamento por empresa vale como em qualquer transação da API.
 */
create or replace function api_contexto(p_tenant uuid, p_usuario uuid, p_role text) returns void language plpgsql as $$
begin
  perform set_config('app.tenant_id', p_tenant::text, true),
          set_config('app.usuario_id', coalesce(p_usuario::text, ''), true),
          set_config('app.plataforma', 'off', true);
  if coalesce(p_role, '') <> '' then
    perform set_config('role', p_role, true);
  end if;
end $$;

create or replace function api_registrar_venda_pdv(p_tenant uuid, p_usuario uuid, p_role text, p jsonb) returns jsonb language plpgsql as $$
begin
  perform api_contexto(p_tenant, p_usuario, p_role);
  return registrar_venda_pdv(p);
end $$;

create or replace function api_excluir_venda_pdv(p_tenant uuid, p_usuario uuid, p_role text, p_id uuid, p_admin boolean) returns jsonb language plpgsql as $$
begin
  perform api_contexto(p_tenant, p_usuario, p_role);
  return excluir_venda_pdv(p_id, p_admin);
end $$;

select conceder_app();
