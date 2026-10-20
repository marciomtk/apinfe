/*
 * Novas operações automáticas de receita em "Configurar categorias padrão":
 *  - ordem-servico: receita da ordem de serviço ("Receitas de Serviços", em 3.01);
 *  - contas-recebidas: receita lançada à mão, sem venda ("Receitas a Identificar", em 3.03);
 *  - cardapio-digital: vendas do cardápio digital ("Receitas de Vendas", em 3.01).
 * Idempotente; categoria que falta é criada no grupo (e o grupo, se a empresa não o tem).
 */
create or replace function criar_categorias_receitas(p_tenant uuid) returns void language plpgsql as $$
declare
  v_item record;
  v_grupo uuid;
  v_cat uuid;
begin
  for v_item in
    select * from (values
      ('3.01%', '3.01 Receitas de Vendas e de Serviços', 'Receitas de Serviços', 'ordem-servico'),
      ('3.03%', '3.03 Outras Receitas e Entradas', 'Receitas a Identificar', 'contas-recebidas'),
      ('3.01%', '3.01 Receitas de Vendas e de Serviços', 'Receitas de Vendas', 'cardapio-digital')
    ) as t(prefixo, nome_grupo, nome, operacao)
  loop
    select id into v_cat from categorias_financeiras
      where tenant_id = p_tenant and tipo = 'receita' and lower(nome) = lower(v_item.nome) and pai_id is not null limit 1;
    if v_cat is null then
      select id into v_grupo from categorias_financeiras
        where tenant_id = p_tenant and tipo = 'receita' and pai_id is null and nome like v_item.prefixo order by nome limit 1;
      if v_grupo is null then
        insert into categorias_financeiras (tenant_id, tipo, nome, dre) values (p_tenant, 'receita', v_item.nome_grupo, true)
        returning id into v_grupo;
      end if;
      insert into categorias_financeiras (tenant_id, tipo, nome, pai_id, dre) values (p_tenant, 'receita', v_item.nome, v_grupo, true)
      returning id into v_cat;
    end if;
    insert into categorias_padrao (tenant_id, operacao, categoria_id) values (p_tenant, v_item.operacao, v_cat)
    on conflict (tenant_id, operacao) do nothing;
  end loop;
end $$;

select set_config('app.plataforma', 'on', true);
select criar_categorias_receitas(id) from tenants;

select conceder_app();
