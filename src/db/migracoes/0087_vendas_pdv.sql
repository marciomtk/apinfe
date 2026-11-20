-- =====================================================================================
-- 0087 — Vendas da frente de caixa (PDV) na API
--
-- Antes a venda ficava só no navegador e o caixa recebia um movimento solto por forma. Agora a venda é gravada
-- numa transação só: número por empresa (sequência 'venda_pdv'), a conta a receber (origem 'pdv', categoria da
-- operação padrão 'frente-de-caixa') com uma parcela por pagamento (à vista / gera quitado já baixada no caixa;
-- parcelado fica em aberto como "a prazo") e a venda com os itens em `dados`.
-- =====================================================================================

create table vendas_pdv (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  numero          integer not null check (numero > 0),
  -- Abertura do caixa em que a venda foi feita
  sessao_id       uuid not null references caixa_sessoes (id) on delete restrict,
  cliente_id      uuid references pessoas (id) on delete set null,
  total           numeric(15, 2) not null check (total >= 0),
  -- NFC-e: rascunho até a emissão
  nfce            text not null default 'rascunho' check (nfce in ('rascunho', 'emitida', 'cancelada')),
  -- Conta a receber da venda
  receita_id      uuid references lancamentos (id) on delete set null,
  -- Itens, pagamentos, troco, desconto/acréscimo, cliente, vendedor, observação…
  dados           jsonb not null default '{}',
  unique (tenant_id, codigo),
  unique (tenant_id, numero)
);
create index vendas_pdv_data_idx on vendas_pdv (tenant_id, criado_em desc);
create index vendas_pdv_sessao_idx on vendas_pdv (sessao_id);
create index vendas_pdv_cliente_idx on vendas_pdv (cliente_id);
select registrar_tabela_tenant('vendas_pdv');

-- Conta a receber gerada pela venda do PDV
alter table lancamentos drop constraint if exists lancamentos_origem_check;
alter table lancamentos add constraint lancamentos_origem_check
  check (origem in ('manual', 'compra', 'ordem_servico', 'importacao', 'caixa', 'pdv'));

/*
 * Operação padrão "Frente de caixa" (receita das vendas do PDV: "Receitas de Vendas", em 3.01), junto das
 * demais operações de receita. Idempotente; categoria que falta é criada no grupo (e o grupo, se falta).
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
      ('3.01%', '3.01 Receitas de Vendas e de Serviços', 'Receitas de Vendas', 'cardapio-digital'),
      ('3.01%', '3.01 Receitas de Vendas e de Serviços', 'Receitas de Vendas', 'frente-de-caixa')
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
