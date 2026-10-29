-- =====================================================================================
-- 0058 — A empresa nova não recebe categorias de produto
--
-- As categorias são cadastradas pela empresa (Estoque > Categorias). Ela continua nascendo com as unidades de
-- medida mais usadas. Nas empresas que já existem nada muda (as categorias que já estão lá ficam).
-- =====================================================================================

create or replace function criar_cadastros_estoque_padrao(p_tenant uuid) returns void language plpgsql as $$
begin
  insert into estoque_unidades (tenant_id, sigla, descricao)
  select p_tenant, u[1], u[2]
  from (values
    (array['UN', 'Unidade']), (array['CX', 'Caixa']), (array['PCT', 'Pacote']), (array['FD', 'Fardo']), (array['DZ', 'Dúzia']),
    (array['KG', 'Quilograma']), (array['G', 'Grama']), (array['L', 'Litro']), (array['ML', 'Mililitro']), (array['M', 'Metro']),
    (array['M2', 'Metro quadrado']), (array['PC', 'Peça'])
  ) v(u)
  where not exists (select 1 from estoque_unidades x where x.tenant_id = p_tenant and lower(x.sigla) = lower(u[1]));
end $$;

select conceder_app();
