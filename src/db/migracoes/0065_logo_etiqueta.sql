-- =====================================================================================
-- 0065 — Logo da etiqueta (segunda imagem da marca da empresa)
--
-- Além da logo do sistema (quadrada, barra superior), a empresa envia a logo usada nas etiquetas de produto:
-- normalmente em preto e branco (rende melhor na impressora térmica) e no formato que ela tiver (retangular, sem
-- recorte quadrado). Fica na mesma linha da marca: a logo do sistema passa a ser opcional, e excluir uma não
-- apaga a outra (a linha sai quando as duas estão vazias).
-- =====================================================================================

alter table empresas_marca alter column imagem drop not null;
alter table empresas_marca add column imagem_etiqueta bytea;
