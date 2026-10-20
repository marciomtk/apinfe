-- =====================================================================================
-- 0005 — Recuperação de senha ("Esqueci minha senha") no adm e no ERP
-- O link enviado por e-mail leva um token; no banco fica só o hash dele, com validade.
-- =====================================================================================

-- Usuários do adm passam a ter e-mail (para onde vai o link de recuperação)
alter table usuarios_plataforma
  add column email text check (email = lower(email)),
  add column reset_senha_token_hash text,
  add column reset_senha_expira_em timestamptz;
create unique index usuarios_plataforma_email_uk on usuarios_plataforma (email) where email is not null;
create index usuarios_plataforma_reset_idx on usuarios_plataforma (reset_senha_token_hash) where reset_senha_token_hash is not null;

-- Usuários do ERP (de cada tenant)
alter table usuarios
  add column reset_senha_token_hash text,
  add column reset_senha_expira_em timestamptz;
create index usuarios_reset_idx on usuarios (reset_senha_token_hash) where reset_senha_token_hash is not null;
create index usuarios_convite_idx on usuarios (convite_token_hash) where convite_token_hash is not null;

select conceder_app();
