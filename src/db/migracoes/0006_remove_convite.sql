-- =====================================================================================
-- 0006 — Remove o convite do administrador
-- O 1º usuário de cada tenant agora recebe a senha inicial no cadastro (pela equipe do adm)
-- e um e-mail de boas-vindas. Quem ficou com convite pendente (sem senha) usa "Esqueci minha senha".
-- =====================================================================================

drop index if exists usuarios_convite_idx;
alter table usuarios
  drop column if exists convite_token_hash,
  drop column if exists convite_expira_em;

select conceder_app();
