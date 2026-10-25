import { Router } from 'express';
import { z } from 'zod';
import { ErroApi } from '../../core/erros.js';
import { sugerirDescricaoProduto } from '../../core/ia.js';
import { comPlataforma } from '../../db/contexto.js';
import { validar } from '../../core/http.js';
import { configIa } from '../plataforma/ia/servico.js';

/**
 * /api/agente-ia — Agente Rino-I.A (Gemini, com a chave configurada no /adm).
 * POST /descricao-produto { nome, categoria?, unidade?, ncmDescricao? } → { html } (descrição de e-commerce, HTML simples)
 */
export const agenteIaRotas = Router();

const zDescricao = z.object({
  nome: z.string({ error: 'Informe o nome do produto' }).trim().min(2, 'Informe o nome do produto').max(150),
  categoria: z.string().trim().max(100).optional(),
  unidade: z.string().trim().max(60).optional(),
  ncmDescricao: z.string().trim().max(300).optional(),
});

agenteIaRotas.post('/descricao-produto', async (req, res) => {
  const d = validar(zDescricao, req.body);
  const config = await comPlataforma(undefined, configIa);
  if (!config) throw new ErroApi(409, 'O Agente Rino-I.A não está configurado (chave de IA no /adm)', 'ia_nao_configurada');
  res.json({ html: await sugerirDescricaoProduto(config, d) });
});
