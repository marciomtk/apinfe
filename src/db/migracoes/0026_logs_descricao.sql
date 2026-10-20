-- =====================================================================================
-- 0026 — Logs: registros sem nome (ex.: lançamentos financeiros) mostram a descrição
--
-- Mesmo corpo de tg_log da 0008; só a descrição do registro passa a considerar a coluna "descricao"
-- antes do "nº <código>". Usada na tela de auditoria do ERP (Mais configurações → Auditoria).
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
    if v_escopo = 'erp' then
      select u.nome, u.usuario into v_nome, v_login from usuarios u where u.id = v_usuario;
    else
      select u.nome, u.usuario into v_nome, v_login from usuarios_plataforma u where u.id = v_usuario;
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

select conceder_app();
