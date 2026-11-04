-- =====================================================================================
-- 0066 — Modelos de etiqueta pré-cadastrados
--
-- Os modelos prontos deixam de ser fixos na tela: cada empresa recebe os quatro gravados em etiqueta_modelos e
-- pode editar ou excluir como os seus (14 e 21 por folha A4, gôndola em rolo 100 x 30 e rolo de 3 colunas
-- 33 x 22). Rolo de impressora térmica = folha com a altura de uma etiqueta. A descrição ganha "altura" (mm):
-- as linhas que cabem na caixa.
-- Não repete um modelo com a mesma descrição (a empresa pode já ter cadastrado).
-- =====================================================================================

create or replace function criar_etiquetas_padrao(p_tenant uuid) returns void language plpgsql as $$
begin
  insert into etiqueta_modelos (
    tenant_id, descricao, folha_largura, folha_altura, etiqueta_largura, etiqueta_altura,
    espaco_horizontal, espaco_vertical, margem_superior, margem_esquerda, campos
  )
  select p_tenant, v.descricao, v.fl, v.fa, v.el, v.ea, v.eh, v.ev, v.ms, v.me, v.campos::jsonb
  from (values
    ('14 etiquetas por folha A4 (99,1 mm x 38,1 mm)', 210, 297, 99.1, 38.1, 2.5, 0, 15.15, 4.65, '[
      {"campo":"sku","x":2,"y":2.5,"largura":95.1,"fonte":12,"estilo":"negrito","alinhamento":"centro"},
      {"campo":"descricao","x":2,"y":7.5,"largura":95.1,"altura":8,"fonte":9,"estilo":"negrito","alinhamento":"centro"},
      {"campo":"barra","x":19.55,"y":16,"largura":60,"altura":11,"fonte":7,"estilo":"normal","alinhamento":"centro"},
      {"campo":"preco","x":2,"y":30,"largura":95.1,"fonte":13,"estilo":"negrito","alinhamento":"centro"}]'),
    ('21 etiquetas por folha A4 (63,5 mm x 38,1 mm)', 210, 297, 63.5, 38.1, 2.5, 0, 15.15, 7.2, '[
      {"campo":"sku","x":2,"y":2.5,"largura":59.5,"fonte":12,"estilo":"negrito","alinhamento":"centro"},
      {"campo":"descricao","x":2,"y":7.5,"largura":59.5,"altura":8,"fonte":9,"estilo":"negrito","alinhamento":"centro"},
      {"campo":"barra","x":8.75,"y":16,"largura":46,"altura":11,"fonte":7,"estilo":"normal","alinhamento":"centro"},
      {"campo":"preco","x":2,"y":30,"largura":59.5,"fonte":13,"estilo":"negrito","alinhamento":"centro"}]'),
    ('Gôndola em rolo, 1 coluna (100 mm x 30 mm)', 100, 30, 100, 30, 0, 0, 0, 0, '[
      {"campo":"descricao","x":3,"y":2,"largura":94,"altura":8,"fonte":9,"estilo":"negrito","alinhamento":"esquerda"},
      {"campo":"barra","x":3,"y":11,"largura":44,"altura":16,"fonte":7,"estilo":"normal","alinhamento":"centro"},
      {"campo":"preco","x":50,"y":13,"largura":47,"fonte":30,"estilo":"negrito","alinhamento":"direita"}]'),
    ('Rolo 3 colunas (33 mm x 22 mm)', 110, 22, 33, 22, 3, 0, 0, 2.5, '[
      {"campo":"descricao","x":1.5,"y":1,"largura":30,"altura":5.5,"fonte":6,"estilo":"negrito","alinhamento":"centro"},
      {"campo":"barra","x":3,"y":6.8,"largura":27,"altura":9.5,"fonte":6,"estilo":"normal","alinhamento":"centro"},
      {"campo":"preco","x":1.5,"y":16.8,"largura":30,"fonte":10,"estilo":"negrito","alinhamento":"centro"}]')
  ) v(descricao, fl, fa, el, ea, eh, ev, ms, me, campos)
  where not exists (select 1 from etiqueta_modelos e where e.tenant_id = p_tenant and lower(e.descricao) = lower(v.descricao));
end $$;

select set_config('app.plataforma', 'on', true);
select criar_etiquetas_padrao(id) from tenants;

select conceder_app();
