-- =====================================================================================
-- 0023 — Categorias financeiras (plano de contas) por empresa
--
-- Árvore: no 1º nível os grupos do DRE ("3.01 Receitas de Vendas…", "4.01 Impostos…"), abaixo as
-- subcategorias, em quantos níveis a empresa quiser. Só as categorias abaixo do 1º nível recebem lançamentos.
-- dre = categoria do plano padrão (vinculada ao DRE): não se exclui direto, só migrando para outra.
-- categorias_padrao: categoria de cada operação automática (fretes, juros, multas, tarifas…).
--
-- Toda empresa nova nasce com o plano padrão (criar_categorias_padrao, chamada pela API ao criar o
-- tenant); as empresas já existentes recebem aqui.
-- =====================================================================================

create table categorias_financeiras (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  tipo            text not null check (tipo in ('receita', 'despesa')),
  nome            text not null,
  pai_id          uuid references categorias_financeiras (id),
  dre             boolean not null default false,
  unique (tenant_id, codigo)
);
-- Descrição não repete no mesmo nível (mesmo tipo e mesma categoria de cima)
create unique index categorias_financeiras_nome_uk
  on categorias_financeiras (tenant_id, tipo, coalesce(pai_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(nome));
create index categorias_financeiras_pai_idx on categorias_financeiras (pai_id);
select registrar_tabela_tenant('categorias_financeiras');

create table categorias_padrao (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  codigo          bigint not null,
  criado_em       timestamptz not null default now(),
  atualizado_em   timestamptz not null default now(),
  criado_por      uuid,
  atualizado_por  uuid,
  -- Operação automática (ex.: 'juros-pagos'); a lista e os textos ficam no front
  operacao        text not null check (operacao ~ '^[a-z][a-z-]*$'),
  categoria_id    uuid references categorias_financeiras (id) on delete set null,
  unique (tenant_id, codigo),
  unique (tenant_id, operacao)
);
select registrar_tabela_tenant('categorias_padrao');

/*
 * Plano de contas padrão de uma empresa (só se ela ainda não tem nenhuma categoria) e as categorias das
 * operações automáticas. Roda no contexto da plataforma (criação do tenant) ou do próprio tenant.
 */
create or replace function criar_categorias_padrao(p_tenant uuid) returns void language plpgsql as $$
declare
  v_plano jsonb := '{"receita": [["3.01 Receitas de Vendas e de Serviços", ["Fretes recebidos", "Receitas de Serviços"]], ["3.02 Receitas Financeiras", ["Rendimentos de Aplicações"]], ["3.03 Outras Receitas e Entradas", ["Adiantamentos para futuros Aumentos de Capital - AFAC", "Descontos financeiros obtidos", "Descontos incondicionais obtidos", "Empréstimos de Bancos", "Empréstimos de Instituições", "Empréstimos de Sócios", "Integralização de Capital Social", "Juros recebidos", "Multas recebidas", "Receitas a Identificar"]]], "despesa": [["4.01 Impostos sobre Vendas e sobre Serviços", ["Impostos retidos em vendas", "Simples Nacional - DAS"]], ["4.02 Despesas com Vendas e Serviços", ["Comissões de Vendedores", "Descontos incondicionais concedidos", "Fretes pagos", "Materiais Aplicados na Prestação de Serviços"]], ["4.03 Despesas com Salários e Encargos", ["13º Salário - 1ª Parcela", "13º Salário - 2ª Parcela", "Adiantamento Salarial", "Férias", "FGTS e Multa de FGTS", "INSS sobre Salários - GPS", "IRRF s/ Salários - DARF 0561", "PLR - Participação nos Lucros e Resultados", "Remuneração de Autônomos", "Remuneração de Estagiários", "Rescisões", "Salários"]], ["4.04 Despesas com Colaboradores", ["Confraternizações", "Contribuição Sindical", "Cursos e Treinamentos", "Exames Médicos", "Farmácia", "Gratificações", "Plano de Saúde Colaboradores", "Plano Odontológico Colaboradores", "Seguro de Vida", "Uniformes", "Vale-Alimentação", "Vale-Transporte"]], ["4.05 Despesas Administrativas", ["Bens de Pequeno Valor", "Cartório", "Copa e Cozinha", "Correios", "Honorários (outros)", "Honorários Advocatícios", "Honorários Consultoria", "Honorários Contábeis", "Lanches e Refeições", "Manutenção de Equipamentos", "Materiais de Escritório", "Materiais de Limpeza e de Higiene", "Retenção - Darf 1708 - IRRF", "Retenção - Darf 5952 - PIS/COFINS/CSLL", "Retenção - GPS 2631 - INSS", "Retenção - ISS Serviços Tomados", "Telefonia e Internet", "Telefonia Móvel", "Transporte Urbano (táxi, Uber)"]], ["4.06 Despesas Comerciais", ["Brindes para Clientes", "Marketing e Publicidade", "Viagens e Representações"]], ["4.07 Despesas com Imóvel", ["Água e Saneamento", "Aluguel", "Alvará de Funcionamento", "Condomínio", "Energia Elétrica", "IPTU", "Manutenção Predial", "Retenção - Darf 3208 - IRRF Aluguel", "Seguro de Imóveis", "Taxa de Lixo", "Vigilância e Segurança Patrimonial"]], ["4.08 Despesas com Veículos", ["Combustíveis", "Estacionamento", "IPVA / DPVAT / Licenciamento", "Manutenção de Veículos", "Multas de Trânsito", "Pedágios", "Seguros de Veículos"]], ["4.09 Despesas com Diretoria", ["Antecipação de Lucros", "Despesas Pessoais dos Sócios", "INSS sobre Pró-labore - GPS", "IRRF sobre Pró-labore - Darf", "Plano de Saúde Sócios", "Plano Odontológico Sócios", "Pró-labore"]], ["4.10 Despesas Financeiras", ["Descontos financeiros concedidos", "Impostos sobre Aplicações", "Juros pagos", "Multas pagas", "Tarifas", "Tarifas Bancárias", "Tarifas de Boletos", "Tarifas de Cartões de Crédito", "Tarifas DOC / TED"]], ["4.11 Outras Despesas", ["Despesas a identificar", "Perdas"]], ["5.01 Bens Imobilizados da Empresa", ["Benfeitorias em Bens de Terceiros", "Computadores e Periféricos", "Construções em Andamento - Imóvel Próprio", "Edifícios e Construções", "Leasing - Imóveis", "Leasing - Máquinas, Equipamentos e Instalações Industriais", "Leasing - Móveis, Utensílios e Instalações Administrativos", "Leasing - Móveis, Utensílios e Instalações Comerciais", "Leasing - Outras Imobilizações", "Leasing - Veículos", "Máquinas, Equipamentos e Instalações Industriais", "Móveis, Utensílios e Instalações Administrativos", "Móveis, Utensílios e Instalações Comerciais", "Outras Imobilizações por Aquisição", "Software / Licença de Uso", "Terrenos", "Veículos"]], ["5.02 Empréstimos e Financiamentos", ["Empréstimos de Bancos", "Empréstimos de Outras Instituições", "Empréstimos de Sócios", "Juros Conta Garantida"]], ["5.03 Parcelamentos e Dívidas", ["Parcelamento do Simples Nacional"]]]}'::jsonb;
  v_operacoes jsonb := '[{"id": "fretes-recebidos", "tipo": "receita", "sugestao": "Fretes recebidos"}, {"id": "fretes-pagos", "tipo": "despesa", "sugestao": "Fretes pagos"}, {"id": "impostos-retidos", "tipo": "despesa", "sugestao": "Impostos retidos em vendas"}, {"id": "descontos-incondicionais-obtidos", "tipo": "receita", "sugestao": "Descontos incondicionais obtidos"}, {"id": "descontos-incondicionais-concedidos", "tipo": "despesa", "sugestao": "Descontos incondicionais concedidos"}, {"id": "descontos-financeiros-obtidos", "tipo": "receita", "sugestao": "Descontos financeiros obtidos"}, {"id": "descontos-financeiros-concedidos", "tipo": "despesa", "sugestao": "Descontos financeiros concedidos"}, {"id": "multas-recebidas", "tipo": "receita", "sugestao": "Multas recebidas"}, {"id": "multas-pagas", "tipo": "despesa", "sugestao": "Multas pagas"}, {"id": "juros-recebidos", "tipo": "receita", "sugestao": "Juros recebidos"}, {"id": "juros-pagos", "tipo": "despesa", "sugestao": "Juros pagos"}, {"id": "tarifas", "tipo": "despesa", "sugestao": "Tarifas"}, {"id": "perdas", "tipo": "despesa", "sugestao": "Perdas"}]'::jsonb;
  v_tipo text;
  v_grupo jsonb;
  v_grupo_id uuid;
  v_filha text;
  v_op jsonb;
begin
  if exists (select 1 from categorias_financeiras where tenant_id = p_tenant) then
    return;
  end if;
  foreach v_tipo in array array['receita', 'despesa'] loop
    for v_grupo in select * from jsonb_array_elements(v_plano -> v_tipo) loop
      insert into categorias_financeiras (tenant_id, tipo, nome, dre)
      values (p_tenant, v_tipo, v_grupo ->> 0, true)
      returning id into v_grupo_id;
      for v_filha in select * from jsonb_array_elements_text(v_grupo -> 1) loop
        insert into categorias_financeiras (tenant_id, tipo, nome, pai_id, dre)
        values (p_tenant, v_tipo, v_filha, v_grupo_id, true);
      end loop;
    end loop;
  end loop;
  for v_op in select * from jsonb_array_elements(v_operacoes) loop
    insert into categorias_padrao (tenant_id, operacao, categoria_id)
    select p_tenant, v_op ->> 'id',
      (select c.id from categorias_financeiras c
        where c.tenant_id = p_tenant and c.tipo = v_op ->> 'tipo' and c.nome = v_op ->> 'sugestao' and c.pai_id is not null limit 1)
    on conflict (tenant_id, operacao) do nothing;
  end loop;
end $$;

-- Empresas já cadastradas
select set_config('app.plataforma', 'on', true);
select criar_categorias_padrao(id) from tenants;

select conceder_app();
