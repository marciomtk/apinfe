-- =====================================================================================
-- 0021 — Cadastro completo de pessoas (clientes, fornecedores e transportadoras)
--
-- Acompanha o formulário do ERP: vários e-mails, telefone celular, WhatsApp e e-mails de cobrança,
-- data de abertura/nascimento, RG, dados fiscais (Simples, indicador de IE para a NF-e, inscrições municipal
-- e Suframa), país (estrangeira) e outros contatos. Documento, CEP e telefones são gravados só com dígitos.
-- =====================================================================================

alter table pessoas
  add column emails               text[] not null default '{}',
  add column telefone_celular     text not null default '',
  add column whatsapp             text not null default '',
  add column cobranca_emails      text[] not null default '{}',
  add column data_abertura        date,
  add column rg                   text not null default '',
  add column optante_simples      boolean not null default false,
  -- indIEDest da NF-e: 1 = contribuinte ICMS, 2 = contribuinte isento de inscrição, 9 = não contribuinte
  add column indicador_ie         text not null default '' check (indicador_ie in ('', '1', '2', '9')),
  add column inscricao_municipal  text not null default '',
  add column inscricao_suframa    text not null default '',
  add column pais                 text not null default 'Brasil',
  -- [{ nome, email, telefoneComercial, telefoneCelular, cargo }]
  add column contatos             jsonb not null default '[]';

-- O e-mail único vira a lista de e-mails; "telefone" segue como telefone comercial
update pessoas set emails = array[email] where email <> '';
alter table pessoas drop column email;

-- Telefone e CEP já gravados com máscara passam a ter só dígitos
update pessoas set telefone = regexp_replace(telefone, '\D', '', 'g'), cep = regexp_replace(cep, '\D', '', 'g')
where telefone ~ '\D' or cep ~ '\D';

select conceder_app();
