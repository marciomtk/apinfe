-- =====================================================================================
-- 0076 — Checklist da moto (oficinas)
--
-- Além do checklist de carro (0075), a OS imprime o checklist de moto, com itens próprios.
-- Pré-cadastrados e editáveis em "Configurar dados da empresa", como os do carro.
-- =====================================================================================

alter table tenants add column os_checklist_moto jsonb not null default '[
  "Farol", "Lanterna traseira", "Luz de freio", "Luz de placa", "Pisca dianteiro esq.", "Pisca dianteiro dir.",
  "Pisca traseiro esq.", "Pisca traseiro dir.", "Buzina", "Painel / instrumentos", "Retrovisor esq.", "Retrovisor dir.",
  "Manete de freio", "Manete de embreagem", "Manoplas", "Acelerador", "Pedal de freio", "Pedal de câmbio",
  "Pedaleiras", "Descanso lateral", "Cavalete central", "Banco", "Carenagem", "Para-lama dianteiro",
  "Para-lama traseiro", "Tanque", "Tampa do tanque", "Escapamento", "Pneu dianteiro", "Pneu traseiro",
  "Relação (corrente, coroa e pinhão)", "Nível de óleo do motor", "Fluido de freio", "Bateria",
  "Chave de ignição", "Documento do veículo", "Capacete", "Kit de ferramentas", "Limpeza"
]'::jsonb;

select conceder_app();
