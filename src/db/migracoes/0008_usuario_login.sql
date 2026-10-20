-- =====================================================================================
-- 0008 — Login do ERP por usuário (não mais pelo e-mail)
-- O usuário é único no sistema todo (o login não pede a empresa). O e-mail continua
-- obrigatório e único: recebe as boas-vindas e o link de "Esqueci minha senha".
-- =====================================================================================

-- A migração enxerga todos os tenants (as tabelas têm RLS forçado)
select set_config('app.plataforma', 'on', true);

alter table usuarios add column usuario text;

-- Usuários que já existem: parte do e-mail antes do @, sem caracteres inválidos; repetidos ganham .2, .3…
-- (sem log: é ajuste de estrutura, não alteração feita por alguém)
alter table usuarios disable trigger log_alteracoes;
with limpo as (
  select id, codigo, tenant_id, left(regexp_replace(lower(split_part(email, '@', 1)), '[^a-z0-9._-]', '', 'g'), 36) as b
  from usuarios
), base as (
  -- mínimo de 3 caracteres (rpad também cortaria os maiores, por isso só nos curtos)
  select id, codigo, tenant_id, case when length(b) < 3 then rpad(b, 3, '0') else b end as b from limpo
), numerados as (
  select id, b, row_number() over (partition by b order by tenant_id, codigo) as n from base
)
update usuarios u
set usuario = n.b || case when n.n > 1 then '.' || n.n else '' end
from numerados n
where n.id = u.id;
alter table usuarios enable trigger log_alteracoes;

alter table usuarios
  alter column usuario set not null,
  add constraint usuarios_usuario_formato check (usuario ~ '^[a-z0-9._-]{3,40}$');
create unique index usuarios_usuario_uk on usuarios (usuario);

-- Log: o login do usuário do ERP passa a ser o usuário (era o e-mail). Mesmo corpo de 0007, só essa troca.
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
    coalesce(nullif(v_ref ->> 'nome', ''), nullif(v_ref ->> 'usuario', ''), nullif(v_ref ->> 'email', ''), 'nº ' || (v_ref ->> 'codigo'), ''),
    a,
    d
  );
  return null;
end $$;

select conceder_app();
