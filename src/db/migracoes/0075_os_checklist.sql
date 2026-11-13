-- =====================================================================================
-- 0075 — Checklist do veículo (oficinas)
--
-- Com a frota habilitada, a OS imprime o "Checklist do veículo" (entrada/saída) para preencher à mão
-- no pátio. Os itens a conferir são da empresa: já vêm pré-cadastrados e podem ser editados e excluídos
-- em "Configurar dados da empresa".
-- =====================================================================================

alter table tenants add column os_checklist jsonb not null default '[
  "Farol esq.", "Farol dir.", "Pisca esq.", "Pisca dir.", "Lanterna esq.", "Lanterna dir.",
  "Luz de freio esq.", "Luz de freio dir.", "Luz de placa", "Buzina", "Ar-condicionado", "Retrovisor interno",
  "Retrovisor esq.", "Retrovisor dir.", "Nível de óleo do motor", "Nível de óleo hidráulico",
  "Limpador de para-brisa", "Nível de água do radiador", "Nível do fluido de freio", "Para-brisa traseiro",
  "Vidros laterais", "Para-brisa dianteiro", "Vidros elétricos", "Rádio", "Estofamento dos bancos",
  "Tapetes", "Forro interno", "Chave de roda", "Macaco", "Estepe", "Triângulo", "Extintor", "Bateria",
  "Indicadores do painel", "Documento do veículo", "Manual do carro", "GPS", "Cintos de segurança",
  "Chave de ignição", "Limpeza externa", "Limpeza interna"
]'::jsonb;

select conceder_app();
