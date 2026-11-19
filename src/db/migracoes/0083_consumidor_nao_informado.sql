-- =====================================================================================
-- 0083 — Cliente padrão do PDV obrigatório: "CONSUMIDOR NÃO INFORMADO" pré-cadastrado
--
-- Venda de balcão não pede cliente: toda venda sai para o cliente padrão da frente de caixa, que passa a ser
-- obrigatório. Cada empresa recebe o cadastro "CONSUMIDOR NÃO INFORMADO" (pessoa física, cliente, sem documento),
-- editável como qualquer cliente, e ele vira o padrão de quem ainda não tem. O cliente padrão não pode ser
-- excluído (a API avisa; a FK passa a restringir em vez de anular).
-- Não repete o cadastro se a empresa já tiver um cliente com esse nome.
-- =====================================================================================

alter table configuracao_pdv drop constraint configuracao_pdv_cliente_padrao_id_fkey;
alter table configuracao_pdv
  add constraint configuracao_pdv_cliente_padrao_id_fkey foreign key (cliente_padrao_id) references pessoas (id) on delete restrict;

create or replace function criar_cliente_consumidor_padrao(p_tenant uuid) returns void language plpgsql as $$
declare
  v_pessoa uuid;
begin
  select id into v_pessoa from pessoas
   where tenant_id = p_tenant and cliente and lower(nome) = lower('CONSUMIDOR NÃO INFORMADO')
   order by codigo limit 1;
  if v_pessoa is null then
    insert into pessoas (tenant_id, tipo_pessoa, nome, cliente)
    values (p_tenant, 'fisica', 'CONSUMIDOR NÃO INFORMADO', true)
    returning id into v_pessoa;
  end if;
  insert into configuracao_pdv (tenant_id, cliente_padrao_id)
  values (p_tenant, v_pessoa)
  on conflict (tenant_id) do update set cliente_padrao_id = coalesce(configuracao_pdv.cliente_padrao_id, excluded.cliente_padrao_id);
end $$;

select set_config('app.plataforma', 'on', true);
select criar_cliente_consumidor_padrao(id) from tenants;

select conceder_app();
