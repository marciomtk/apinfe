-- =====================================================================================
-- 0043 — Fechamento do caixa com conferência por forma de pagamento
--
-- No fechamento, o operador confere forma a forma (dinheiro contado na gaveta, cartões nas maquininhas,
-- Pix no banco…) e diz quanto dinheiro deixa na gaveta para o próximo dia:
--  - diferença de cada forma (conferido − sistema) vira lançamento já pago: falta = despesa "Quebra de caixa",
--    sobra = receita "Sobra de caixa" (categorias das operações 'quebra-caixa' e 'sobra-caixa');
--  - o dinheiro conferido além do que fica na gaveta sai para o Cofre (sangria do fechamento);
--  - a próxima abertura parte do que ficou na gaveta (deixado).
-- Reabrir desfaz os lançamentos e a retirada (ajustes guarda os ids).
-- =====================================================================================

alter table caixa_sessoes add column deixado numeric(15, 2);
-- [{chave, nome, sistema, conferido, diferenca}] de cada forma conferida
alter table caixa_sessoes add column conferencia jsonb not null default '[]';
-- {lancamentos: [ids], movimentos: [ids]} gerados no fechamento
alter table caixa_sessoes add column ajustes jsonb not null default '{}';

-- Lançamentos gerados pelo caixa (quebra/sobra do fechamento)
alter table lancamentos drop constraint if exists lancamentos_origem_check;
alter table lancamentos add constraint lancamentos_origem_check
  check (origem in ('manual', 'compra', 'ordem_servico', 'importacao', 'caixa'));

/*
 * Categorias "Quebra de caixa" (despesa, em 4.11 Outras Despesas) e "Sobra de caixa" (receita, em 3.03 Outras
 * Receitas e Entradas) e as operações automáticas ligadas a elas. Idempotente; empresa sem os grupos ganha o grupo.
 */
create or replace function criar_categorias_caixa(p_tenant uuid) returns void language plpgsql as $$
declare
  v_item record;
  v_grupo uuid;
  v_cat uuid;
begin
  for v_item in
    select * from (values
      ('despesa', '4.11%', '4.11 Outras Despesas', 'Quebra de caixa', 'quebra-caixa'),
      ('receita', '3.03%', '3.03 Outras Receitas e Entradas', 'Sobra de caixa', 'sobra-caixa')
    ) as t(tipo, prefixo, nome_grupo, nome, operacao)
  loop
    select id into v_cat from categorias_financeiras
      where tenant_id = p_tenant and tipo = v_item.tipo and lower(nome) = lower(v_item.nome) and pai_id is not null limit 1;
    if v_cat is null then
      select id into v_grupo from categorias_financeiras
        where tenant_id = p_tenant and tipo = v_item.tipo and pai_id is null and nome like v_item.prefixo order by nome limit 1;
      if v_grupo is null then
        insert into categorias_financeiras (tenant_id, tipo, nome, dre) values (p_tenant, v_item.tipo, v_item.nome_grupo, true)
        returning id into v_grupo;
      end if;
      insert into categorias_financeiras (tenant_id, tipo, nome, pai_id, dre) values (p_tenant, v_item.tipo, v_item.nome, v_grupo, true)
      returning id into v_cat;
    end if;
    insert into categorias_padrao (tenant_id, operacao, categoria_id) values (p_tenant, v_item.operacao, v_cat)
    on conflict (tenant_id, operacao) do nothing;
  end loop;
end $$;

select set_config('app.plataforma', 'on', true);
select criar_categorias_caixa(id) from tenants;

select conceder_app();
